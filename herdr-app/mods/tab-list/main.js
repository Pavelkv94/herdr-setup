// tab-list: the tabs of the active space as a dropdown (opened from tabs-plus),
// and the right-click menu of a row in the Agents list.
// props { mode: "tabs" } | { mode: "agent", terminal, tab, space, name }
//   | { mode: "child", terminal, space, name, kept, tied }: a sub-agent's menu (agents-pr).
// Closing always asks first (the shipped confirm dialog): it ends the tab's agents.
// The agent menu also offers, where they make sense: "Open beside" (the session moves into the
// shown tab, right of the focused pane; its own tab goes if it was alone there), "Move to own
// tab" (back out into a tab of its own) and "Put to sleep" (agent-sleep does it, with its own
// checks: not while working, waiting, with background work or unsent text).
// "Keep awake" labels the chat's terminal `awake=1` (hc label): agent-sleep never puts it to
// sleep, agents-pr shows a sun by its name. Such a chat offers "Stop keeping awake" (removes the
// label) instead of both "Keep awake" and "Put to sleep". The label stays with the terminal.

import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { spaces, panes, agents, terminals, run, openOverlay, closeOverlay, props, theme, shared, setShared, exec, home, focused } from "herdr";

const SLEEPY = new Set(["claude-code", "codex"]); // what agent-sleep can put to sleep

// `hc label <terminal> <k=v>` (`k=` removes it), with hc from the PATH or ~/.local/bin.
const hcLabel = (terminal, kv) => {
  const args = ["label", terminal, kv];
  const local = () => exec(`${home()}/.local/bin/hc`, args).catch(() => {});
  exec("hc", args).then((r) => (r.code === 0 ? r : local()), local);
};

const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
function liveTitle(l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  return live && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key ? live : null;
}
function leadOf(tabId) {
  const inTab = panes().filter(p => p.tab === tabId && p.terminal);
  return inTab.find(p => p.program?.agent) ?? inTab.find(p => p.focused) ?? inTab[0];
}
function tabName(c) {
  const lead = leadOf(c.id);
  const auto = !c.named || /^tb\d+$/.test(c.name) || c.name === lead?.program?.name;
  return auto ? liveTitle(lead) ?? lead?.program?.name ?? c.name : c.name;
}
function askClose(tabId, name) {
  const inTab = agents().filter(a => a.tab === tabId);
  const busy = inTab.some(a => a.status === "working");
  const detail = inTab.length
    ? `This ends ${inTab.length > 1 ? `${inTab.length} agents` : "the agent"} running in it${busy ? " (working right now)" : ""}, and anything it started in the tab. The chat stays on disk and can be resumed.`
    : "Its terminals will be closed.";
  openOverlay({ mod: "confirm", kind: "dialog", width: 400, height: 180,
    props: { title: `Close “${name}”?`, detail, command: { name: "tab.close", args: { id: tabId, confirmed: true } } } });
}

export default class TabList extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.hovered = null;
  }

  done() { closeOverlay(props().overlay); }

  status(t, c, bgTabs) {
    if (c.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900);
    if (c.status !== "blocked" && bgTabs.has(c.id)) return svg("mods/agents-pr/bg-spinner.svg").size(12).flex_none().text_color(t.working + "b3").spin(3200);
    if (c.status === "blocked" || c.status === "done") return div().size(6).mx(3).flex_none().rounded(3).bg(t[c.status]);
    return null;
  }

  iconBtn(t, id, icon, tip, action) {
    return div().id(id).size(20).flex_none().flex().items_center().justify_center().rounded(5).text_color(t.dim)
      .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_click((_e, cx) => { cx.stop_propagation(); action(); }).child(svg(icon).size(12));
  }

  tabs(t) {
    const space = spaces().find(s => s.active);
    const list = space?.tabs ?? [];
    const bgwork = shared("bgwork") ?? {};
    const bgTabs = new Set(agents().filter(a => (bgwork[a.address]?.agents?.length ?? 0) + (bgwork[a.address]?.shells?.length ?? 0) > 0).map(a => a.tab));
    const row = (c, i) => {
      const name = tabName(c);
      const program = leadOf(c.id)?.program;
      const st = this.status(t, c, bgTabs);
      const hover = this.hovered === c.id;
      return h_flex().id(`tl-${c.id}`).h(30).px(8).gap(8).rounded(7).items_center().flex_none()
        .bg(c.active ? t.selected : t.popover).hover(s => s.bg(t.hover))
        .on_hover((on, cx) => { if (on) this.hovered = c.id; else if (this.hovered === c.id) this.hovered = null; cx.notify(); })
        .on_click(() => { this.done(); run("tab.select", { id: c.id }); })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.done(); run("tab.rename", { id: c.id }); })
        .child(div().w(14).flex_none().flex().justify_center().child(program?.icon ? (program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)) : div()))
        .child(div().flex_1().min_w(0).truncate().text_color(c.active ? t.foreground : t.muted).child(name))
        .when(Boolean(st) && !hover, el => el.child(st))
        .when(!hover && i < 9, el => el.child(div().w(12).flex_none().text_size(10.5).text_color(t.dim).child(String(i + 1))))
        .when(hover, el => el
          .child(this.iconBtn(t, `tl-rn-${c.id}`, "mods/tab-list/pencil.svg", "Rename", () => { this.done(); run("tab.rename", { id: c.id }); }))
          .child(this.iconBtn(t, `tl-x-${c.id}`, "mods/pane/close.svg", "Close tab…", () => { this.done(); askClose(c.id, name); })));
    };
    // A popup sizes to its content: give the list a real height (as new-menu does).
    const h = Math.min(450, 34 + list.length * 31);
    return v_flex().w_full().h(h).min_h(0).p(5).gap(1)
      .on_key_down((e) => {
        if (/^[1-9]$/.test(e.key) && list[Number(e.key) - 1]) { this.done(); run("tab.select", { id: list[Number(e.key) - 1].id }); }
      })
      .child(div().px(8).pt(4).pb(4).text_size(11).text_color(t.dim).child(`${space?.name ?? "Tabs"} · ${list.length} tab${list.length === 1 ? "" : "s"}`))
      .child(v_flex().id("tl-rows").flex_1().min_h(0).gap(1).overflow_y_scrollbar().children(list.map(row)));
  }

  agent(t) {
    const p = props();
    const item = (id, icon, label, action, danger) => h_flex().id(id).h(30).px(9).gap(10).rounded(7).items_center().flex_none()
      .text_color(danger ? t.ansi1 ?? t.blocked : t.foreground).hover(s => s.bg(t.selected))
      .on_click(() => { this.done(); action(); })
      .child(svg(icon).size(13)).child(label);
    const tabs = spaces().find(s => s.id === p.space)?.tabs ?? [];
    const i = tabs.findIndex(x => x.id === p.tab);
    const move = (to) => run("tab.move", { id: p.tab, index: to + 1 });
    // The session's pane, and the pane the person was in when they opened this menu.
    const term = p.terminal ?? null, f = focused();
    const own = term ? panes().find(x => x.terminal === term) : null;
    const remote = (addr) => Boolean(addr?.includes("/"));
    const beside = Boolean(own && f?.pane && f.tab && own.tab !== f.tab && !remote(term) && !remote(f.terminal));
    const shared_ = own ? panes().filter(x => x.tab === own.tab && x.terminal).length > 1 : false;
    const a = term ? agents().find(x => x.address === term) : null;
    const asleep = (shared("agent-sleep.list") ?? []).some(r => r.terminal === term);
    const sleepy = Boolean(a && SLEEPY.has(a.app ?? a.program?.key) && !remote(term) && !asleep);
    const awake = Boolean(term) && terminals().find(x => x.address === term)?.labels?.awake === "1";
    const under = f?.pane;
    // The move itself is agents-pr's (this menu is gone before it ends): park takes the session's
    // pane away (it keeps running), and once it's gone, keep gives it a new one.
    const openBeside = () => setShared("agents-pr.move", { terminal: term, place: "right", under, at: Date.now() });
    const ownTab = () => setShared("agents-pr.move", { terminal: term, place: "tab", at: Date.now() });
    const sleep = () => setShared("agent-sleep.request", { terminal: term, at: Date.now() });
    // Keep awake: offered where sleep could take the chat; once on, only the way back out.
    const keepAwake = sleepy && !awake, stopAwake = awake && !remote(term);
    const putToSleep = sleepy && !awake;
    const sleepItems = (putToSleep ? 1 : 0) + (keepAwake ? 1 : 0) + (stopAwake ? 1 : 0);
    const top = beside || shared_ || sleepItems > 0;
    const n = 2 + (beside ? 1 : 0) + (shared_ ? 1 : 0) + sleepItems + (i > 0 ? 1 : 0) + (i >= 0 && i < tabs.length - 1 ? 1 : 0);
    return v_flex().w_full().h(38 + n * 31 + (top ? 9 : 0)).p(5).gap(1)
      .child(div().px(9).pt(3).pb(4).text_size(11).text_color(t.dim).truncate().child(p.name ?? "Agent"))
      .when(beside, el => el.child(item("ag-beside", "mods/pane/split-right.svg", "Open beside", openBeside)))
      .when(shared_, el => el.child(item("ag-own-tab", "mods/tab-list/tab-out.svg", "Move to own tab", ownTab)))
      .when(putToSleep, el => el.child(item("ag-sleep", "mods/tab-list/moon.svg", "Put to sleep", sleep)))
      .when(keepAwake, el => el.child(item("ag-awake", "mods/tab-list/sun.svg", "Keep awake", () => hcLabel(term, "awake=1"))))
      .when(stopAwake, el => el.child(item("ag-awake-off", "mods/tab-list/sun-off.svg", "Stop keeping awake", () => hcLabel(term, "awake="))))
      .when(top, el => el.child(div().mx(7).my(4).h(1).flex_none().bg(t.border)))
      .child(item("ag-rename", "mods/tab-list/pencil.svg", "Rename…", () => run("tab.rename", { id: p.tab })))
      .when(i > 0, el => el.child(item("ag-up", "mods/tab-list/chevron-up.svg", "Move up", () => move(i - 1))))
      .when(i >= 0 && i < tabs.length - 1, el => el.child(item("ag-down", "mods/workspace-chrome/chevron-down.svg", "Move down", () => move(i + 1))))
      .child(item("ag-close", "mods/pane/close.svg", "Close tab…", () => askClose(p.tab, p.name ?? "this tab"), true));
  }

  // A sub-agent (a child session started with `hc run`): detach it into a chat of
  // its own. It gets a tab in its parent's space (if it has none yet) and the label
  // `detached=1`, which agents-pr reads to stop nesting it under the parent.
  child(t) {
    const p = props();
    const detach = () => {
      if (!p.kept) { if (p.space) run("space.select", { id: p.space }); run("terminal.keep", { terminal: p.terminal, place: "tab" }); }
      else run("pane.focus", { terminal: p.terminal });
      const args = ["label", p.terminal, "detached=1"];
      exec("hc", args).then((r) => (r.code === 0 ? r : exec(`${home()}/.local/bin/hc`, args))).catch(() => exec(`${home()}/.local/bin/hc`, args).catch(() => {}));
    };
    return v_flex().w_full().h(p.tied ? 104 : 74).p(5).gap(1)
      .child(div().px(9).pt(3).pb(4).text_size(11).text_color(t.dim).truncate().child(p.name ?? "Sub-agent"))
      .child(h_flex().id("ch-detach").h(30).px(9).gap(10).rounded(7).items_center().flex_none()
        .text_color(t.foreground).hover(s => s.bg(t.selected))
        .on_click(() => { this.done(); detach(); })
        .child(svg("mods/messages/branch.svg").size(13)).child("Открепить в отдельный чат"))
      .when(Boolean(p.tied), el => el.child(div().px(9).pt(2).text_size(11).text_color(t.dim)
        .child("Закроется вместе с родительским чатом")));
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    return div().id("tab-list").w_full().bg(t.popover).text_size(12.8).track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { this.done(); cx.stop_propagation(); } })
      .child(p.mode === "agent" ? this.agent(t) : p.mode === "child" ? this.child(t) : this.tabs(t));
  }
}
