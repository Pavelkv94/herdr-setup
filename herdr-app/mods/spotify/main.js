// Spotify: a now-playing card for the sidebar — cover, track, artist, a progress
// bar (click to seek) and previous / play-pause / next.
//
// It drives the Spotify desktop app through AppleScript (osascript); macOS asks
// once to let Herdr control Spotify. The only network access is the cover
// image, downloaded from Spotify's CDN with curl into mods/spotify/.covers/
// (a hidden folder, so saving it doesn't reload the mod).
//
// Polls every 3 s while playing and the window is visible, every 15 s otherwise.
// The progress bar moves natively between polls (a linear width transition).

import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, theme, window, checking, appHome, settings } from "herdr";

const POLL_MS = 3000;
const IDLE_MS = 15000;
const COVERS = "mods/spotify/.covers";
const GREEN = "#1DB954";

const STATE_SCRIPT = `
if application "Spotify" is not running then return "closed"
tell application "Spotify"
  try
    set t to current track
    set d to character id 31
    return (player state as string) & d & (name of t) & d & (artist of t) & d & (album of t) & d & (duration of t) & d & (player position) & d & (artwork url of t) & d & (id of t)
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
  const [state, name, artist, album, duration, position, art, id] = out.split("\u001f");
  return { state, name, artist, album, duration: num(duration), position: num(position) * 1000, art, id, at: Date.now() };
}

export default class Spotify extends View {
  init(_props, cx) {
    this.s = null;
    this.cover = null;
    this.coverUrl = null;
    this.width = 0;
    this.barWidth = 0;
    this.lastPoll = 0;
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(1000, (cx) => {
      if (window() && !window().visible) return;
      const playing = this.s?.state === "playing";
      if (Date.now() - this.lastPoll >= (playing ? POLL_MS : IDLE_MS)) this.refresh(cx);
    });
  }

  refresh(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        // AppleScript can't even compile the state script without Spotify's
        // dictionary, so ask the process list first.
        if ((await exec("pgrep", ["-x", "Spotify"], { timeout: 5000 })).code !== 0) {
          this.s = { state: "closed" };
          return;
        }
        const r = await exec("osascript", ["-e", STATE_SCRIPT], { timeout: 5000 });
        if (r.code !== 0) {
          const denied = /-1743|not authori[sz]ed/i.test(r.stderr);
          this.s = { state: denied ? "denied" : "error", error: r.stderr.trim() };
        } else {
          this.s = parse(r.stdout.trim());
          if (this.s.art && this.s.art !== this.coverUrl) await this.fetchCover(this.s.art);
        }
      } catch (e) {
        this.s = { state: "error", error: String(e?.message ?? e) };
      } finally {
        this.lastPoll = Date.now();
        this.busy = false;
        cx.notify();
      }
    });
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
      this.busy = false;
      this.refresh(cx);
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
    const target = playing ? clamp((elapsed + POLL_MS) / s.duration) : clamp(elapsed / s.duration);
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
          .child(div().text_size(12.5).font_medium().text_color(t.foreground).truncate().child(s.name || "—"))
          .child(div().text_size(11.5).text_color(t.muted).truncate().child(s.artist || "")))
        .child(h_flex().flex_none().gap(0).items_center()
          .child(this.button("prev", "prev", 11, (cx) => this.tell("previous track", cx), t))
          .child(this.button("play", playing ? "pause" : "play", 14, (cx) => this.togglePlay(cx), t, true))
          .child(this.button("next", "next", 11, (cx) => this.tell("next track", cx), t))))
      .child(div().id("bar").h(8).w_full().flex().items_center().cursor_pointer()
        .tooltip(`${fmt(elapsed)} / ${fmt(s.duration)} · ${s.album || ""}`)
        .on_size_change((size, cx) => { this.barWidth = size.width / (settings().zoom || 1); cx.notify(); })
        .on_mouse_down("left", (e, cx) => this.seek(e, cx))
        .child(div().w_full().h(3).rounded_full().bg(t.border)
          .child(div().id(`fill-${s.id}`).h_full().rounded_full().bg(playing ? GREEN : t.muted)
            .w(Math.round(target * this.barWidth))
            .when(playing, (el) => el.transition("width", { duration: POLL_MS, easing: "linear" })))));
  }
}
