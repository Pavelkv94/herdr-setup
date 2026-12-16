// Notifications for the neon layout (main-neon, root "toast": "toast-neon"): Herdr's `toast`
// (0.1.21, Apache-2.0), restyled. It slides in from the right and fades up, has a neon stripe in
// its level's color on the left, and a glint sweeps once along its bottom edge as it lands.
// Everything moves natively and once: nothing runs while it sits there.
// Click to run its action (e.g. go to the agent) and dismiss it.

import { View, div, image, PathBuilder, Background } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, run, theme, checking } from "herdr";

const LEVEL = { error: "#ff4f7b", warning: "#ffd166", success: "#3df5a7", info: "#00e5ff" };
const GLINT = 90; // px: the sweeping highlight's width
const RECT = () => PathBuilder.fill().move_to("0%", "0%").line_to("100%", "0%").line_to("100%", "100%").line_to("0%", "100%").close().build();
const gradient = (from, to, angle = 90) =>
  globalThis.window.paint_path(RECT(), Background.linear_gradient(angle, from, to)).absolute().top(0).left(0).size_full();

export default class ToastNeon extends View {
  init(_props, cx) {
    this.shown = false; // false: drawn off to the right and clear; true: in place
    this.width = 0;
    if (checking()) { this.shown = true; return; }
    // One frame drawn where it starts, then the targets change and it moves there natively.
    cx.timer.after(16, (cx) => { this.shown = true; cx.notify(); });
  }

  render(cx) {
    const t = theme();
    const p = props() ?? {};
    const color = LEVEL[p.level] ?? LEVEL.info;
    const login = /^([a-z0-9][a-z0-9_.-]{0,31}) needs login; run hc machine login \1$/.exec(p.body ?? "");
    const command = login ? `hc machine login ${login[1]}` : null;
    const text = (value) => p.fitHeight
      ? div().child(value)
      : div().truncate().child(typeof value === "string" ? value.split("\n", 1)[0] : value);
    const sweep = this.shown && this.width > 0;
    return div().id("toast-root").relative().size_full().overflow_hidden().bg(t.popover)
      .when(p.fitHeight, (el) => el.w_full().h_auto().min_h(70).flex_none())
      .on_size_change((size, cx) => { if (!this.width) { this.width = size.width; cx.notify(); } })
      .child(h_flex()
        .id("toast")
        .relative()
        .left(this.shown ? 0 : 28).opacity(this.shown ? 1 : 0)
        .transition("left", { duration: 280, easing: "ease-out" })
        .transition("opacity", { duration: 220, easing: "ease-out" })
        .when(p.fitHeight, (el) => el.w_full().min_h(70).py(12))
        .when(!p.fitHeight, (el) => el.size_full())
        .pl(16).pr(18)
        .gap(12)
        .items_center()
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(() => {
          if (p.action?.name) run(p.action.name, p.action.args ?? {});
          closeOverlay(p.overlay);
        })
        .child(div().w(3).h(30).flex_none().rounded(2).bg(color))
        .child(p.icon ? image(p.icon).w(18).h(18).flex_none() : div().size(8).rounded(4).flex_none().bg(color))
        .child(
          v_flex()
            .flex_1()
            .overflow_hidden()
            .child(text(login ? `${login[1]} needs a login: run` : p.title ?? "").font_semibold().text_size(13).text_color(t.foreground))
            .when(!login && Boolean(p.body), (el) => el.child(text(p.body).text_size(12).text_color(t.muted)))
            .when(Boolean(login), (el) => el.child(h_flex().gap(8).items_center()
              .child(div().flex_1().min_w(0).truncate().tooltip(command).text_size(12).text_color(t.muted).child(command))
              .child(div().id("toast-login-copy").flex_none().px(6).py(3).rounded(4).bg(t.raised)
                .text_size(12).text_color(t.foreground).cursor_pointer().hover(s => s.bg(t.hover))
                .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(command); this.copied = true; cx.notify(); })
                .child(this.copied ? "Copied" : "Copy")))),
        ))
      // The bottom edge: a faint line in the level's color, and a glint that crosses it once.
      .child(div().absolute().left(0).bottom(0).w_full().h(1).bg(`${color}55`))
      .child(div().id("toast-glint").absolute().bottom(0).h(2).w(GLINT)
        .left(sweep ? this.width : -GLINT)
        .transition("left", { duration: 900, delay: 120, easing: "ease-in-out" })
        .child(gradient(`${color}00`, color, 90)));
  }
}
