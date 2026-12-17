// Spotify: a now-playing card for the sidebar — cover, track, artist, a progress
// bar (click to seek), previous / play-pause / next, and volume: the speaker
// mutes / unmutes, the small bar sets it (click, drag or scroll over it).
//
// It drives the Spotify desktop app through AppleScript (osascript); macOS asks
// once to let Herdr control Spotify. The only network access is the cover
// image, downloaded from Spotify's CDN with curl into mods/spotify/.covers/
// (a hidden folder, so saving it doesn't reload the mod).
//
// Changes show at once: a small helper (spotify-wait.swift, built into ~/.local/bin) waits for
// Spotify's own "playback changed" broadcast, and the card reads the state when it comes. Then it
// polls only to stay in step: every 10 s while playing (3 s without the helper), 15 s otherwise,
// and only while the window is visible. Each read is numbered: an older one that answers late
// never overwrites a newer one (a pause clicked during a poll stays a pause).
// The progress bar moves natively between polls (a linear width transition).

import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, theme, window, checking, appHome, settings, shared, home } from "herdr";

const POLL_MS = 3000; // while playing, without the helper
const SYNC_MS = 10000; // while playing, with it
const IDLE_MS = 15000;
const WAIT_BIN = `${home()}/.local/bin/herdr-spotify-wait`;
const COVERS = "mods/spotify/.covers";
const GREEN = "#1DB954";
// Neon layout only (main-neon): an equalizer beside the track while it plays.
const neon = () => shared("layout") === "main-neon";
// Four bars, each rising and falling on its own period, natively: nothing runs while paused.
const EQ = [[3, 12, 520], [5, 9, 380], [2, 11, 660], [4, 10, 450]];
const equalizer = () => h_flex().flex_none().h(12).gap(2).items_end()
  .children(EQ.map(([from, to, period]) => div().w(2).h(from).rounded(1).bg(GREEN)
    .loop("height", { from, to, period })));

const STATE_SCRIPT = `
if application "Spotify" is not running then return "closed"
tell application "Spotify"
  try
    set t to current track
    set d to character id 31
    return (player state as string) & d & (name of t) & d & (artist of t) & d & (album of t) & d & (duration of t) & d & (player position) & d & (artwork url of t) & d & (id of t) & d & (sound volume)
  on error
    return "none"
  end try
end tell`;

const clamp = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const num = (s) => parseFloat(String(s).replace(",", ".")) || 0; // AppleScript reals follow the locale

function fmt(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function parse(out) {
  if (out === "closed" || out === "none") return { state: out };
  const [state, name, artist, album, duration, position, art, id, volume] = out.split("\u001f");
  return { state, name, artist, album, duration: num(duration), position: num(position) * 1000, art, id, volume: Math.round(num(volume)), at: Date.now() };
}

export default class Spotify extends View {
  init(_props, cx) {
    this.s = null;
    this.cover = null;
    this.coverUrl = null;
    this.width = 0;
    this.barWidth = 0;
    this.lastPoll = 0;
    this.volBarWidth = 0;
    this.volHold = 0; // until then a poll keeps the volume set here (Spotify lags a bit)
    this.stateHold = null; // { state, until }: after a play/pause click, reads that still say the
                           // old state (Spotify takes a moment) don't flip the card back
    this.volSending = false;
    this.volWanted = null;
    this.unmuteTo = 50;
    this.seq = 0; // numbers the reads: only the latest one may land
    this.listening = false; // the helper is waiting for Spotify's broadcast
    if (checking()) return;
    this.refresh(cx);
    cx.spawn((cx) => this.listen(cx));
    cx.timer.every(1000, (cx) => {
      if (window() && !window().visible) return;
      if (Date.now() - this.lastPoll >= this.pollMs()) this.refresh(cx);
    });
  }

  pollMs() {
    return this.s?.state === "playing" ? (this.listening ? SYNC_MS : POLL_MS) : IDLE_MS;
  }

  // Builds the helper when missing or older than its source; false if it can't be built.
  async ensureWait() {
    const src = `${appHome()}/mods/spotify/spotify-wait.swift`;
    if (await exec("test", [WAIT_BIN, "-nt", src]).then((r) => r.code === 0, () => false)) return true;
    await exec("mkdir", ["-p", `${home()}/.local/bin`]).catch(() => {});
    const r = await exec("xcrun", ["swiftc", "-O", src, "-o", WAIT_BIN], { timeout: 180_000 }).catch(() => null);
    return r?.code === 0;
  }

  // Each broadcast from Spotify: read the state at once. Without the helper, polling goes on.
  async listen(cx) {
    if (!(await this.ensureWait())) return;
    this.listening = true;
    for (;;) {
      const r = await exec(WAIT_BIN, ["50"], { timeout: 60_000 }).catch(() => null);
      if (!r) { this.listening = false; return; }
      if (r.code === 0) this.refresh(cx, true);
    }
  }

  // Reads Spotify's state. `force`: even while another read runs (after a click, a broadcast):
  // the newer read wins, the older one's answer is dropped.
  // At most two reads at once: a burst of broadcasts while AppleScript is slow folds into one
  // more read when one ends, instead of piling up host tasks.
  refresh(cx, force = false) {
    if (this.busy && !force) return;
    if ((this.reads ?? 0) >= 2) { this.again = true; return; }
    const seq = ++this.seq;
    this.busy = true;
    this.reads = (this.reads ?? 0) + 1;
    cx.spawn(async (cx) => {
      try { await this.read(cx, seq); }
      finally {
        this.reads--;
        if (this.again) { this.again = false; this.refresh(cx, true); }
      }
    });
  }

  async read(cx, seq) {
    let next;
    try {
      // AppleScript can't even compile the state script without Spotify's
      // dictionary, so ask the process list first.
      if ((await exec("pgrep", ["-x", "Spotify"], { timeout: 5000 })).code !== 0) {
        next = { state: "closed" };
      } else {
        const r = await exec("osascript", ["-e", STATE_SCRIPT], { timeout: 5000 });
        if (r.code !== 0) {
          const denied = /-1743|not authori[sz]ed/i.test(r.stderr);
          next = { state: denied ? "denied" : "error", error: r.stderr.trim() };
        } else {
          next = parse(r.stdout.trim());
          if (next.art && next.art !== this.coverUrl && seq === this.seq) await this.fetchCover(next.art);
        }
      }
    } catch (e) {
      next = { state: "error", error: String(e?.message ?? e) };
    }
    if (seq !== this.seq) return; // a newer read was started: this answer is stale
    if (Date.now() < this.volHold && this.s?.volume != null && next.volume != null) next.volume = this.s.volume;
    const hold = this.stateHold;
    if (hold && Date.now() < hold.until && this.s?.position != null && next.id === this.s.id
        && (next.state === "playing" || next.state === "paused") && next.state !== hold.state) {
      // Still the old state: keep what the click showed, where the click left it.
      next.state = hold.state; next.position = this.s.position; next.at = this.s.at;
    }
    this.s = next;
    this.lastPoll = Date.now();
    this.busy = false;
    cx.notify();
  }

  async fetchCover(url) {
    const rel = `${COVERS}/${url.split("/").pop().replace(/[^A-Za-z0-9]/g, "")}.jpg`;
    const abs = `${appHome()}/${rel}`;
    try {
      if ((await exec("test", ["-s", abs])).code !== 0) {
        await exec("mkdir", ["-p", `${appHome()}/${COVERS}`]);
        const r = await exec("curl", ["-sfL", "--max-time", "10", "-o", abs, url], { timeout: 15000 });
        if (r.code !== 0) return;
        // Keep the cache small: covers not shown for a week go.
        exec("find", [`${appHome()}/${COVERS}`, "-type", "f", "-mtime", "+7", "-delete"]);
      }
      this.cover = rel;
      this.coverUrl = url;
    } catch (_) {}
  }

  // Sends one AppleScript line to Spotify, then reads the state again.
  tell(line, cx) {
    cx.spawn(async (cx) => {
      try { await exec("osascript", ["-e", `tell application "Spotify" to ${line}`], { timeout: 5000 }); } catch (_) {}
      this.refresh(cx, true);
    });
  }

  togglePlay(cx) {
    const s = this.s;
    if (s?.position != null) {
      // Show the new state at once; the poll confirms it.
      const playing = s.state === "playing";
      s.position += playing ? Date.now() - s.at : 0;
      s.at = Date.now();
      s.state = playing ? "paused" : "playing";
      // For a moment, reads that still say the old state are taken for lag; then one more read
      // settles it (if the click didn't take, the card shows what Spotify really does).
      this.stateHold = { state: s.state, until: Date.now() + 1500 };
      this.seq++; // a read already under way answers for before the click: drop it
      cx.timer.after(1600, (cx) => this.refresh(cx, true));
      cx.notify();
    }
    this.tell("playpause", cx);
  }

  seek(e, cx) {
    const s = this.s;
    const w = e.bounds?.size?.width ?? this.barWidth;
    if (!s?.duration || !w || e.local_position == null) return;
    const ms = clamp(e.local_position.x / w) * s.duration;
    s.position = ms;
    s.at = Date.now();
    cx.notify();
    this.tell(`set player position to ${(ms / 1000).toFixed(1)}`, cx);
  }

  // Shows the new volume at once and sends only the latest value, one
  // osascript at a time, so a drag doesn't queue dozens of calls.
  setVolume(v, cx) {
    v = Math.round(Math.max(0, Math.min(100, v)));
    if (!this.s) return;
    this.s.volume = v;
    this.volHold = Date.now() + 2000;
    this.volWanted = v;
    cx.notify();
    if (this.volSending) return;
    this.volSending = true;
    cx.spawn(async () => {
      while (this.volWanted != null) {
        const want = this.volWanted;
        this.volWanted = null;
        try { await exec("osascript", ["-e", `tell application "Spotify" to set sound volume to ${want}`], { timeout: 5000 }); } catch (_) {}
      }
      this.volSending = false;
      this.volHold = Date.now() + 1000;
    });
  }

  toggleMute(cx) {
    const v = this.s?.volume ?? 0;
    if (v > 0) { this.unmuteTo = v; this.setVolume(0, cx); }
    else this.setVolume(this.unmuteTo || 50, cx);
  }

  volumeAt(e, cx) {
    const w = e.bounds?.size?.width ?? this.volBarWidth;
    if (!w || e.local_position == null) return;
    this.setVolume(clamp(e.local_position.x / w) * 100, cx);
  }

  volumeEl(t) {
    const v = this.s?.volume ?? 0;
    const icon = v === 0 ? "volume-mute" : v < 50 ? "volume-low" : "volume";
    return h_flex().flex_none().gap(4).items_center()
      .child(div().id("mute").size(16).flex_none().flex().items_center().justify_center().rounded(4)
        .text_color(t.muted).cursor_pointer().hover((st) => st.text_color(t.foreground))
        .tooltip(v === 0 ? "Unmute" : "Mute")
        .on_click((_e, cx) => this.toggleMute(cx))
        .child(svg(`mods/spotify/${icon}.svg`).size(13)))
      .child(div().id("vol").w(64).h(8).flex().items_center().cursor_pointer()
        .tooltip(`Volume ${v}%`)
        .on_size_change((size, cx) => { this.volBarWidth = size.width / (settings().zoom || 1); })
        .on_mouse_down("left", (e, cx) => this.volumeAt(e, cx))
        .on_mouse_move((e, cx) => { if (e.pressed_button === "left") this.volumeAt(e, cx); })
        .on_scroll_wheel((e, cx) => {
          const dy = e.delta_lines?.y ?? e.delta.y / 20;
          if (Math.abs(dy) < 0.01) return;
          this.setVolume((this.s?.volume ?? v) + (dy > 0 ? 1 : -1) * Math.max(1, Math.round(Math.abs(dy) * 3)), cx);
        })
        .child(div().w_full().h(3).rounded_full().bg(t.border)
          .child(div().h_full().rounded_full().bg(t.muted).w(Math.round((v / 100) * (this.volBarWidth || 64))))));
  }

  button(id, icon, size, action, t, accent = false) {
    return div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded_full()
      .text_color(accent ? t.foreground : t.muted).cursor_pointer()
      .hover((st) => st.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => action(cx))
      .child(svg(`mods/spotify/${icon}.svg`).size(size));
  }

  message(t, text, action) {
    return h_flex().id("msg").size_full().px(12).gap(10).items_center().text_size(12.5)
      .text_color(t.muted).cursor_pointer().hover((st) => st.text_color(t.foreground))
      .on_click((_e, cx) => action(cx))
      .child(svg("mods/spotify/spotify.svg").size(18).text_color(GREEN))
      .child(div().flex_1().truncate().child(text));
  }

  render() {
    const t = theme();
    const s = this.s;
    const root = v_flex().id("root").size_full().bg(t.chrome).border_t(1).border_color(t.border)
      .on_size_change((size, cx) => { this.width = size.width / (settings().zoom || 1); cx.notify(); });
    const open = (_cx) => { exec("open", ["-a", "Spotify"]); this.lastPoll = 0; };

    if (!s) return root;
    if (s.state === "closed")
      return root.child(this.message(t, "Spotify closed — open", open));
    if (s.state === "denied")
      return root.child(this.message(t, "Allow Herdr to control Spotify", () =>
        exec("open", ["x-apple.systempreferences:com.apple.preference.security?Privacy_Automation"])));
    if (s.state === "error" || s.state === "none" || s.state === "stopped")
      return root.child(this.message(t, s.state === "error" ? `Spotify: ${s.error || "error"}` : "Nothing playing — open Spotify", open));

    const playing = s.state === "playing";
    const elapsed = Math.min(s.duration, s.position + (playing ? Date.now() - s.at : 0));
    // Aim where the track will be at the next poll and slide there linearly.
    const step = this.pollMs();
    const target = playing ? clamp((elapsed + step) / s.duration) : clamp(elapsed / s.duration);
    const compact = this.width > 0 && this.width < 160;

    if (compact)
      return root.items_center().justify_center()
        .child(this.button("play", playing ? "pause" : "play", 14, (cx) => this.togglePlay(cx), t, true));

    const cover = this.cover
      ? image(this.cover).size(40).rounded(6).flex_none()
      : div().size(40).rounded(6).flex_none().bg(t.raised).flex().items_center().justify_center()
          .text_color(GREEN).child(svg("mods/spotify/spotify.svg").size(20));

    return root.pt(10).pb(6).px(10).gap(7)
      .child(h_flex().gap(9).items_center()
        .child(div().id("cover").cursor_pointer().on_click(() => exec("open", ["-a", "Spotify"])).child(cover))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(h_flex().gap(6).items_center()
            .child(div().flex_1().min_w(0).text_size(12.5).font_medium().text_color(t.foreground).truncate().child(s.name || "—"))
            .when(playing && neon(), (el) => el.child(equalizer())))
          .child(div().text_size(11.5).text_color(t.muted).truncate().child(s.artist || "")))
        .child(h_flex().flex_none().gap(0).items_center()
          .child(this.button("prev", "prev", 11, (cx) => this.tell("previous track", cx), t))
          .child(this.button("play", playing ? "pause" : "play", 14, (cx) => this.togglePlay(cx), t, true))
          .child(this.button("next", "next", 11, (cx) => this.tell("next track", cx), t))))
      .child(h_flex().w_full().gap(10).items_center()
      .child(div().id("bar").h(8).flex_1().min_w(0).flex().items_center().cursor_pointer()
        .tooltip(`${fmt(elapsed)} / ${fmt(s.duration)} · ${s.album || ""}`)
        .on_size_change((size, cx) => { this.barWidth = size.width / (settings().zoom || 1); cx.notify(); })
        .on_mouse_down("left", (e, cx) => this.seek(e, cx))
        .child(div().w_full().h(3).rounded_full().bg(t.border)
          .child(div().id(`fill-${s.id}`).h_full().rounded_full().bg(playing ? GREEN : t.muted)
            .w(Math.round(target * this.barWidth))
            .when(playing, (el) => el.transition("width", { duration: step, easing: "linear" })))))
      .when(this.s?.volume != null, (el) => el.child(this.volumeEl(t))));
  }
}
