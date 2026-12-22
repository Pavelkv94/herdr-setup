import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, spaces, panes, knownAgents, run, openOverlay, closeOverlay, props, window, keys, shared, setShared, home } from "herdr";

// The last agents each machine reported, shown at once while knownAgents() checks again.
const KNOWN = "new-menu.agents";

function shortcut(name) {
  const k = keys().find(b => b.section === "global" && b.action === name);
  if (!k?.keys.trim()) return "";
  const mac = window()?.platform === "macos";
  const names = mac ? { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘", fn: "fn" } : { ctrl: "Ctrl", alt: "Alt", shift: "Shift", cmd: "Super", fn: "Fn" };
  const alias = { secondary: mac ? "cmd" : "ctrl", super: "cmd", win: "cmd" };
  return k.keys.trim().split(/\s+/).map(stroke => {
    const parts = stroke.split("-");
    let key = parts.pop();
    if (key === "") { key = "-"; parts.pop(); }
    const held = new Set(parts.map(m => alias[m.toLowerCase()] ?? m.toLowerCase()));
    if (/^[A-Z]$/.test(key)) held.add("shift");
    const label = key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1).toLowerCase();
    return [...Object.keys(names).filter(m => held.has(m)).map(m => names[m]), label].join(mac ? "" : "+");
  }).join(" ");
}

// new-menu-plus (clone of new-menu): extra launch variants.
// - Codex runs only as "approve for me" (the sandbox stays, approval requests go to
//   Codex's automatic reviewer), once per account.
// - Claude Code: one account on this Mac (~/.claude). CLAUDE_CONFIG_DIR is
//   cleared: setting it, even to ~/.claude, makes Claude look for a different
//   Keychain login.
const VARIANTS = {
  // Two accounts, both approve-for-me only: "Codex CT" (work, ~/.codex) and "Codex" (Gmail, CODEX_HOME=~/.codex-2).
  // On another machine its own Codex login, the one there: a single entry.
  codex: (a, remote) => remote ? [{ ...a, run: [...a.run, "--approve-for-me"] }] : [
    { ...a, key: "codex-ct", name: "Codex CT", run: [...a.run, "--approve-for-me"] },
    { ...a, key: "codex-my", name: "Codex", run: ["env", `CODEX_HOME=${home()}/.codex-2`, ...a.run, "--approve-for-me"] },
  ],
  claude: (a) => [{ ...a, run: ["env", "-u", "CLAUDE_CONFIG_DIR", ...a.run] }],
};
// The space to start in: the one the opener named (agents-pr's "+" by a space), else the shown one.
// Opened for a machine (agents-pr's "+" by a machine with no chat open): its first
// space, or none yet ({ machine } alone): then the first choice makes one there.
const target = () => {
  const m = props()?.machine;
  if (m) return spaces().find(s => s.machine === m) ?? { machine: m };
  return (props()?.space && spaces().find(s => s.id === props().space)) || spaces().find(s => s.active);
};
// A new tab in the target space, or a new space on the target machine when it has none.
function open(space, args = {}) {
  if (space?.id) run("tab.new", { ...args, space: space.id });
  else run("space.new", { machine: space.machine, name: space.machine, ...(args.name ? { tab: args.name } : {}), ...(args.argv ? { argv: args.argv } : {}), focus: true });
}
// Agents left out of the menu altogether.
const HIDDEN = new Set(["antigravity"]);
function withVariants(list) {
  const remote = Boolean(target()?.machine);
  return list.filter(a => !HIDDEN.has(a.key))
    .flatMap(a => (a.installed && VARIANTS[a.key] ? VARIANTS[a.key](a, remote) : [a]));
}

export default class NewMenu extends View {
  init(_props, cx) {
    const machine = target()?.machine;
    const where = machine ?? "";
    this.agents = shared(KNOWN)?.[where] ?? [];
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async cx => {
      try {
        this.agents = await knownAgents({ on: machine });
        setShared(KNOWN, { ...shared(KNOWN), [where]: this.agents });
      }
      catch { this.failed = true; }
      cx.notify();
    });
  }
  row(id, icon, name, action, hint = "", enabled = true) {
    const t = theme();
    return h_flex().id(id).h(31).px(9).gap(10).rounded(7).items_center().flex_none()
      .text_color(enabled ? t.foreground : t.dim).when(enabled, el => el.hover(s => s.bg(t.selected)))
      .on_click(() => { if (enabled) { closeOverlay(props().overlay); action(); } })
      .child(icon).child(div().flex_1().child(name)).child(div().text_size(11).text_color(t.dim).child(hint));
  }
  render() {
    const t = theme();
    const space = target();
    const installed = withVariants(this.agents.filter(a => a.installed));
    const choices = this.failed ? installed : [...installed, ...this.agents.filter(a => !a.installed && !HIDDEN.has(a.key)).slice(0, 2)];
    return v_flex().min_h(0).w_full().h(Math.min(491, 167 + Math.max(1, choices.length + (this.failed ? 1 : 0)) * 31)).bg(t.popover).p(5).text_size(12.8)
      .id("new-menu").track_focus(this.handle)
      .on_key_down((e) => {
        if (e.modifiers.control || e.modifiers.platform || e.modifiers.alt) return;
        const agent = /^[1-9]$/.test(e.key) ? installed[Number(e.key) - 1] : null;
        if (!agent) return;
        closeOverlay(props().overlay);
        open(space, { name: agent.name, argv: agent.run });
      })
      .child(this.row("terminal", svg("icons/shell.svg").size(14), "Terminal", () => open(space), shortcut("tab.new")))
      .child(div().px(9).pt(8).pb(4).text_size(11).text_color(t.dim).child("Start an agent"))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
        .children(choices.map((a, i) => this.row(a.key, a.tint ? svg(a.icon).size(14).text_color(t.foreground) : image(a.icon).size(14),
          a.tag ? h_flex().gap(6).items_center().child(a.name).child(div().px(5).h(16).rounded(4).flex().items_center().bg((t[a.tone] ?? t.dim) + "26").text_size(10.5).text_color(t[a.tone] ?? t.muted).child(a.tag)) : a.name,
          () => open(space, { name: a.name, argv: a.run }), a.installed ? (i < 9 ? String(i + 1) : "") : "not installed", a.installed)))
        .when(this.failed || this.agents.length === 0, el => el.child(div().px(9).py(6).text_color(t.dim).child(this.failed ? "Could not check installed agents" : "Checking installed agents…"))))
      .child(div().h(1).mx(4).my(5).bg(t.border))
      .child(this.row("space", div().w(14).child("+"), "New space", () => run("space.new", space?.machine ? { machine: space.machine } : {}), shortcut("space.new")))
      .child(this.row("worktree", svg("mods/workspace-chrome/branch.svg").size(14), "New worktree…", () => openOverlay({ mod: "worktree", kind: "dialog", width: 460, height: 280, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "new" } }), "", Boolean(space?.id)))
      .child(this.row("worktree-open", svg("mods/workspace-chrome/branch.svg").size(14), "Open worktree\u2026", () => openOverlay({ mod: "worktree", kind: "dialog", width: 560, height: 480, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "open" } }), "", Boolean(space?.id)));
  }
}
