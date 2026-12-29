// pane-plus: Herdr's `pane` header (0.1.21, Apache-2.0), cloned. Used by main-limits and main-neon.
// - The close button of a session opened beside another (the Agents list's "Open beside" labels
//   it `beside=1`) doesn't end it: the session goes back to a tab of its own and keeps running,
//   and you stay where you are (agents-pr does the move, shared "agents-pr.move").
// - In main-neon only: the focused pane's header has a cyan wash from the left; while its agent
//   works, a glint sweeps back and forth along the bottom edge; "Needs you" pulses. All native:
//   nothing runs while idle. Under main-limits it looks like Herdr's own.
// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "pane-plus" } } } }
// Shows the program's icon (the app's program table), the agent's name or
// the terminal's title, the folder, and the agent's status; buttons split, zoom and close
// this pane. Props from the app: { pane, terminal }. Click: focus the pane.
// After the name, for Claude Code and Codex on this computer: the chat's model and effort, as its
// last request had them (ai-limits/context.py reads the session log; every 20 s, one read at a time).

import { View, div, svg, image, PathBuilder, Background } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, props, run, theme, home, layout, focused, shared, setShared, terminals, exec, appHome } from "herdr";

const MODEL_OF = new Set(["claude", "codex"]);
const CONTEXT = () => `${appHome()}/mods/ai-limits/context.py`;
// "claude-opus-5-5" → "Opus 5.5"; Codex's ids stay as they are ("gpt-6.3-astra").
function modelName(m) {
  const c = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(m.replace("[1m]", ""));
  return c ? `${c[1][0].toUpperCase()}${c[1].slice(1)} ${c[2]}${c[3] ? `.${c[3]}` : ""}` : m;
}

const neon = () => shared("layout") === "main-neon";

const GLINT = 120;
const RECT = () => PathBuilder.fill().move_to("0%", "0%").line_to("100%", "0%").line_to("100%", "100%").line_to("0%", "100%").close().build();
const gradient = (from, to, angle = 90) =>
  globalThis.window.paint_path(RECT(), Background.linear_gradient(angle, from, to)).absolute().top(0).left(0).size_full();

// Match the first visible tab frame, including the active child of a stack.
function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter(child => !child.hidden);
    children = [visible.find(child => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

export default class Pane extends View {
  init(_props, cx) {
    this.hovered = false; this.width = 0;
    this.meta = null; // { model, effort } of the chat in this pane
    this.reading = false;
    this.look(cx);
    cx.timer.every(20_000, (cx) => this.look(cx));
  }

  look(cx) {
    const p = this.me();
    const local = p?.terminal && !p.terminal.includes("/");
    if (!local || !MODEL_OF.has(p.program?.key)) {
      if (this.meta) { this.meta = null; cx.notify(); }
      return;
    }
    if (this.reading) return;
    this.reading = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-I", CONTEXT(), p.terminal], { timeout: 10_000 });
        const d = r.code === 0 ? JSON.parse(r.stdout) : null;
        const meta = d?.model || d?.account ? { model: d.model ?? "", effort: d.effort ?? "", account: d.account ?? "" } : null;
        if (JSON.stringify(meta) !== JSON.stringify(this.meta)) { this.meta = meta; cx.notify(); }
      } catch {}
      finally { this.reading = false; }
    });
  }

  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  button(t, id, icon, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/pane-plus/${icon}.svg`).size(14));
  }

  // A header button with its own action (and a tooltip).
  action(t, id, icon, tip, act) {
    return div().id(id).p(3).rounded(4).text_color(t.dim).tooltip(tip)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); act(); })
      .child(svg(`mods/pane-plus/${icon}.svg`).size(14));
  }

  render(cx) {
    const t = theme();
    const p = this.me();
    if (!p) return div();
    const name = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || p.title || p.program?.name || "shell";
    const pic = icon(p.program, 14, t.dim);
    const st = p.status;
    const pane = p.pane;
    const bottom = paneFrame(layout())?.header?.position === "bottom";
    const fx = neon();
    const active = fx && focused()?.pane === pane;
    const working = fx && st === "working" && this.width > 0;
    // Opened beside, in a tab with other panes: closing hands it back to a tab of its own.
    const beside = Boolean(p.terminal) && terminals().find((x) => x.address === p.terminal)?.labels?.beside === "1"
      && panes().filter((x) => x.tab === p.tab).length > 1;
    return h_flex()
      .id(`pane-head-${pane}`)
      .relative()
      .overflow_hidden()
      .on_size_change((size, cx) => { if (Math.abs(size.width - this.width) > 1) { this.width = size.width; cx.notify(); } })
      .size_full()
      .px(10)
      .gap(8)
      .items_center()
      .bg(t.background)
      .when(bottom, el => el.border_t(1))
      .when(!bottom, el => el.border_b(1))
      .border_color(t.border)
      .text_size(12)
      // The focused pane: a cyan wash fading out to the right, under everything else.
      .when(active, el => el.child(div().absolute().top(0).left(0).h_full().w(Math.max(160, this.width * 0.45))
        .child(gradient(`${t.accent}26`, `${t.accent}00`, 90))))
      // Its agent works: a glint sweeps the bottom edge back and forth, like a scanner.
      .when(working, el => el.child(div().id(`ph-glint-${pane}`).absolute().bottom(0).h(1).w(GLINT).left(-GLINT)
        .loop("left", { from: -GLINT, to: this.width, period: 3200 })
        .child(gradient(`${t.working}00`, t.working, 90))))
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(pic), (el) => el.child(pic))
      .child(div().flex_none().truncate().max_w(260).font_medium().text_color(t.foreground).child(name))
      // Which Codex login: CT (work, ~/.codex) or My (Gmail, ~/.codex-2), as in the limits bar.
      .when(Boolean(this.meta?.account), el => el.child(div().id(`ph-acct-${pane}`).flex_none().px(5).h(16).flex().items_center().rounded(4)
        .bg((this.meta.account === "CT" ? t.accent : t.ansi5 ?? t.accent) + "26").text_size(10.5).font_semibold()
        .text_color(this.meta.account === "CT" ? t.accent : t.ansi5 ?? t.accent)
        .tooltip(this.meta.account === "CT" ? "Codex CT: рабочий аккаунт (~/.codex)" : "Codex My: аккаунт Gmail (~/.codex-2)")
        .child(this.meta.account)))
      .when(Boolean(this.meta?.model), el => el.child(h_flex().id(`ph-model-${pane}`).flex_none().gap(4).items_center().text_size(11)
        .tooltip(`${this.meta.model}${this.meta.effort ? ` · effort ${this.meta.effort}` : ""}`)
        .child(div().text_color(t.muted).child(modelName(this.meta.model)))
        .when(Boolean(this.meta.effort), el => el.child(div().px(5).h(16).flex().items_center().rounded(4)
          .bg(t.border).text_size(10.5).text_color(t.muted).child(this.meta.effort)))))
      .child(div().flex_1().truncate().text_color(t.dim).child(folder(p.cwd)))
      .when(st === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(st === "blocked", el => el.child(div().id(`ph-need-${pane}`).flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked)
        .when(fx, el => el.loop("opacity", { from: 0.45, to: 1, period: 900 })).child("Needs you")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(this.hovered, el => el
        .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
        .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
        .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
        .child(beside
          ? this.action(t, `ph-x-${pane}`, "close", "Close here (the session goes back to its own tab)",
              () => setShared("agents-pr.move", { terminal: p.terminal, place: "tab", stay: true, at: Date.now() }))
          : this.button(t, `ph-x-${pane}`, "close", "pane.close", { pane })));
  }
}
