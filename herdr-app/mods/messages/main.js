// Messages: the conversation in the focused pane's agent session (Claude Code or
// Codex) as short previews, oldest at the top, newest at the bottom. Branch on
// any message opens a new tab with the conversation up to there:
//   - your message: everything before it (send it again or differently);
//   - a reply: everything up to and including that reply.
// The original session is never changed.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { exec, focused, run, notify, theme, appHome, home } from "herdr";

const POLL_MS = 4000;
const PREVIEW = 160; // characters; the card also clips to two lines
const ACCOUNTS = { ".claude": "Claude CT", ".claude-account2": "Claude My", ".claude-skynet": "Claude Skynet" };

const script = () => `${appHome()}/mods/messages/session.py`;

function ago(ts) {
  const ms = Date.now() - Date.parse(ts);
  if (!ts || isNaN(ms)) return "";
  const m = Math.round(ms / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h}h` : `${Math.round(h / 24)}d`;
}

// One line of plain text: tags, Markdown marks and whitespace runs out.
function preview(text) {
  const s = text
    .replace(/<\/?pasted_content[^>]*>/g, " ")
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/[*_`#>|]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > PREVIEW ? `${s.slice(0, PREVIEW)}…` : s;
}

export default class Messages extends View {
  init(_props, cx) {
    this.term = null;
    this.data = null; // { agent, configDir, sessionId, cwd, messages: [{uuid, role, text, ts}] }
    this.busy = false;
    this.acting = null; // uuid being branched
    this.hovered = null;
    this.scroll = ScrollHandle.new();
    this.shownKey = null;
    cx.timer.every(POLL_MS, (cx) => this.load(cx));
    this.load(cx);
  }

  load(cx) {
    const term = focused()?.terminal ?? null;
    if (this.busy) return;
    if (!term) { if (this.data) { this.data = null; this.term = null; cx.notify(); } return; }
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-I", script(), "list", term], { timeout: 15_000 });
        const d = r.code === 0 ? JSON.parse(r.stdout) : null;
        if ((focused()?.terminal ?? null) === term) {
          this.data = d; this.term = term;
          // Follow the newest when a message arrives or another session shows,
          // not while you scroll back.
          const n = d?.messages?.length ?? 0, key = `${term}|${d?.sessionId}|${n}`;
          if (n && key !== this.shownKey) this.scroll.scroll_to_item(n - 1);
          this.shownKey = key;
        }
      } catch { /* keep the last list */ }
      finally { this.busy = false; cx.notify(); }
    });
  }

  account() {
    const dir = this.data?.configDir;
    return dir ? ACCOUNTS[dir.split("/").pop()] ?? dir.replace(home(), "~") : null;
  }

  branch(msg, cx) {
    const term = this.term, d = this.data;
    if (!term || !d?.agent || !msg.uuid || this.acting) return;
    this.acting = msg.uuid; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-I", script(), "branch", term, msg.uuid], { timeout: 30_000 });
        const b = JSON.parse(r.stdout || "{}");
        if (b.error || !b.sessionId) throw new Error(b.error || r.stderr || "branch failed");
        // Codex: the same account (CODEX_HOME), in approve-for-me mode like the + menu.
        const codexArgv = ["codex", "resume", "--approve-for-me", b.sessionId];
        const argv = b.agent === "codex" ? (!b.codexHome || b.codexHome === `${home()}/.codex` ? codexArgv : ["env", `CODEX_HOME=${b.codexHome}`, ...codexArgv])
          : b.configDir === `${home()}/.claude` ? ["claude", "--resume", b.sessionId]
          : b.configDir === `${home()}/.claude-skynet` ? ["skynet", "claude", "--resume", b.sessionId]
          : ["env", `CLAUDE_CONFIG_DIR=${b.configDir}`, "claude", "--resume", b.sessionId];
        run("tab.new", { folder: b.cwd || d.cwd, argv, name: `⑂ ${preview(msg.text).slice(0, 24)}` });
      } catch (e) {
        notify({ title: "Branch failed", body: String(e?.message ?? e).slice(0, 200), level: "error" });
      } finally { this.acting = null; cx.notify(); }
    });
  }

  card(t, msg, index, first) {
    const mine = msg.role === "user";
    const can = Boolean(msg.uuid) && !(mine && first);
    const busy = this.acting === msg.uuid;
    const tip = !msg.uuid ? "This Codex log is too old to branch from."
      : mine ? (first ? "Nothing comes before the first message." : "Branch: a new tab with the conversation just before this message.")
      : "Branch: a new tab with the conversation up to this reply.";
    const id = `m-${index}`, hover = this.hovered === id;
    return h_flex().id(id).flex_none().gap(8).items_start().px(8).py(6).rounded(7)
      .when(mine, (el) => el.bg(t.surface))
      .hover((s) => s.bg(t.hover))
      .on_hover((on, cx) => { if (on) this.hovered = id; else if (this.hovered === id) this.hovered = null; cx.notify(); })
      .child(div().flex_none().w(3).h(30).rounded(2).bg(mine ? t.accent : t.border))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().gap(6).text_size(10.5).text_color(t.dim)
          .child(div().child(mine ? "You" : this.data.agent === "codex" ? "Codex" : "Claude"))
          .child(div().child(ago(msg.ts))))
        .child(div().text_size(12).text_color(mine ? t.foreground : t.muted).max_h(34).overflow_hidden()
          .child(preview(msg.text))))
      .child(div().id(`br-${index}`).flex_none().p(4).rounded(5)
        .text_color(busy ? t.accent : can ? (hover ? t.foreground : t.dim) : t.border)
        .tooltip(tip)
        .when(can && !busy, (el) => el.cursor_pointer().hover((s) => s.bg(t.raised)).on_click((_e, cx) => { cx.stop_propagation(); this.branch(msg, cx); }))
        .child(svg("mods/messages/branch.svg").size(14)));
  }

  render(cx) {
    const t = theme();
    if ((focused()?.terminal ?? null) !== this.term && !this.busy) this.load(cx);
    const d = this.data, msgs = d?.messages ?? [];
    const who = d?.agent === "claude" ? this.account() : d?.agent === "codex" ? (!d.codexHome || d.codexHome === `${home()}/.codex` ? "Codex" : "Codex My") : null;
    const firstMine = msgs.findIndex((m) => m.role === "user");
    return v_flex().id("messages").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Messages"))
        .child(div().flex_1())
        .when(Boolean(who), (el) => el.child(div().text_size(12).text_color(t.dim).child(`${who} · ${msgs.length}`))))
      .child(v_flex().id("messages-list").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).p(6).gap(2)
        .when(!d?.agent, (el) => el.child(div().p(8).text_size(12).text_color(t.dim)
          .child(this.term ? "No Claude Code or Codex session in the focused pane." : "Focus an agent's pane to see its messages.")))
        .when(Boolean(d?.agent) && !msgs.length, (el) => el.child(div().p(8).text_size(12).text_color(t.dim).child("No messages yet.")))
        .children(msgs.map((m, i) => this.card(t, m, i, i === firstMine))));
  }
}
