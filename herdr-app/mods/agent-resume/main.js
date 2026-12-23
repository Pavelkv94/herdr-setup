// Agent resume: remembers which chat runs in which terminal (resume.py, every
// 30 s, journal in ~/.local/state/herdr-resume/) and, when a restart (reboot,
// logout, core crash) left empty shells where agents were, floats a card over
// the tabs: each lost chat with Resume (in its own terminal, same account and
// flags), Resume all, and × to forget them. Shows nothing otherwise.
// A floating block of main-limits: { "mod": "agent-resume" }, bottom edge, end.

import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, theme, run, notify, panes, checking, appHome } from "herdr";

const SNAPSHOT_MS = 30_000;
const ICON = { claude: "icons/claude.svg", codex: "icons/codex.svg" };
const NAME = { claude: "Claude Code", codex: "Codex" };

export default class AgentResume extends View {
  init(_props, cx) {
    this.pending = [];
    this.working = new Set();
    this.queue = Promise.resolve();
    if (checking()) return;
    this.snapshot(cx);
    cx.timer.every(SNAPSHOT_MS, (cx) => this.snapshot(cx));
  }

  // resume.py runs one at a time: a snapshot and a restore both write the journal.
  call(args) {
    const job = this.queue.then(async () => {
      const r = await exec("python3", ["-I", `${appHome()}/mods/agent-resume/resume.py`, ...args], { timeout: 60_000 });
      const out = JSON.parse(r.stdout || "{}");
      if (out.error) throw new Error(out.error);
      return out;
    });
    this.queue = job.catch(() => {});
    return job;
  }

  snapshot(cx) {
    cx.spawn(async (cx) => {
      try {
        const { pending } = await this.call(["snapshot"]);
        const next = pending.filter((p) => !this.working.has(p.terminal));
        if (JSON.stringify(next) !== JSON.stringify(this.pending)) { this.pending = next; cx.notify(); }
      } catch (e) {
        console.log(`agent-resume: ${e.message}`);
      }
    });
  }

  act(cmd, terms, cx) {
    for (const t of terms) this.working.add(t);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await this.call([cmd, ...terms]);
        const failed = Object.entries(r.failed ?? {});
        if (failed.length)
          notify({ title: "Some agents weren't resumed", body: failed.map(([t, why]) => `${t}: ${why}`).join("\n"), level: "warning" });
        else if (cmd === "restore")
          notify({ title: `Resumed ${terms.length} agent${terms.length > 1 ? "s" : ""}`, level: "success", timeout: 4000 });
      } catch (e) {
        notify({ title: "Resume failed", body: e.message, level: "error" });
      }
      this.pending = this.pending.filter((p) => !terms.includes(p.terminal));
      for (const t of terms) this.working.delete(t);
      cx.notify();
    });
  }

  show(terminal) {
    const p = panes().find((p) => p.terminal === terminal);
    if (!p) return;
    run("tab.select", { id: p.tab });
    run("pane.focus", { pane: p.pane });
  }

  button(id, label, t, primary, action) {
    return div().id(id).flex_none().h(24).px(10).rounded(6).flex().items_center().text_size(12).cursor_pointer()
      .when(primary, (el) => el.bg(t.solid).text_color(t.solid_foreground))
      .when(!primary, (el) => el.text_color(t.muted).border(1).border_color(t.border).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => action(cx))
      .child(label);
  }

  row(p, t) {
    const busy = this.working.has(p.terminal);
    return h_flex().id(`row-${p.terminal}`).gap(10).items_center().px(8).py(6).rounded(8)
      .hover((s) => s.bg(t.hover)).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => this.show(p.terminal))
      .child(image(ICON[p.agent] ?? ICON.claude).size(18).flex_none())
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().text_size(12.5).text_color(t.foreground).truncate().child(p.title || NAME[p.agent] || p.agent))
        .child(div().text_size(11).text_color(t.dim).truncate()
          .child(`${p.where ?? p.terminal}${p.configDir?.endsWith("-account2") ? " · My" : p.configDir?.endsWith("-skynet") ? " · Skynet" : p.agent === "claude" ? " · CT" : ""}`)))
      .child(busy
        ? div().flex_none().w(60).text_size(12).text_color(t.muted).child("…")
        : this.button(`resume-${p.terminal}`, "Resume", t, false, (cx) => this.act("restore", [p.terminal], cx)));
  }

  render() {
    const t = theme();
    const list = this.pending;
    if (!list.length) return div();
    const all = list.map((p) => p.terminal);
    return v_flex().w(380).p(10).gap(6)
      .child(h_flex().gap(8).items_center().px(4)
        .child(v_flex().flex_1().min_w(0)
          .child(div().text_size(13).font_semibold().text_color(t.foreground)
            .child(`${list.length} agent${list.length > 1 ? "s" : ""} stopped by a restart`))
          .child(div().text_size(11.5).text_color(t.muted).child("Their terminals came back as empty shells.")))
        .child(div().id("dismiss").size(24).flex_none().rounded(6).flex().items_center().justify_center()
          .text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Forget them")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.act("dismiss", all, cx))
          .child(svg("mods/workspace-chrome/x.svg").size(14))))
      .child(v_flex().id("list").max_h(320).overflow_y_scrollbar().gap(2)
        .children(list.map((p) => this.row(p, t))))
      .child(h_flex().justify_end().gap(6).pt(2)
        .child(this.button("resume-all", `Resume all (${list.length})`, t, true, (cx) => this.act("restore", all, cx))));
  }
}
