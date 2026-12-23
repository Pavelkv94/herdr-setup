// Tasks: subagents and background commands of the Claude Code or Codex session
// in the focused pane, as cards (after the agent-crabs pane for Claude Code).
//   - a subagent: what it does now and for how long, context fill, todos,
//     tokens and API-equivalent cost; ▸ opens its task, result and files;
//   - a background command: running or how it ended, ■ Stop, ▸ its last output.
// Ended ones stay until "Clear finished". Data: work.py (session files on disk).
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, focused, run, notify, theme, appHome, settings, home } from "herdr";

const POLL_MS = 3000;
const ACCOUNTS = { ".claude": "Claude CT", ".claude-account2": "Claude My", ".claude-skynet": "Claude Skynet" };
const MODEL_COLOR = { opus: "ansi5", sonnet: "ansi4", haiku: "ansi2", fable: "ansi3", mythos: "ansi3", gpt: "ansi6" };

const script = () => `${appHome()}/mods/tasks/work.py`;
const mono = () => settings().font_family ?? "JetBrains Mono";

function dur(ms) {
  if (ms == null || isNaN(ms) || ms < 0) return "";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, "0")}m`;
}
// A theme color at a given opacity (00–ff); theme colors may already carry one.
function alpha(c, a) {
  if (typeof c !== "string" || !c.startsWith("#")) return c;
  let h = c.slice(1);
  if (h.length === 3 || h.length === 4) h = [...h].map((x) => x + x).join("");
  return `#${h.slice(0, 6)}${a}`;
}
const tok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n ?? 0));
const usd = (c) => (c == null ? null : c < 0.01 ? "<$0.01" : `$${c.toFixed(2)}`);
const firstLine = (s, n = 140) => { const l = String(s ?? "").split("\n").find((x) => x.trim()) ?? ""; return l.length > n ? `${l.slice(0, n)}…` : l; };

function modelLabel(m) {
  const r = /(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?!\d)/i.exec(m ?? "");
  if (!r) return (m || "").replace(/^gpt-/i, "GPT-");
  const name = r[1][0].toUpperCase() + r[1].slice(1).toLowerCase();
  return `${name} ${r[2]}${r[3] ? `.${r[3]}` : ""}`;
}
const modelFamily = (m) => /(opus|sonnet|haiku|fable|mythos|gpt)/i.exec(m ?? "")?.[1]?.toLowerCase();

export default class Tasks extends View {
  init(_props, cx) {
    this.term = null;
    this.data = null;
    this.busy = false;
    this.open = new Set(); // expanded card ids
    this.confirm = null; // shell id waiting for a second Stop click
    this.cleared = new Set();
    cx.timer.every(POLL_MS, (cx) => this.load(cx));
    cx.timer.every(1000, (cx) => { if (this.running()) cx.notify(); });
    this.load(cx);
  }

  running() {
    const d = this.data;
    return Boolean(d?.subagents?.some((a) => a.status === "running") || d?.shells?.some((s) => s.status === "running"));
  }

  load(cx) {
    const term = focused()?.terminal ?? null;
    if (this.busy) return;
    if (!term) { if (this.data) { this.data = null; this.term = null; cx.notify(); } return; }
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-I", script(), "list", term], { timeout: 20_000 });
        const d = r.code === 0 ? JSON.parse(r.stdout) : null;
        if ((focused()?.terminal ?? null) === term) {
          if (d?.sessionId !== this.data?.sessionId) {
            try { this.cleared = new Set(JSON.parse(localStorage.getItem(`cleared:${d?.sessionId}`) || "[]")); } catch { this.cleared = new Set(); }
          }
          this.data = d; this.term = term;
          // Server clock vs ours: durations are measured against "now" of the snapshot plus elapsed.
          this.loadedAt = Date.now();
        }
      } catch { /* keep the last snapshot */ }
      finally { this.busy = false; cx.notify(); }
    });
  }

  now() { return Date.now(); }

  clearFinished(cx) {
    const d = this.data;
    if (!d) return;
    for (const a of d.subagents ?? []) if (a.status !== "running") this.cleared.add(a.id);
    for (const s of d.shells ?? []) if (s.status !== "running") this.cleared.add(s.id);
    try { localStorage.setItem(`cleared:${d.sessionId}`, JSON.stringify([...this.cleared].slice(-500))); } catch {}
    cx.notify();
  }

  stop(s, cx) {
    if (this.confirm !== s.id) {
      this.confirm = s.id; cx.notify();
      cx.timer.after(4000, (cx) => { if (this.confirm === s.id) { this.confirm = null; cx.notify(); } });
      return;
    }
    this.confirm = null;
    const term = this.term;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-I", script(), ...(s.detached ? ["stop-detached", term, s.pid] : s.pid ? ["stop-pid", term, s.pid] : ["stop", term, s.id])], { timeout: 15_000 });
        const res = JSON.parse(r.stdout || "{}");
        if (res.error) throw new Error(res.error);
        if (!res.stopped?.length) notify({ title: "Nothing to stop", body: s.detached ? "That process has already ended." : "No process is writing that command's output.", level: "warning" });
      } catch (e) {
        notify({ title: "Stop failed", body: String(e?.message ?? e).slice(0, 200), level: "error" });
      }
      this.load(cx);
    });
  }

  follow(s) {
    if (!s.file) return;
    run("tab.new", { folder: this.data?.cwd ?? undefined, argv: ["tail", "-n", "200", "-f", s.file], name: `↳ ${s.title.slice(0, 24)}` });
  }

  statusIcon(t, status, quiet) {
    if (status === "running") return quiet
      ? div().w(14).flex_none().text_color(t.ansi3).child("⚠")
      : svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    const [ch, col] = { done: ["✓", t.ansi2], failed: ["✕", t.ansi1], stopped: ["■", t.muted], lost: ["?", t.muted] }[status] ?? ["·", t.muted];
    return div().w(14).flex_none().text_color(col).child(ch);
  }

  chip(t, text, color) {
    return div().flex_none().px(5).h(16).rounded(4).flex().items_center().text_size(10).text_color(color).bg(alpha(color, "38")).child(text);
  }

  toggle(t, id) {
    const on = this.open.has(id);
    return div().id(`tg-${id}`).flex_none().w(14).text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); on ? this.open.delete(id) : this.open.add(id); cx.notify(); })
      .child(on ? "▾" : "▸");
  }

  section(t, label) {
    return div().px(6).pt(8).pb(2).text_size(10.5).font_semibold().text_color(t.accent).child(label);
  }

  block(t, title, body, monoFont = false) {
    return v_flex().gap(2)
      .child(div().text_size(10.5).text_color(t.muted).child(title))
      .child(div().text_size(11.5).text_color(t.foreground).whitespace_normal()
        .when(monoFont, (el) => el.font_family(mono()).text_size(10.5))
        .child(body));
  }

  agentCard(t, a, level) {
    const now = this.now();
    const run_ = a.status === "running";
    const since = Date.parse(a.started);
    const elapsed = dur((run_ ? now : Date.parse(a.ended)) - since);
    const fam = modelFamily(a.model);
    const mcol = t[MODEL_COLOR[fam]] ?? t.muted;
    const pct = a.window ? Math.min(100, (a.ctx / a.window) * 100) : 0;
    const pcol = pct >= 90 ? t.ansi1 : pct >= 70 ? t.ansi3 : t.ansi2;
    const u = a.usage ?? {};
    const open = this.open.has(a.id);
    const step = a.current ? `${a.current.tool}${a.current.arg ? ` · ${a.current.arg}` : ""}` : null;
    const stepFor = a.current?.since ? dur(now - Date.parse(a.current.since)) : "";
    const outcome = { done: "done", failed: "failed", stopped: "stopped", lost: "no news for 15 min" }[a.status];
    return v_flex().id(`ag-${a.id}`).flex_none().ml(level * 14).p(8).gap(5).rounded(8)
      .bg(t.surface).border_1().border_color(run_ ? alpha(t.working, "99") : t.border)
      .child(h_flex().gap(6).items_center()
        .child(this.statusIcon(t, a.status, a.quiet))
        .when(run_, (el) => el.child(div().flex_none().child("🦀")))
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(run_ ? t.foreground : t.foreground).child(a.title))
        .when(Boolean(fam), (el) => el.child(this.chip(t, modelLabel(a.model), mcol)))
        .child(div().flex_none().text_size(11).text_color(t.muted).child(elapsed))
        .child(this.toggle(t, a.id)))
      .child(h_flex().gap(6).items_center().text_size(11.5).min_w(0)
        .child(div().flex_none().text_color(t.muted).child(a.type ?? "agent"))
        .when(run_ && Boolean(step), (el) => el
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(step))
          .child(div().flex_none().text_color(t.muted).child(stepFor)))
        .when(run_ && !step, (el) => el.child(div().flex_1().text_color(a.quiet ? t.ansi3 : t.muted).child(a.quiet ? "quiet for 90s+" : "thinking…")))
        .when(!run_, (el) => el
          .child(div().flex_none().text_color(a.status === "failed" ? t.ansi1 : t.muted).child(outcome))
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(firstLine(a.result, 120)))))
      .when(Boolean(a.todos), (el) => el.child(h_flex().gap(6).items_center().text_size(11)
        .child(div().flex_none().text_color(t.muted).child(`☑ ${a.todos.done}/${a.todos.total}`))
        .when(Boolean(a.todos.current), (el) => el.child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(a.todos.current)))))
      .child(h_flex().gap(8).items_center().text_size(10.5).text_color(t.muted)
        .child(h_flex().id(`ctx-${a.id}`).gap(4).items_center().tooltip(`context ${tok(a.ctx)} of ${tok(a.window)}`)
          .child(div().w(36).h(4).rounded(2).bg(t.border).child(div().h(4).rounded(2).bg(pcol).w(Math.max(2, (36 * pct) / 100))))
          .child(div().text_color(pcol).child(`${Math.round(pct)}%`)))
        .child(div().id(`tk-${a.id}`).tooltip(`in ${tok(u.in)} · out ${tok(u.out)} · cache read ${tok(u.cr)} · cache write ${tok(u.cw)}`)
          .child(`${tok((u.in ?? 0) + (u.cr ?? 0) + (u.cw ?? 0))} in · ${tok(u.out)} out`))
        .when(a.cost != null, (el) => el.child(div().id(`cost-${a.id}`).tooltip("API-equivalent cost (list prices)").child(usd(a.cost))))
        .when(a.ops != null, (el) => el.child(div().child(`${a.ops} ops`))))
      .when(open, (el) => el.child(v_flex().gap(8).pt(6).border_t(1).border_color(t.border)
        .when(Boolean(a.prompt), (el) => el.child(this.block(t, "Task", a.prompt)))
        .when(Boolean(a.result), (el) => el.child(this.block(t, run_ ? "Last text" : "Result", a.result)))
        .when(a.files?.length > 0, (el) => el.child(v_flex().gap(2)
          .child(div().text_size(10.5).text_color(t.muted).child(`Files (${a.files.length})`))
          .children(a.files.map((f, i) => h_flex().id(`f-${a.id}-${i}`).gap(6).text_size(11).font_family(mono()).tooltip(f.path)
            .child(div().w(22).flex_none().text_color(t.muted).child(f.ops))
            .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(f.path.split("/").pop()))
            .when(f.added > 0, (el) => el.child(div().flex_none().text_color(t.ansi2).child(`+${f.added}`)))
            .when(f.removed > 0, (el) => el.child(div().flex_none().text_color(t.ansi1).child(`−${f.removed}`)))))))));
  }

  shellCard(t, s) {
    const now = this.now();
    const run_ = s.status === "running";
    const elapsed = dur((run_ ? now : Date.parse(s.ended)) - Date.parse(s.started));
    const open = this.open.has(s.id);
    const asking = this.confirm === s.id;
    const outcome = s.exit != null ? `exit ${s.exit}` : { stopped: "stopped", failed: "failed", lost: "output gone", done: "done" }[s.status];
    return v_flex().id(`sh-${s.id}`).flex_none().p(8).gap(5).rounded(8).bg(t.surface).border_1().border_color(run_ ? alpha(t.working, "99") : t.border)
      .child(h_flex().gap(6).items_center()
        .child(this.statusIcon(t, s.status, false))
        .child(div().flex_none().text_color(t.muted).font_family(mono()).child("$"))
        .child(div().id(`sht-${s.id}`).flex_1().min_w(0).truncate().text_color(run_ ? t.foreground : t.foreground)
          .when(Boolean(s.file), (el) => el.cursor_pointer().hover((x) => x.text_color(t.accent)).tooltip("Follow its output in a new tab").on_click(() => this.follow(s)))
          .child(s.title))
        .when(!run_, (el) => el.child(div().flex_none().text_size(11).text_color(s.status === "failed" ? t.ansi1 : t.muted).child(outcome)))
        .child(div().flex_none().text_size(11).text_color(t.muted).child(elapsed))
        .when(run_, (el) => el.child(div().id(`stop-${s.id}`).flex_none().px(6).h(18).rounded(5).flex().items_center().text_size(10.5)
          .bg(asking ? alpha(t.ansi1, "33") : t.raised).text_color(asking ? t.ansi1 : t.foreground).cursor_pointer()
          .hover((x) => x.text_color(t.ansi1))
          .tooltip(asking ? "Click again to stop it (SIGTERM)" : "Stop this command")
          .on_click((_e, cx) => { cx.stop_propagation(); this.stop(s, cx); })
          .child(asking ? "Stop?" : "■ Stop")))
        .child(this.toggle(t, s.id)))
      .when(Boolean(s.output) && (run_ || open), (el) => el.child(div().text_size(10.5).font_family(mono()).text_color(t.muted)
        .whitespace_normal().max_h(open ? 400 : 30).overflow_hidden()
        .child(open ? s.output : s.output.split("\n").slice(-2).join("\n"))))
      .when(open, (el) => el.child(this.block(t, "Command", s.command, true)));
  }

  render(cx) {
    const t = theme();
    if ((focused()?.terminal ?? null) !== this.term && !this.busy) this.load(cx);
    const d = this.data;
    const agents = (d?.subagents ?? []).filter((a) => !this.cleared.has(a.id));
    const shells = (d?.shells ?? []).filter((s) => !this.cleared.has(s.id));
    const nRun = agents.filter((a) => a.status === "running").length + shells.filter((s) => s.status === "running").length;
    const finished = agents.length + shells.length - nRun;
    const who = d?.agent === "codex" ? (!d.codexHome || d.codexHome === `${home()}/.codex` ? "Codex" : "Codex My") : d?.configDir ? ACCOUNTS[d.configDir.split("/").pop()] ?? "Claude" : null;

    // Children right under their parent, indented; running ones first among roots.
    const byParent = new Map();
    for (const a of agents) {
      const p = a.parent && agents.some((x) => x.id === a.parent) ? a.parent : null;
      byParent.set(p, [...(byParent.get(p) ?? []), a]);
    }
    const order = (list) => [...list].sort((x, y) => (y.status === "running") - (x.status === "running") || Date.parse(y.started) - Date.parse(x.started));
    const walk = (p, level) => order(byParent.get(p) ?? []).flatMap((a) => [this.agentCard(t, a, level), ...walk(a.id, level + 1)]);
    const shellsSorted = order(shells);
    // Processes the agent started that left its tree (nohup … &, a script that daemonizes).
    const loose = d?.detached ?? [];

    return v_flex().id("tasks").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(12.5)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Tasks"))
        .when(Boolean(who), (el) => el.child(div().text_size(12).text_color(t.muted).child(`${who}${nRun ? ` · ${nRun} running` : ""}`)))
        .child(div().flex_1())
        .when(finished > 0, (el) => el.child(div().id("clear").px(6).h(20).rounded(5).flex().items_center().text_size(11).text_color(t.muted)
          .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Hide what has ended")
          .on_click((_e, cx) => this.clearFinished(cx)).child("Clear finished"))))
      .child(v_flex().id("tasks-list").flex_1().min_h(0).overflow_y_scrollbar().p(8).gap(6)
        .when(!d?.agent, (el) => el.child(div().p(8).text_size(12).text_color(t.muted)
          .child(this.term ? "No Claude Code or Codex session in the focused pane." : "Focus a Claude Code or Codex pane to see its subagents and background commands.")))
        .when(Boolean(d?.agent) && !agents.length && !shells.length && !loose.length, (el) => el.child(div().p(8).text_size(12).text_color(t.muted).child("No subagents or background commands yet.")))
        .when(agents.length > 0, (el) => el.child(this.section(t, `SUBAGENTS · ${agents.length}`)).children(walk(null, 0)))
        .when(shells.length > 0, (el) => el.child(this.section(t, `BACKGROUND · ${shells.length}`)).children(shellsSorted.map((s) => this.shellCard(t, s))))
        .when(loose.length > 0, (el) => el.child(div().id("detached-head").child(this.section(t, `DETACHED · ${loose.length}`))
            .tooltip("Started by this agent but no longer under it (nohup, a script that daemonizes). Still running."))
          .children(loose.map((s) => this.shellCard(t, s)))));
  }
}
