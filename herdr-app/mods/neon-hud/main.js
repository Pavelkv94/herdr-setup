// Neon HUD: a drawer floating on the window's edge in the neon layout (main-neon). Only its edge
// strip shows (the time and the agent counts) until it's hovered; then it slides out with labels
// and the date. Click a count to go to the first agent in that state.
// Live agent data comes from Herdr (no polling); the clock ticks once a minute. Nothing animates
// while it sits still: the slide is Herdr's own.

import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, placement, run, theme, checking } from "herdr";

const ROWS = [
  { status: "working", label: "Working", color: "#00e5ff" },
  { status: "blocked", label: "Needs you", color: "#ff4f7b" },
  { status: "done", label: "Done", color: "#3df5a7" },
];
const pad = (n) => String(n).padStart(2, "0");
const DAYS = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];

export default class NeonHud extends View {
  init(_props, cx) {
    this.now = new Date();
    if (checking()) return;
    // Wake at each new minute, then every minute.
    const tick = (cx) => { this.now = new Date(); cx.notify(); cx.timer.after(60000 - (Date.now() % 60000) + 50, tick); };
    cx.timer.after(60000 - (Date.now() % 60000) + 50, tick);
  }

  render() {
    const t = theme();
    const p = placement() ?? { edge: "right", vertical: true };
    const vertical = p.vertical !== false;
    const right = p.edge === "right";
    const list = agents();
    const n = (s) => list.filter((a) => a.status === s).length;
    const go = (s) => { const a = list.find((x) => x.status === s); if (a?.pane) run("pane.focus", { pane: a.pane }); };
    const time = `${pad(this.now.getHours())}:${pad(this.now.getMinutes())}`;
    const date = `${DAYS[this.now.getDay()]} ${this.now.getDate()}.${pad(this.now.getMonth() + 1)}`;

    // One row: the value on the edge side (what peeks), the label away from it.
    const row = (id, label, value, color, onClick) => {
      const v = div().flex_none().w(36).text_right().text_size(14).font_semibold().text_color(color).child(String(value));
      const l = div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(label);
      const el = h_flex().id(id).h(26).px(8).gap(10).items_center().rounded(6)
        .when(Boolean(onClick), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => onClick()));
      return right ? el.child(l).child(v) : el.child(v.text_left()).child(l);
    };
    const dateEl = div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(date);
    const timeEl = div().flex_none().text_size(16).font_bold().text_color("#00e5ff").child(time);
    const clock = h_flex().id("hud-clock").h(34).px(8).gap(10).items_center()
      .children(right ? [dateEl, timeEl] : [timeEl, dateEl.text_right()]);
    const counts = ROWS.map((r) => {
      const k = n(r.status);
      return row(`hud-${r.status}`, r.label, k, k ? r.color : t.dim, k ? () => go(r.status) : null);
    });

    if (!vertical) {
      return h_flex().id("hud").gap(4).px(4).items_center()
        .child(div().px(6).text_size(15).font_bold().text_color("#00e5ff").child(time))
        .children(ROWS.map((r) => {
          const k = n(r.status);
          return h_flex().id(`hud-h-${r.status}`).gap(5).px(6).h(26).items_center().rounded(6)
            .when(k > 0, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => go(r.status)))
            .child(div().size(6).rounded(3).bg(k ? r.color : t.dim))
            .child(div().text_size(13).font_semibold().text_color(k ? r.color : t.dim).child(String(k)));
        }));
    }
    return v_flex().id("hud").w(176).py(2).gap(1)
      .child(clock)
      .child(div().mx(8).h(1).bg(t.border))
      .children(counts);
  }
}
