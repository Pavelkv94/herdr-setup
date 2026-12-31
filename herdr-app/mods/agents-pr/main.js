// Agents in grouped or priority views; parents take their most urgent sub-agent's place.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { agents, terminals, panes, focused, spaces, machines, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout, exec, appHome, home } from "herdr";

// `hc label <terminal> <k=v>` (`k=` removes it), with hc from the PATH or ~/.local/bin.
const hcLabel = (terminal, kv) => {
  const args = ["label", terminal, kv];
  const local = () => exec(`${home()}/.local/bin/hc`, args).catch(() => {});
  exec("hc", args).then((r) => (r.code === 0 ? r : local()), local);
};

// Chats kept awake (mods/tab-list's "Keep awake" labels their terminal `awake=1`): agent-sleep
// leaves them be, and they get a sun by their name.
const awakeSet = () => new Set(terminals().filter((x) => x.labels?.awake === "1").map((x) => x.address));
const sunMark = (t, a, size) => div().id(`awake-${a.address}`).flex_none().text_color(t.ansi3)
  .tooltip("Kept awake: never put to sleep").child(svg("mods/tab-list/sun.svg").size(size));

// Neon layout only (main-neon): "Needs you" pulses, and a row flashes once when its agent
// finishes. All native, and only while it lasts.
const neon = () => shared("layout") === "main-neon";

// agents-pr: Herdr's Agents list plus the pull request of each agent's branch (via `gh`).
const SESS_PR_MS = 30_000;
const PR_TTL = 120_000; // re-ask GitHub about a branch at most every 2 min
const LINEAGE_MS = 8000;
// Running subagents and background commands per agent terminal (tasks/work.py summary).
const BG_MS = 8000;
// Memory of each agent's process tree (mem.py), for the header's total.
const MEM_MS = 15_000;
const MEM_WARN_MB = 3072;
const BG_APPS = new Set(["claude-code", "codex"]);
const NO_PR_BRANCHES = new Set(["main", "master", "develop", "dev", "trunk"]);

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

// Names new-menu-plus gives the tabs it opens (an account per entry): still the
// program's own name, so the agent's live title replaces them like any other.
const LAUNCH_NAMES = new Set(["Codex CT", "Codex", "Claude Code", "Antigravity"]);
// Codex titles its terminal "<topic> | <project folder>": keep the topic.
const topic = (s, cwd) => {
  const dir = (cwd ?? "").replace(/\/+$/, "").split("/").pop();
  return dir && s.endsWith(` | ${dir}`) ? s.slice(0, -(dir.length + 3)).trim() : s;
};
function title(tab, l) {
  const prog = l?.program?.name;
  const live = topic(clean(l?.title), l?.cwd);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named || LAUNCH_NAMES.has(tab.name)) && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// Programs that are agents even before they report a state (programs.json keys).
const AGENT_KEYS = new Set(["claude", "codex", "cursor", "cursor-agent", "gemini", "opencode", "amp", "goose", "copilot", "grok", "crush", "agent", "pi", "kiro"]);
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
const kidStatus = (k, listed) => {
  const s = listed.get(k.address) ?? k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const machinesMenuHeight = () => 10 + 26 + 9 + 31 * (remoteMachines().length + 2);
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

// Remote machines get their own color: a frame around their space, a badge on their agents.
const remoteColor = (t) => t.ansi6 ?? t.accent;
function machineBadge(t, machine, id) {
  const c = remoteColor(t);
  return h_flex().id(id).flex_none().gap(3).px(5).h(16).rounded(4).items_center().bg(c + "26")
    .tooltip(`Удалённая машина: ${machine}`)
    .child(svg("mods/workspace-chrome/server.svg").size(10).flex_none().text_color(c))
    .child(div().text_size(10).text_color(c).child(machine));
}

// Machines hidden from this list (the header's machines menu; shared "agents.hiddenMachines").
// Only the list: the machine stays connected, its sessions run, `hc` reaches them.
const HIDDEN_KEY = "agents.hiddenMachines";
const hiddenMachines = () => new Set(shared(HIDDEN_KEY) ?? []);
const machineOfAddr = (addr) => (addr?.includes("/") ? addr.split("/")[0] : null);
const remoteMachines = () => machines().filter((m) => m.name);

const fmtMb = (mb) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

// Grid view: each agent is a round critter. The kind says which app it is,
// the shade and a small extra (cheeks, a leaf) tell two of the same app apart.
const SPECIES = {
  "claude-code": { kind: "bird", shades: ["#E8875B", "#D96B45", "#F2A274"] },
  codex: { kind: "owl", shades: ["#55627A", "#46597A", "#6B7A93"] },
  cursor: { kind: "frog", shades: ["#5DBB63", "#47A55A", "#86CF7E"] },
};
const OTHER = { kind: "cat", shades: ["#9AA3AE", "#A792D6", "#82B3C6"] };
const hash = (s) => { let h = 7; for (const c of String(s)) h = (h * 31 + c.codePointAt(0)) >>> 0; return h; };
const shortName = (s) => clean(String(s ?? "")).split(/\s+/).slice(0, 3).join(" ");
const BLINK = ["●", "●", "●", "●", "●", "●", "●", "●", "●", "●", "―"];

export default class Agents extends View {
  init(_props, cx) {
    // The list keeps its scroll position in this handle, not in per-frame element state.
    this.scroll = ScrollHandle.new();
    if (props()?.sortMenu || props()?.machinesMenu) return;
    this.view = localStorage.getItem("view") === "grid" ? "grid" : "list";
    this.folded = new Set();
    // Each agent's last state and when it changed (ms), kept across restarts.
    this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}");
    this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]");
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    this.prs = new Map(); // "cwd|branch" -> { pr: {...} | null, at }
    this.prBusy = new Set();
    cx.timer.every(30000, (cx) => cx.notify());
    // Which chat was branched from which (lineage.py), by terminal.
    this.lineage = {};
    this.lineageBusy = false;
    cx.timer.every(LINEAGE_MS, (cx) => this.loadLineage(cx));
    this.loadLineage(cx);
    // PRs from each agent's own session log (prs.py): nested repos, worktrees, -R.
    this.sessPrs = {};
    this.sessBusy = false;
    cx.timer.every(SESS_PR_MS, (cx) => this.loadSessPrs(cx));
    this.loadSessPrs(cx);
    this.bg = {};
    this.bgBusy = false;
    cx.timer.every(BG_MS, (cx) => this.loadBg(cx));
    this.loadBg(cx);
    this.mem = { agents: {}, herdr: 0 };
    this.memBusy = false;
    cx.timer.every(MEM_MS, (cx) => this.loadMem(cx));
    this.loadMem(cx);
  }

  loadMem(cx) {
    if (this.memBusy) return;
    const ids = agents().filter((a) => !a.address.includes("/")).map((a) => a.address);
    this.memBusy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-I", `${appHome()}/mods/agents-pr/mem.py`, ...ids], { timeout: 20_000 });
        if (r.code === 0) {
          const next = JSON.parse(r.stdout || "{}");
          if (JSON.stringify(next) !== JSON.stringify(this.mem)) { this.mem = next; setShared("agents.mem", next); cx.notify(); }
        }
      } catch { /* keep the last answer */ }
      finally { this.memBusy = false; }
    });
  }

  // "1.2 GB" in the header; the tooltip says who holds it and what sleep saved.
  memBadge(t, label) {
    const live = agents();
    const per = live.map((a) => [a, this.mem.agents?.[a.address]]).filter(([, mb]) => mb != null);
    if (!per.length) return null;
    const total = per.reduce((s, [, mb]) => s + mb, 0);
    const sleeping = shared("agent-sleep.list") ?? [];
    const saved = sleeping.reduce((s, r) => s + (r.mb ?? 0), 0);
    const top = [...per].sort((x, y) => y[1] - x[1]).slice(0, 8)
      .map(([a, mb]) => `${fmtMb(mb).padStart(7)}  ${label(a) || a.title || a.program?.name || a.address}`);
    const lines = [`Агенты: ${fmtMb(total)} (${per.length})`, ...top];
    if (sleeping.length) lines.push("", `Спят: ${sleeping.length}${saved ? `, освобождено ~${fmtMb(saved)}` : ""}`);
    if (this.mem.herdr) lines.push(`Сам Herdr: ${fmtMb(this.mem.herdr)}`);
    return div().id("ag-mem").mr(10).text_size(11).text_color(total >= MEM_WARN_MB ? t.blocked : t.dim)
      .hover((s) => s.text_color(t.foreground)).tooltip(lines.join("\n")).child(fmtMb(total));
  }

  // Which agents wait on their own subagents or background commands. Shared as
  // "bgwork" so the tabs bar can show the same thing.
  loadBg(cx) {
    if (this.bgBusy) return;
    const ids = agents().filter(a => BG_APPS.has(a.app ?? a.program?.key)).map(a => a.address);
    if (!ids.length) { if (Object.keys(this.bg).length) { this.bg = {}; setShared("bgwork", {}); cx.notify(); } return; }
    this.bgBusy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-I", `${appHome()}/mods/tasks/work.py`, "summary", ...ids], { timeout: 30_000 });
        if (r.code === 0) {
          const next = JSON.parse(r.stdout || "{}");
          if (JSON.stringify(next) !== JSON.stringify(this.bg)) { this.bg = next; setShared("bgwork", next); cx.notify(); }
        }
      } catch { /* keep the last answer */ }
      finally { this.bgBusy = false; }
    });
  }

  loadSessPrs(cx) {
    if (this.sessBusy) return;
    const ids = agents().filter(a => BG_APPS.has(a.app ?? a.program?.key)).map(a => a.address);
    if (!ids.length) return;
    this.sessBusy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-I", `${appHome()}/mods/agents-pr/prs.py`, ...ids], { timeout: 30_000 });
        if (r.code === 0) {
          const next = JSON.parse(r.stdout || "{}");
          if (JSON.stringify(next) !== JSON.stringify(this.sessPrs)) { this.sessPrs = next; cx.notify(); }
        }
      } catch { /* keep the last answer */ }
      finally { this.sessBusy = false; }
    });
  }

  // One PR by repo and number, cached like the branch lookups.
  prView(repo, number, cx) {
    const key = `${repo}#${number}`, hit = this.prs.get(key);
    if ((!hit || Date.now() - hit.at > PR_TTL) && !this.prBusy.has(key)) {
      this.prBusy.add(key);
      cx.spawn(async (cx) => {
        let pr = hit?.pr ?? null;
        try {
          const r = await exec("gh", ["pr", "view", String(number), "-R", repo,
            "--json", "number,state,isDraft,url,title,reviewDecision,statusCheckRollup"], { timeout: 20_000 });
          if (r.code === 0) pr = { ...JSON.parse(r.stdout || "null"), repo };
        } catch { /* gh missing or offline: keep the last answer */ }
        this.prs.set(key, { pr, at: Date.now() });
        this.prBusy.delete(key);
        cx.notify();
      });
    }
    return hit?.pr ?? null;
  }

  // The branch's PR plus the PRs the agent worked with: open ones among its
  // last four mentioned, and the very last one even if it's merged or closed.
  prsFor(a, cx) {
    const out = [], seen = new Set();
    const add = (pr) => { if (pr?.url && !seen.has(pr.url)) { seen.add(pr.url); out.push(pr); } };
    add(this.prFor(a, cx));
    (this.sessPrs[a.address] ?? []).forEach((m, i) => {
      const pr = this.prView(m.repo, m.number, cx);
      if (pr && (pr.state === "OPEN" || i === 0)) add(pr);
    });
    return out;
  }

  // One icon for all of an agent's PRs, no number: red crossed if any open PR's
  // checks fail, green if any is open, purple if the latest merged, red if closed.
  prSummary(t, a, list) {
    const kind = (pr) => {
      if (pr.state === "OPEN") {
        const checks = (pr.statusCheckRollup ?? []).map((c) => c.conclusion || c.state || c.status);
        if (checks.some((x) => /FAILURE|ERROR|CANCELLED|TIMED_OUT|ACTION_REQUIRED/.test(x))) return "failing";
        return pr.isDraft ? "draft" : "open";
      }
      return pr.state === "MERGED" ? "merged" : "closed";
    };
    const RANKS = ["failing", "open", "draft", "merged", "closed"];
    const sorted = [...list].sort((x, y) => RANKS.indexOf(kind(x)) - RANKS.indexOf(kind(y)));
    const top = kind(sorted[0]);
    const look = {
      failing: ["closed", t.ansi1], open: ["open", t.ansi2], draft: ["open", t.dim],
      merged: ["merged", t.ansi5], closed: ["closed", t.ansi1],
    }[top];
    const words = { failing: "checks failing", open: "open", draft: "draft", merged: "merged", closed: "closed" };
    const tip = sorted.map((pr) => `${pr.repo ? pr.repo.split("/").pop() + " " : ""}#${pr.number} ${pr.title} \u00b7 ${words[kind(pr)]}`).join("\n")
      + (sorted.length > 1 ? "\nclick opens the first" : "\nclick to open");
    return div().id(`pr-${a.address}`).flex_none().px(3).h(20).flex().items_center().rounded(5).cursor_pointer()
      .hover((s) => s.bg(t.raised)).tooltip(tip)
      .on_click((_e, cx) => { cx.stop_propagation(); exec("open", [sorted[0].url]).catch(() => {}); })
      .child(svg(`mods/agents-pr/pr-${look[0]}.svg`).size(13).text_color(look[1]));
  }

  // Slow dashed ring (+ count): the agent itself waits, its subagents/commands run.
  bgStatus(t, a, compact) {
    const w = a.address && this.bg?.[a.address];
    const n = w ? w.agents.length + w.shells.length : 0;
    if (!n) return null;
    const tip = [
      w.agents.length ? `${w.agents.length} subagent${w.agents.length > 1 ? "s" : ""} running` : null,
      ...w.agents.slice(0, 5).map(x => `  \u2022 ${x}`),
      w.shells.length ? `${w.shells.length} background command${w.shells.length > 1 ? "s" : ""} running` : null,
      ...w.shells.slice(0, 5).map(x => `  \u2022 ${x}`),
    ].filter(Boolean).join("\n");
    const ring = svg("mods/agents-pr/bg-spinner.svg").size(12).flex_none().text_color(t.working + "b3").spin(3200);
    return h_flex().id(`bg-${a.address}`).flex_none().items_center().gap(3).mx(compact ? 1 : 0).tooltip(tip)
      .child(ring)
      .when(!compact, el => el.child(div().text_size(10.5).text_color(t.working + "b3").child(String(n))));
  }

  loadLineage(cx) {
    if (this.lineageBusy) return;
    this.lineageBusy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-I", `${appHome()}/mods/agents-pr/lineage.py`], { timeout: 20_000 });
        if (r.code === 0) {
          const next = JSON.parse(r.stdout || "{}");
          if (JSON.stringify(next) !== JSON.stringify(this.lineage)) { this.lineage = next; cx.notify(); }
        }
      } catch { /* keep the last answer */ }
      finally { this.lineageBusy = false; }
    });
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  // Which other machines the list shows; a click on one hides it or brings it back.
  machinesMenu(t) {
    const hidden = hiddenMachines();
    const row = (id, action) => h_flex().id(id).h(31).px(8).gap(9).rounded(7).items_center().flex_none()
      .text_color(t.foreground).hover((el) => el.bg(t.hover)).on_click(action);
    const toggle = (name) => {
      const next = hiddenMachines();
      next.has(name) ? next.delete(name) : next.add(name);
      setShared(HIDDEN_KEY, [...next].sort());
    };
    return v_flex().w_full().h(machinesMenuHeight()).p(5).bg(t.popover).text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Показывать сессии с машин"))
      .children(remoteMachines().map((m) => row(`mach-show-${m.name}`, (_e, cx) => { toggle(m.name); cx.notify(); })
        .tooltip(hidden.has(m.name) ? "Скрыта из списка, но подключена. Нажмите, чтобы показать" : "Нажмите, чтобы скрыть из списка. Машина останется подключена")
        .child(svg("mods/workspace-chrome/server.svg").size(14).flex_none().text_color(hidden.has(m.name) ? t.dim : remoteColor(t)))
        .child(div().flex_1().min_w(0).truncate().text_color(hidden.has(m.name) ? t.dim : t.foreground).child(m.name))
        .when(m.layout === "unavailable", (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("не на связи")))
        .when(!hidden.has(m.name), (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))))
      .child(div().mx(7).my(4).h(1).flex_none().bg(t.border))
      .child(row("mach-add", () => { closeOverlay(props().overlay); run("mod.open", { name: "machine-add" }); })
        .child(svg("mods/workspace-chrome/plus.svg").size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child("Добавить машину…")))
      .child(row("mach-settings", () => { closeOverlay(props().overlay); run("app.settings", { section: "machines" }); })
        .child(svg("mods/workspace-chrome/settings.svg").size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child("Настройки машин…")));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = []) {
    // A sub-agent detached into a chat of its own (tab-list's "Открепить") is no kid.
    const kids = all.filter((k) => k.parent === addr && k.state === "live" && k.labels?.detached !== "1");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => (this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : this.peek(k.address)))
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        openOverlay({ mod: "tab-list", kind: "popup", width: 230, height: k.die_with_parent ? 104 : 74, props: {
          mode: "child", terminal: k.address, space: s.space, kept: this.listed.has(k.address), tied: Boolean(k.die_with_parent),
          name: k.name || k.template || k.program?.name || k.address,
        } });
      })
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  // A round critter, 56x56. Status shows as motion: working hops, needs-you
  // shakes under a red "!", done wears a check, idle sleeps.
  critter(t, a) {
    const sp = SPECIES[a.app ?? a.program?.key] ?? OTHER;
    const h = hash(a.address);
    const color = sp.shades[h % sp.shades.length];
    const extra = (h >>> 4) % 3;
    const st = a.status;
    const asleep = st === "idle" && !a.focused;
    const w = this.bg?.[a.address];
    const bgN = w ? w.agents.length + w.shells.length : 0;
    const k = h % BLINK.length;
    const blink = [...BLINK.slice(k), ...BLINK.slice(0, k)];
    const ink = "#1E1E24";
    const dot = (x, y, size, bg) => div().absolute().left(x).top(y).size(size).rounded(size / 2).bg(bg);
    const eyeY = sp.kind === "frog" ? -2 : 11;
    const eye = (x) => div().absolute().left(x).top(eyeY).size(12).rounded(6).bg("#FFFFFF")
      .flex().items_center().justify_center().text_size(8).text_color(ink)
      .child(asleep ? div().child("―") : div().frames(blink, 330));
    let body = div().absolute().left(8).top(12).size(40).rounded(20).bg(color);
    if (sp.kind === "bird") body = body
      .child(dot(14, -5, 8, color)).child(dot(20, -7, 7, color))
      .child(div().absolute().left(8).top(25).w(24).h(12).rounded(8).bg("#FFFFFF33"))
      .child(div().absolute().left(15).top(22).w(10).h(6).rounded(3).bg("#F7C548"));
    else if (sp.kind === "owl") body = body
      .child(div().absolute().left(2).top(-4).size(11).rounded(3).bg(color))
      .child(div().absolute().left(27).top(-4).size(11).rounded(3).bg(color))
      .child(div().absolute().left(9).top(21).w(22).h(17).rounded(10).bg("#FFFFFF38"))
      .child(div().absolute().left(17).top(22).w(6).h(6).rounded(2).bg("#F2B33D"));
    else if (sp.kind === "frog") body = body
      .child(dot(4, -6, 16, color)).child(dot(20, -6, 16, color))
      .child(div().absolute().left(11).top(25).w(18).h(3).rounded(2).bg("#00000055"));
    else body = body
      .child(div().absolute().left(3).top(-3).size(11).rounded(2).bg(color))
      .child(div().absolute().left(26).top(-3).size(11).rounded(2).bg(color))
      .child(dot(17, 23, 6, "#F49AB0"));
    body = body.child(eye(sp.kind === "frog" ? 6 : 7)).child(eye(sp.kind === "frog" ? 22 : 21));
    if (extra === 1) body = body.child(dot(3, 25, 6, "#FF8A9A88")).child(dot(31, 25, 6, "#FF8A9A88"));
    if (extra === 2) body = body.child(div().absolute().left(26).top(-9).w(11).h(6).rounded(4).bg("#7FD38A"));
    if (st === "working") body = body.loop("top", { from: 12, to: 5, period: 640 });
    else if (st === "blocked") body = body.loop("left", { from: 6, to: 10, period: 260 });
    else if (asleep) body = body.opacity(0.6);
    return div().relative().w(56).h(56).flex_none()
      .when(bgN > 0 && st !== "working", (el) => el.child(svg("mods/agents-pr/bg-spinner.svg").absolute().left(2).top(6).size(52).text_color(t.working + "b3").spin(3200)))
      .child(body)
      .when(st === "blocked", (el) => el.child(div().absolute().left(40).top(0).size(16).rounded(8).bg(t.blocked)
        .flex().items_center().justify_center().text_size(11).font_bold().text_color("#FFFFFF").child("!")
        .loop("opacity", { from: 1, to: 0.45, period: 900 })))
      .when(st === "done", (el) => el.child(div().absolute().left(40).top(38).size(15).rounded(8).bg(t.done ?? t.ansi2)
        .flex().items_center().justify_center().text_size(10).font_bold().text_color("#FFFFFF").child("✓")))
      .when(asleep, (el) => el.child(div().absolute().left(2).top(4).text_size(10).font_bold().text_color(t.dim)
        .loop("opacity", { from: 0.2, to: 1, period: 2400 }).child("z")));
  }

  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    if (a.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (a.status !== "blocked") { const bg = this.bgStatus(t, a, compact); if (bg) return bg; }
    const pulse = (el) => el.when(neon(), (el) => el.id(`need-${a.address ?? "group"}`).loop("opacity", { from: 0.45, to: 1, period: 900 }));
    if (a.status === "blocked" && compact) return pulse(div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!"));
    if (a.status === "blocked") return pulse(div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you"));
    // Idle: a ring; done: a dot.
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  // ---------- pull requests ----------

  // The PR for an agent's branch: cached, fetched in the background when stale.
  prFor(a, cx) {
    const p = panes().find((x) => x.pane === a.pane);
    const branch = p?.branch, cwd = p?.cwd;
    if (!branch || !cwd || NO_PR_BRANCHES.has(branch) || a.address.includes("/")) return null;
    const key = `${cwd}|${branch}`, hit = this.prs.get(key);
    if ((!hit || Date.now() - hit.at > PR_TTL) && !this.prBusy.has(key)) {
      this.prBusy.add(key);
      cx.spawn(async (cx) => {
        let pr = hit?.pr ?? null;
        try {
          const r = await exec("gh", ["pr", "list", "--head", branch, "--state", "all", "--limit", "1",
            "--json", "number,state,isDraft,url,title,reviewDecision,statusCheckRollup"], { cwd, timeout: 20_000 });
          if (r.code === 0) pr = JSON.parse(r.stdout || "[]")[0] ?? null;
        } catch { /* gh missing or offline: keep the last answer */ }
        this.prs.set(key, { pr, at: Date.now() });
        this.prBusy.delete(key);
        cx.notify();
      });
    }
    return hit?.pr ?? null;
  }

  prBadge(t, a, pr) {
    const state = pr.isDraft && pr.state === "OPEN" ? "DRAFT" : pr.state;
    const color = { OPEN: t.ansi2, DRAFT: t.dim, MERGED: t.ansi5, CLOSED: t.ansi1 }[state] ?? t.dim;
    const checks = (pr.statusCheckRollup ?? []).map((c) => c.conclusion || c.state || c.status);
    const failed = checks.some((s) => /FAILURE|ERROR|CANCELLED|TIMED_OUT|ACTION_REQUIRED/.test(s));
    const pending = !failed && checks.some((s) => /PENDING|QUEUED|IN_PROGRESS|EXPECTED|WAITING/.test(s));
    const ci = !checks.length || state === "MERGED" || state === "CLOSED" ? null
      : failed ? { mark: "✕", color: t.ansi1, text: "checks failing" }
      : pending ? { mark: "●", color: t.ansi3, text: "checks running" }
      : { mark: "✓", color: t.ansi2, text: "checks passed" };
    const review = { APPROVED: "approved", CHANGES_REQUESTED: "changes requested", REVIEW_REQUIRED: "review required" }[pr.reviewDecision];
    const tip = [`${pr.repo ? pr.repo.split("/").pop() + " " : ""}#${pr.number} ${pr.title}`, state.toLowerCase(), ci?.text, review].filter(Boolean).join(" · ");
    return h_flex().id(`pr-${a.address}-${pr.number}`).flex_none().gap(3).items_center().px(4).h(20).rounded(5).cursor_pointer()
      .hover((s) => s.bg(t.raised))
      .tooltip(`${tip} · click to open`)
      .on_click((_e, cx) => { cx.stop_propagation(); exec("open", [pr.url]).catch(() => {}); })
      .child(svg(`mods/agents-pr/pr-${state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open"}.svg`).size(13).text_color(color))
      .child(div().text_size(11).text_color(t.muted).child(String(pr.number)))
      .when(Boolean(ci), (el) => el.child(div().text_size(9).text_color(ci.color).child(ci.mark)))
      .when(pr.reviewDecision === "CHANGES_REQUESTED", (el) => el.child(div().text_size(10).text_color(t.ansi3).child("±")));
  }

  // Chats agent-sleep stopped (shared "agent-sleep.list"), each with its space.
  sleepers() {
    const where = new Map(spaces().flatMap((sp) => sp.tabs.map((tab) => [tab.id, sp])));
    return (shared("agent-sleep.list") ?? []).map((r) => ({ r, sp: where.get(r.tab) ?? null }));
  }

  // One sleeping chat: dim icon, its title, how long it sleeps. Opening it wakes it.
  sleepRow(t, { r, sp }, now, showSpace) {
    return h_flex().id(`zz-${r.terminal}`).px(8).h(30).flex_none().rounded(8).items_center().gap(9)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip(`${r.title}${sp ? ` \u00b7 ${sp.name}` : ""}\nСпит ${duration(now - (r.slept ?? now))}. Открыть — разбудить.`)
      .on_mouse_down("left", () => { this.drag = { tab: r.tab, space: sp?.id, terminal: r.terminal }; })
      .on_click(() => {
        if (sp) run("space.select", { id: sp.id });
        if (r.tab) run("tab.select", { id: r.tab });
        run("pane.focus", { terminal: r.terminal });
      })
      .child(div().flex_none().opacity(0.45).child(image(r.agent === "codex" ? "icons/codex.svg" : "icons/claude.svg").size(16)))
      .child(h_flex().flex_1().min_w(0).gap(5).items_center()
        .child(div().min_w(0).max_w(showSpace && sp ? 150 : 200).truncate().text_color(t.muted).child(r.title || r.agent))
        .when(showSpace && Boolean(sp), (el) => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${sp.name}`))))
      .when(Boolean(r.unseen), (el) => el.child(div().size(6).rounded(3).flex_none().bg(t.done)))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(`💤 ${duration(now - (r.slept ?? now))}`));
  }

  // A "Спят" group of its own: the priority and grid views, or chats whose space is gone.
  sleepingRows(t, now, list) {
    if (!list.length) return [];
    const open = !this.folded.has("sleeping");
    const head = h_flex().id("sleeping").px(8).pt(8).h(30).flex_none().gap(6).items_center().text_size(11).font_medium()
      .cursor_pointer().hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => { open ? this.folded.add("sleeping") : this.folded.delete("sleeping"); cx.notify(); })
      .tooltip("Процесс выключен, чат на диске. Открыть — разбудить.")
      .child(div().text_color(t.dim).child("Спят"))
      .child(div().text_color(t.dim).child(String(list.length)))
      .child(div().flex_1())
      .when(!open, (el) => el.child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    return open ? [head, ...list.map((z) => this.sleepRow(t, z, now, true))] : [head];
  }

  // Tabs with no agent in them (a shell, another program, or an agent that hasn't
  // reported its state yet, e.g. Codex waiting on its update prompt), so nothing
  // open is hidden: the layout has no tab strip. Sleeping chats' tabs are left out.
  terminalTabs(sleepers) {
    const agentTabs = new Set(agents().map((a) => a.tab));
    const sleepTerms = new Set(sleepers.map((z) => z.r.terminal));
    const all = panes();
    const out = [];
    const hidden = hiddenMachines();
    for (const sp of spaces()) for (const tab of sp.tabs) {
      if (hidden.has(sp.machine)) continue;
      if (agentTabs.has(tab.id)) continue;
      const inTab = all.filter((p) => p.tab === tab.id && p.terminal);
      if (!inTab.length || inTab.some((p) => sleepTerms.has(p.terminal))) continue;
      const lead = inTab.find((p) => p.program?.agent) ?? inTab.find((p) => p.focused) ?? inTab[0];
      out.push({ sp, tab, lead, count: inTab.length });
    }
    return out;
  }

  termRow(t, { sp, tab, lead, count }, showSpace) {
    const waiting = (Boolean(lead.program?.agent) || AGENT_KEYS.has(lead.program?.key)) && !lead.status;
    // An unnamed tab with nothing telling in its title (a number, a terminal address
    // like "t41"): "Терминал 4", or the program's name.
    const nm = String(title(tab, lead) ?? "");
    const plain = /^\d*$/.test(nm) || /^t[0-9a-z]{1,4}$/.test(nm);
    const what = lead.program?.shell || !lead.program?.name ? "Терминал" : lead.program.name;
    const text = plain ? `${what}${/^\d+$/.test(tab.name ?? "") ? ` ${tab.name}` : ""}` : nm;
    const where = (lead.cwd ?? "").replace(/^\/Users\/[^/]+/, "~");
    const here = focused()?.tab === tab.id;
    const pic = icon(lead.program, 14, t.muted) ?? svg("icons/shell.svg").size(14).flex_none().text_color(t.muted);
    return h_flex().id(`tt-${tab.id}`).px(8).h(28).flex_none().rounded(8).items_center().gap(9)
      .when(here, (el) => el.bg(t.selected))
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip(`${text}${where ? `\n${where}` : ""}${count > 1 ? `\n${count} терминала во вкладке` : ""}` +
        (waiting ? `\n${lead.program?.name ?? "Программа"} запущена, но не сообщает состояние: возможно, ждёт ответа на вопрос.` : ""))
      .on_mouse_down("left", () => { this.drag = { tab: tab.id, space: sp.id, terminal: lead.terminal }; })
      .on_click(() => {
        run("space.select", { id: sp.id });
        run("tab.select", { id: tab.id });
      })
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "tab-list", kind: "popup", width: 210, height: 320, props: { mode: "agent", terminal: lead.terminal, tab: tab.id, space: sp.id, name: text } }); })
      .child(div().w(16).flex_none().flex().justify_center().opacity(waiting ? 0.9 : 0.6).child(pic))
      .child(h_flex().flex_1().min_w(0).gap(5).items_center()
        .child(div().min_w(0).max_w(showSpace ? 140 : 200).truncate().text_size(12.5).text_color(here ? t.foreground : t.muted).child(text))
        .when(showSpace, (el) => el.child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(`\u00b7 ${sp.name}`)))
        .when(!showSpace && Boolean(where), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(where))))
      .when(count > 1, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(`×${count}`)))
      .when(waiting, (el) => el.child(div().flex_none().text_size(12).font_medium().text_color(t.ansi3).child("?")));
  }

  // A "Терминалы" group of its own: the priority and grid views.
  termGroupRows(t, list) {
    if (!list.length) return [];
    const open = !this.folded.has("terminals");
    const head = h_flex().id("terminals").px(8).pt(8).h(30).flex_none().gap(6).items_center().text_size(11).font_medium()
      .cursor_pointer().hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => { open ? this.folded.add("terminals") : this.folded.delete("terminals"); cx.notify(); })
      .tooltip("Вкладки без агента: терминалы и программы")
      .child(div().text_color(t.dim).child("Терминалы"))
      .child(div().text_color(t.dim).child(String(list.length)))
      .child(div().flex_1())
      .when(!open, (el) => el.child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    return open ? [head, ...list.map((x) => this.termRow(t, x, true))] : [head];
  }

  // A session moved by its row's menu (mods/tab-list) or a beside pane's close button
  // (mods/pane-plus): shared("agents-pr.move") = { terminal, place: "right" (beside the pane
  // `under`) | "tab", under?, stay?, at }. Park takes its pane away (it keeps running); keep, once
  // that pane is gone, gives it a new one. A session put beside gets the label `beside=1` (its
  // close button then sends it back), one sent to a tab loses it. `stay`: keep can't help showing
  // the new tab, so the tab it left, and a pane there, are shown again. Taken once, under 10 s old.
  moveSession(cx) {
    const req = shared("agents-pr.move");
    if (!req || props()?.sortMenu || props()?.machinesMenu || this.moving === req.at) return;
    this.moving = req.at;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (shared("agents-pr.move")?.at !== req.at) return;
      setShared("agents-pr.move", null);
      const own = panes().find((p) => p.terminal === req.terminal);
      if (Date.now() - req.at > 10_000 || !own) return;
      const toTab = req.place === "tab";
      const back = toTab && req.stay ? panes().find((p) => p.tab === own.tab && p.pane !== own.pane) : null;
      run("terminal.park", { terminal: req.terminal });
      for (let i = 0; i < 60 && panes().some((p) => p.terminal === req.terminal); i++) await cx.sleep(50);
      if (req.under && panes().some((p) => p.pane === req.under)) run("pane.focus", { pane: req.under });
      run("terminal.keep", { terminal: req.terminal, place: toTab ? "tab" : "right" });
      hcLabel(req.terminal, toTab ? "beside=" : "beside=1");
      if (back) {
        for (let i = 0; i < 60 && !panes().some((p) => p.terminal === req.terminal); i++) await cx.sleep(50);
        run("tab.select", { id: back.tab });
        run("pane.focus", { pane: back.pane });
      }
    });
  }

  // Drop a row on another space's header: its tab goes there (same machine only). Park takes the
  // pane away, keep gives it a new tab in the shown space, so the target is shown for that moment;
  // then the space you were in is shown again. A named tab keeps its name ("💤 Claude Code").
  moveToSpace(terminal, spaceId, cx) {
    const own = panes().find((p) => p.terminal === terminal);
    if (!own) return;
    const shown = spaces().find((s) => s.active)?.id;
    const tab = spaces().flatMap((s) => s.tabs).find((x) => x.id === own.tab);
    const name = tab?.named ? tab.name : null;
    cx.spawn(async (cx) => {
      run("terminal.park", { terminal });
      for (let i = 0; i < 60 && panes().some((p) => p.terminal === terminal); i++) await cx.sleep(50);
      run("space.select", { id: spaceId });
      for (let i = 0; i < 20 && spaces().find((s) => s.active)?.id !== spaceId; i++) await cx.sleep(50);
      run("terminal.keep", { terminal, place: "tab" });
      hcLabel(terminal, "beside=");
      let now = null;
      for (let i = 0; i < 60 && !(now = panes().find((p) => p.terminal === terminal)); i++) await cx.sleep(50);
      if (now && name) run("tab.rename", { id: now.tab, name });
      if (shown && shown !== spaceId) run("space.select", { id: shown });
      cx.notify();
    });
  }

  render(cx) {
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
    if (props()?.machinesMenu) return this.machinesMenu(t);
    this.moveSession(cx);
    const collapsed = narrow();
    const sort = sortOf();
    let list = agents();
    const before = this.listed;
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    // Neon: an agent that has just finished flashes its row once (drawn at full, then faded out).
    if (neon() && before) for (const a of list) {
      const was = before.get(a.address);
      if (a.status !== "done" || !was || was === "done") continue;
      (this.flash ??= new Map()).set(a.address, true);
      cx.timer.after(60, (cx) => { this.flash?.set(a.address, false); cx.notify(); });
      cx.timer.after(1700, (cx) => { this.flash?.delete(a.address); cx.notify(); });
    }
    // Hidden machines' chats leave the list here (after `listed`, so a remote sub-agent of a
    // chat on this computer still shows its state under its parent).
    const hidden = hiddenMachines();
    list = list.filter((a) => !hidden.has(machineOfAddr(a.address)));
    const all = terminals();
    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    // Branched chats go under the chat they came from (or its nearest open ancestor).
    const bySession = new Map();
    for (const [addr, r] of Object.entries(this.lineage)) if (this.listed.has(addr) && r.session) bySession.set(r.session, addr);
    const branchOf = new Map(), forked = new Set();
    for (const a of list) {
      const anc = this.lineage[a.address]?.ancestors ?? [];
      if (anc.length) forked.add(a.address);
      const p = anc.map((sid) => bySession.get(sid)).find((x) => x && x !== a.address);
      if (p && !collapsed && list.some((x) => x.address === p)) branchOf.set(a.address, p);
    }
    const branchPool = list;
    list = list.filter((a) => a.pinned || !branchOf.has(a.address));
    const tabCounts = new Map();
    for (const a of branchPool) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => RANK[kidStatus(s.t, this.listed)] ?? 0))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    setAgentOrder(list.map((a) => a.address));

    const withKids = (a, i, depth = 0) => {
      const tree = collapsed ? [] : this.tree(all, a.address);
      // Only sub-agents with a terminal of their own (`hc run`), ones you can open.
      // Claude Code's and Codex's in-chat subagents stay in the Tasks panel.
      const subs = tree;
      const r = row(a, i, subs, depth);
      const branches = depth > 4 ? [] : branchPool.filter((k) => !k.pinned && branchOf.get(k.address) === a.address);
      return [r, ...(this.folded.has(a.address) ? [] : subs.map((s) => this.subRow(t, { ...s, space: a.space }, shown, byPriority))),
        ...branches.flatMap((k) => withKids(k, i, depth + 1))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    // Read the pane snapshot once: every host read copies the whole list into JS.
    const leads = leadPanes(panes());
    const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const labels = new Map(branchPool.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      const text = tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "");
      // A branch's tab is named "⑂ …"; the row already shows the ⑂ icon.
      return [a.address, forked.has(a.address) ? String(text ?? "").replace(/^\s*[⑂⑃ᛘ]\s*/u, "") : text];
    }));
    const label = (a) => labels.get(a.address);
    const awake = awakeSet();
    const detail = new Map(branchPool.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of branchPool) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of branchPool) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const row = (a, i, subs = [], depth = 0) => {
      const pic = icon(a.program, 16, t.foreground);
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .px(8)
          .flex_none()
          .items_center()
          .gap(4)
          .hover((s) => s.bg(t.hover))
          .on_click(() => run("pane.focus", { pane: a.pane }))
          // Right-click: rename the agent's tab, or close it (asks first).
          .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "tab-list", kind: "popup", width: 210, height: 320, props: { mode: "agent", terminal: a.address, tab: a.tab, space: a.space, name: label(a) || a.program?.name || a.address } }); })
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(machine ? remoteColor(t) : t.muted).child(String(i + 1)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const isPinned = a.pinned;
      const kept = awake.has(a.address);
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || isPinned;
      const prList = collapsed ? [] : this.prsFor(a, cx);
      const name = full ? a.space_name || label(a) : more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      return h_flex()
        .id(`ag-${a.address}`)
        .when(neon(), (el) => el.relative().overflow_hidden()
          .when(Boolean(this.flash?.has(a.address)), (el) => el.child(div().id(`ag-flash-${a.address}`).absolute().top(0).left(0).size_full().rounded(8)
            .bg(`${t.done}40`).opacity(this.flash.get(a.address) ? 1 : 0).transition("opacity", { duration: 1400, easing: "ease-out" }))))
        .px(8)
        .when(depth > 0, (el) => el.pl(8 + depth * 16))
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .when(a.focused, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => run("pane.focus", { pane: a.pane }))
          // Right-click: rename the agent's tab, move it, or close it (asks first).
          .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "tab-list", kind: "popup", width: 210, height: 320, props: { mode: "agent", terminal: a.address, tab: a.tab, space: a.space, name: label(a) || a.program?.name || a.address } }); })
          // Drag a row onto another in the same space: its tab moves there (tab order = list order).
          .on_mouse_down("left", () => { this.drag = { tab: a.tab, space: a.space, terminal: a.address }; })
          .on_mouse_up("left", (_e, cx) => {
            const d = this.drag; this.drag = null;
            if (d && d.space === a.space && d.tab !== a.tab) {
              const to = (spaces().find((s) => s.id === a.space)?.tabs ?? []).findIndex((x) => x.id === a.tab);
              if (to >= 0) run("tab.move", { id: d.tab, index: to + 1 });
            }
            cx.notify();
          })
          .when(Boolean(this.drag) && this.drag.space === a.space && this.drag.tab !== a.tab && this.hovered === a.address,
            (el) => el.border_1().border_color(t.accent))
        // ⑂ only while the chat it came from (or an open ancestor) is listed: a branch
        // whose parent is closed is just a chat.
        .when(branchOf.has(a.address), (el) => {
          const from = branchOf.get(a.address);
          const parent = branchPool.find((x) => x.address === from);
          return el.child(div().id(`fork-${a.address}`).flex_none().mr(-4).text_color(t.accent)
            .tooltip(`Branched from “${parent ? label(parent) || parent.program?.name || from : from}”`)
            .child(svg("mods/messages/branch.svg").size(13)));
        })
        .when(Boolean(pic), el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(pic)))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center()
          .child(div().min_w(0).max_w(full && more ? 120 : 200).truncate().text_color(idle ? t.muted : t.foreground).child(name))
          .when(kept, el => el.child(sunMark(t, a, 12)))
          .when(full && Boolean(more), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${more}`))))
        .when(Boolean(machine) && full, el => el.child(machineBadge(t, machine, `mach-${a.address}`)))
        // Hover adds the memory left of the fold chevron; the chevron stays put:
        // the age and the pin share one fixed-width slot to its right.
        .when(this.hovered === a.address && this.mem.agents?.[a.address] != null,
          el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(fmtMb(this.mem.agents[a.address]))))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .child(h_flex().w(30).flex_none().justify_end().items_center()
          .when(this.hovered === a.address, el => el.child(pin))
          .when(this.hovered !== a.address && Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when)))))
        .when(prList.length > 0, el => el.child(this.prSummary(t, a, prList)))
        .child(this.status(t, a, byPriority && !isPinned));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a] });
    }

    // Grouped by space: sleeping chats go under their space, after its live agents;
    // a space with only sleeping chats still gets its group, in space order.
    const sleepers = collapsed ? [] : this.sleepers();
    let looseSleepers = sleepers;
    const terms = collapsed ? [] : this.terminalTabs(sleepers);
    let looseTerms = terms;
    if (!byPriority && !collapsed && this.view !== "grid") {
      const order = new Map(spaces().map((sp, i) => [sp.id, i]));
      const groupOf = (sp) => {
        let g = groups.find((g) => g.id === `sp-${sp.id}`);
        if (!g) {
          g = { id: `sp-${sp.id}`, label: sp.name || "", status: null, members: [], space: sp.id };
          groups.push(g);
        }
        return g;
      };
      for (const z of sleepers) if (z.sp) (groupOf(z.sp).sleeping ??= []).push(z);
      for (const x of terms) (groupOf(x.sp).terms ??= []).push(x);
      looseTerms = [];
      const head = groups[0]?.id === "pinned" ? [groups.shift()] : [];
      const spaceOf = (g) => g.space ?? g.members[0]?.space;
      // A space whose chats all sleep (no live agent, only agent-sleep's) goes last.
      const asleep = (g) => (!g.members.length && g.sleeping?.length ? 1 : 0);
      groups.sort((x, y) => asleep(x) - asleep(y) || (order.get(spaceOf(x)) ?? 1e9) - (order.get(spaceOf(y)) ?? 1e9));
      groups.unshift(...head);
      looseSleepers = sleepers.filter((z) => !z.sp);
    }

    // The machine of a space group, if it's not this computer.
    const spaceById = new Map(spaces().map((sp) => [sp.id, sp]));
    const remoteOf = (g) => {
      if (g.machine) return g.machine;
      if (!g.id.startsWith("sp-")) return null;
      const id = g.space ?? g.members[0]?.space;
      return spaceById.get(id)?.machine ?? g.members.find((a) => a.address.includes("/"))?.address.split("/")[0] ?? null;
    };
    // Every other machine (hc machine ls) stays in the list, even with no chat open
    // there: a group of its own, its "+" starts a new session on it.
    const offline = new Set();
    if (!collapsed && !byPriority) {
      const shown = new Set(groups.map(remoteOf).filter(Boolean));
      for (const m of machines()) {
        if (!m.name || hidden.has(m.name)) continue;
        if (m.layout === "unavailable") offline.add(m.name);
        if (shown.has(m.name)) continue;
        // After the spaces with live chats, before those whose chats all sleep.
        const at = groups.findIndex((g) => !g.members.length && !g.terms?.length && g.sleeping?.length);
        groups.splice(at < 0 ? groups.length : at, 0, { id: `m-${m.name}`, label: m.name, status: null, members: [], machine: m.name });
      }
    }
    // A remote space's rows sit in a tinted frame of the remote color.
    const frame = (g, body) => !remoteOf(g) ? body : [v_flex().id(`rf-${g.id}`).flex_none().mt(6).pb(4).rounded(10)
      .bg(remoteColor(t) + "0d").border_1().border_color(remoteColor(t) + "40").children(body)];
    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      // A space's header gets "+" on hover (as in Claude desktop): the new-session menu, for that space.
      const spaceId = g.id.startsWith("sp-") ? (g.space ?? g.members[0]?.space) : null;
      const remote = remoteOf(g);
      // A row dragged from another space of the same machine can be dropped here.
      const d = this.drag;
      const machineOf = (addr) => (addr?.includes("/") ? addr.split("/")[0] : null);
      const dropOk = Boolean(d?.terminal && spaceId && d.space !== spaceId && machineOf(d.terminal) === (remote ?? null));
      const dropHere = dropOk && this.hoveredHead === g.id;
      const add = div()
        .id(`new-${g.id}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(g.machine ? `New session on ${g.machine}` : `New session in “${g.label}”`)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          openOverlay({ mod: "new-menu-plus", kind: "popup", width: 250, height: 543, props: g.machine ? { machine: g.machine } : { space: spaceId } });
        })
        .child(svg("mods/workspace-chrome/plus.svg").size(12));
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_hover((on, cx) => {
          if (on) this.hoveredHead = g.id;
          else if (this.hoveredHead === g.id) this.hoveredHead = null;
          cx.notify();
        })
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .on_mouse_up("left", (_e, cx) => {
          if (!dropOk) return;
          this.drag = null;
          this.moveToSpace(d.terminal, spaceId, cx);
          cx.notify();
        })
        .when(dropHere, (el) => el.rounded(6).bg(t.accent + "22").border_1().border_color(t.accent))
        .when(Boolean(remote), (el) => el.child(svg("mods/workspace-chrome/server.svg").size(11).flex_none().text_color(remoteColor(t))))
        .child(div().truncate().text_color(remote ? remoteColor(t) : spaceId ? t.ansi2 : (t[g.status] ?? t.dim)).child(g.label))
        .when(Boolean(remote) && remote !== g.label, (el) => el.child(div().flex_none().text_color(t.dim).child(`\u00b7 ${remote}`)))
        .when(Boolean(remote), (el) => el.tooltip(`Удалённая машина: ${remote}${offline.has(remote) ? " (не на связи)" : ""}`))
        .when(Boolean(g.machine) && offline.has(remote), (el) => el.child(div().flex_none().text_color(t.dim).child("\u00b7 не на связи")))
        .when((byPriority || !open) && g.members.length > 0, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .when(!open && (g.sleeping?.length ?? 0) > 0, (el) => el.child(div().text_color(t.dim).child(`💤 ${g.sleeping.length}`)))
        .when(!open && (g.terms?.length ?? 0) > 0, (el) => el.child(div().text_color(t.dim).child(`⌨ ${g.terms.length}`)))
        .child(div().flex_1())
        .when(dropHere, (el) => el.child(div().flex_none().text_color(t.accent).child("Move here")))
        .when(!dropHere && ((Boolean(spaceId) && this.hoveredHead === g.id) || Boolean(g.machine)), (el) => el.child(add))
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    // Grid: the same groups, three critters a row; branches sit next to their chat.
    const grid = !collapsed && this.view === "grid";
    const family = (a, d = 0) => [a, ...(d > 4 ? [] : branchPool.filter((k) => !k.pinned && branchOf.get(k.address) === a.address).flatMap((k) => family(k, d + 1)))];
    const sideW = find(layout(), "sidebar")?.size?.px ?? 268;
    const cw = Math.max(60, Math.floor((sideW - 16 - 12 - 8) / 3));
    const card = (a) => {
      const name = label(a) || a.program?.name || a.address;
      const when = this.since(a);
      const prList = this.prsFor(a, cx);
      const word = { blocked: "needs you", done: "done", working: "working", idle: "idle" }[a.status] ?? a.status;
      return v_flex().id(`gc-${a.address}`).relative().w(cw).h(84).flex_none().items_center().pt(2).rounded(10)
        .when(a.focused, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(`${name}\n${a.program?.name ?? ""} · ${word}${when ? ` · ${duration(now - when)}` : ""}`)
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => run("pane.focus", { pane: a.pane }))
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "tab-list", kind: "popup", width: 210, height: 320, props: { mode: "agent", terminal: a.address, tab: a.tab, space: a.space, name } }); })
        .on_mouse_down("left", () => { this.drag = { tab: a.tab, space: a.space, terminal: a.address }; })
        .on_mouse_up("left", (_e, cx) => {
          const d = this.drag; this.drag = null;
          if (d && d.space === a.space && d.tab !== a.tab) {
            const to = (spaces().find((s) => s.id === a.space)?.tabs ?? []).findIndex((x) => x.id === a.tab);
            if (to >= 0) run("tab.move", { id: d.tab, index: to + 1 });
          }
          cx.notify();
        })
        .when(Boolean(this.drag) && this.drag.space === a.space && this.drag.tab !== a.tab && this.hovered === a.address,
          (el) => el.border_1().border_color(t.accent))
        .child(this.critter(t, a))
        .child(div().w_full().px(4).text_center().truncate().text_size(11)
          .text_color(a.status === "idle" && !a.focused ? t.muted : t.foreground).child(shortName(name) || name))
        .when(prList.length > 0, (el) => el.child(div().absolute().top(2).right(2).child(this.prSummary(t, a, prList))))
        .when(branchOf.has(a.address), (el) => el.child(div().absolute().top(4).left(4).text_color(t.accent).child(svg("mods/messages/branch.svg").size(11))))
        .when(awake.has(a.address), (el) => el.child(div().absolute().bottom(18).right(4).child(sunMark(t, a, 11))))
        .when(a.address.includes("/"), (el) => el.child(div().absolute().bottom(18).left(4).text_color(remoteColor(t))
          .child(svg("mods/workspace-chrome/server.svg").size(11))));
    };
    const gridRows = !grid ? [] : groups.flatMap((g) => frame(g, [header(g), ...(this.folded.has(g.id) ? [] :
      [h_flex().flex_wrap().gap(6).pb(4).children(g.members.flatMap((a) => family(a)).map(card))])]));
    const rows = grid ? gridRows : collapsed
      ? list.flatMap(withKids)
      : groups.flatMap((g) => frame(g, [header(g), ...(this.folded.has(g.id) ? [] :
        [...g.members.flatMap(withKids), ...(g.sleeping ?? []).map((z) => this.sleepRow(t, z, now, false)),
          ...(g.terms ?? []).map((x) => this.termRow(t, x, false))])]));
    // Chats agent-sleep stopped, and agent-less tabs, that have no space group here: groups of their own.
    if (!collapsed) rows.push(...this.sleepingRows(t, now, looseSleepers), ...this.termGroupRows(t, looseTerms));

    const memBadge = collapsed ? null : this.memBadge(t, label);
    return v_flex()
      .on_mouse_up("left", (_e, cx) => { if (this.drag) { this.drag = null; cx.notify(); } })
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
            .h(41)
            .pt(14)
            .pb(5)
            .flex_none()
            .items_center()
            .justify_between()
            .child(div().flex_1().text_size(11.5).font_medium().text_color(t.dim).child("Agents"))
            .when(Boolean(memBadge), (el) => el.child(memBadge))
            .child(
              div()
                .id("ag-machines")
                .mr(10)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "agents-pr", kind: "popup", width: 230, height: machinesMenuHeight(), props: { machinesMenu: true } }))
                .tooltip(hidden.size ? `Машины. Скрыты: ${[...hidden].join(", ")}` : "Машины: какие показывать в списке")
                .child(svg("mods/workspace-chrome/server.svg").size(14)),
            )
            .child(
              div()
                .id("ag-view")
                .mr(10)
                .text_size(11)
                .text_color(this.view === "grid" ? t.foreground : t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click((_e, cx) => {
                  this.view = this.view === "grid" ? "list" : "grid";
                  localStorage.setItem("view", this.view);
                  cx.notify();
                })
                .tooltip(this.view === "grid" ? "Show as list" : "Show as critters")
                .child(svg(`mods/agents-pr/${this.view === "grid" ? "list" : "grid"}.svg`).size(14)),
            )
            .child(
              div()
                .id("ag-sort")
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "agents-pr", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }))
                .tooltip(`Sort agents: ${sort.label}`)
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)),
            ),
        ),
      )
      .when(list.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child("No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.")),
      )
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().track_scroll(this.scroll).mode("always").children(rows))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
