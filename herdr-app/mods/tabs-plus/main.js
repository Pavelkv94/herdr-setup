import { View, div, svg, image } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, agents, run, openOverlay, theme, window, shared, layout, settings, exec, appHome, nextCommand } from "herdr";

// Same naming as the Agents list: an unnamed tab (or one named after its program)
// shows the lead pane's live title, e.g. the task Claude Code put in the terminal title.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
// new-menu-plus names its tabs after the account ("Codex CT"): those count as automatic too.
const LAUNCH_NAMES = new Set(["Codex CT", "Codex", "Claude Code", "Antigravity"]);
// Codex titles its terminal "<topic> | <project folder>": keep the topic.
const topic = (s, cwd) => {
  const dir = (cwd ?? "").replace(/\/+$/, "").split("/").pop();
  return dir && s.endsWith(` | ${dir}`) ? s.slice(0, -(dir.length + 3)).trim() : s;
};
function liveTitle(l) {
  const prog = l?.program?.name;
  const live = topic(clean(l?.title), l?.cwd);
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  return live && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key ? live : null;
}

function alpha(c, a) {
  if (typeof c !== "string" || !c.startsWith("#")) return c;
  let h = c.slice(1);
  if (h.length === 3 || h.length === 4) h = [...h].map((x) => x + x).join("");
  return `#${h.slice(0, 6)}${a}`;
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.listen(cx);
    this.scroll = ScrollHandle.new();
    this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    // tabs-plus: keep-awake toggle (caffeinate -di via caff.py)
    this.awake = false; this.awakeBusy = false;
    this.caff(cx, "status");
    cx.timer.every(10_000, (cx) => this.caff(cx, "status"));
  }

  caff(cx, cmd) {
    if (this.awakeBusy) return;
    this.awakeBusy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-I", `${appHome()}/mods/tabs-plus/caff.py`, cmd], { timeout: 10_000 });
        this.awake = (r.stdout || "").trim() === "on";
      } catch {}
      this.awakeBusy = false;
      cx.notify();
    });
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  // Cmd+W (keys.json "tabs-plus.close-tab") asks too.
  listen(cx) {
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "close-tab") {
          const space = spaces().find(p => p.active);
          const tab = space?.tabs?.find(x => x.active);
          if (tab) this.askClose(tab, this.tabName(tab), space);
        }
        cx.notify();
      }
    });
  }

  tabName(c) {
    const inTab = panes().filter(p => p.tab === c.id && p.terminal);
    const lead = inTab.find(p => p.program?.agent) ?? inTab.find(p => p.focused) ?? inTab[0];
    const auto = !c.named || /^tb\d+$/.test(c.name) || c.name === lead?.program?.name || LAUNCH_NAMES.has(c.name);
    return auto ? liveTitle(lead) ?? lead?.program?.name ?? c.name : c.name;
  }

  // Closing a tab ends its terminals (and the agent in them): ask first.
  askClose(c, name, space) {
    const inTab = agents().filter(a => a.tab === c.id);
    const busy = inTab.some(a => a.status === "working");
    const detail = inTab.length
      ? `This ends ${inTab.length > 1 ? `${inTab.length} agents` : "the agent"} running in it${busy ? " (working right now)" : ""}, and anything it started in the tab. The chat stays on disk and can be resumed.`
      : "Its terminals will be closed.";
    openOverlay({ mod: "confirm", kind: "dialog", width: 400, height: 180,
      props: { title: `Close \u201c${name}\u201d?`, detail, command: { name: "tab.close", args: { id: c.id, confirmed: true } } } });
  }

  render() {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const bgwork = shared("bgwork") ?? {};
    const bgTabs = new Set(agents().filter(a => (bgwork[a.address]?.agents?.length ?? 0) + (bgwork[a.address]?.shells?.length ?? 0) > 0).map(a => a.tab));
    // Tasks button dot: the focused agent has something running (subagent, background or detached process).
    const fw = bgwork[panes().find(p => p.focused)?.terminal ?? ""];
    const busy = fw ? fw.agents.length + fw.shells.length + (fw.loose?.length ?? 0) : 0;
    // tabs-plus: no tab strip — the Agents list is the way between tabs
    // (cmd-1..9, ctrl-tab and the tab-list popup still reach shell-only tabs).
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    const enabled = [...(shared("workspace.panels") ?? ["files", "changes"]), "messages", "tasks"]; // tabs-plus: + Messages, Tasks
    this.syncPanel(space, panel, body, enabled);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      const dot = id === "tasks" && busy > 0;
      return h_flex().id(`panel-${id}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6).relative()
        .when(dot, el => el.child(div().absolute().top(3).right(3).size(7).rounded(4).bg(t.ansi1 ?? t.blocked).border(1).border_color(t.chrome))
          .tooltip(`${busy} running: ${[fw.agents.length && `${fw.agents.length} subagent${fw.agents.length > 1 ? "s" : ""}`, fw.shells.length && `${fw.shells.length} background`, fw.loose?.length && `${fw.loose.length} detached`].filter(Boolean).join(", ")}`))
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => {
          if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        }).child(svg(icon).size(14)).child(label);
    };
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_mouse_up("left", () => { this.pressed = null; })
      .child(button("tab-new", "+", () => openOverlay({ mod: "new-menu-plus", kind: "popup", width: 250, height: 543 })))
      .child(div().flex_1())
      .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
      .when(enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
      .when(enabled.includes("messages"), el => el.child(panelButton("messages", "Messages", "mods/messages/messages.svg")))
      .when(enabled.includes("tasks"), el => el.child(panelButton("tasks", "Tasks", "mods/tasks/tasks.svg")))
      .child(div().w(1).h(16).mx(4).flex_none().bg(t.border))
      .child(h_flex().id("keep-awake").h(26).px(8).gap(5).flex_none().items_center().rounded(6).text_size(12)
        .border(1).border_color(this.awake ? alpha(t.ansi2, "99") : t.chrome)
        .bg(this.awake ? alpha(t.ansi2, "2e") : t.chrome).text_color(this.awake ? t.ansi2 : t.muted)
        .hover(s => s.bg(this.awake ? alpha(t.ansi2, "44") : t.hover)).on_mouse_down("left", stop)
        .tooltip(this.awake ? "Keep awake is ON: the Mac and display won't sleep (caffeinate -di). Click to allow sleep."
          : "Keep awake is off. Click to keep the Mac and display awake (caffeinate -di).")
        .on_click((_e, cx) => this.caff(cx, this.awake ? "off" : "on"))
        .child(svg("mods/tabs-plus/coffee.svg").size(14))
        .child(this.awake ? "Awake" : "Sleep"))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/tabs-plus/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/tabs-plus/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/tabs-plus/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
