// Agent sleep: like the Claude and Codex apps, a chat you aren't using costs
// nothing. A Claude Code or Codex agent that has been idle and out of sight
// for SLEEP_AFTER_MIN is stopped (its chat stays on disk); its tab stays, named
// "💤 …", with a ~1 MB waiter (zzz) in the terminal. Opening the tab, or
// Enter in it, resumes the chat there with the same account and flags.
// Never put to sleep: pinned agents, ones kept awake (their terminal labelled `awake=1`, from
// the Agents list's right-click menu, mods/tab-list), ones working or waiting for you, ones
// with subagents, background commands or unsent text, other machines' agents.
// sleep.py does the work; mods/agent-resume and mods/tasks find the sessions.
// Lives as an empty floating block of main-limits: { "mod": "agent-sleep" }.
// Sleeping chats are published as shared("agent-sleep.list") for the Agents list.
// shared("agent-sleep.request") = { terminal, at }: put that chat to sleep now (the Agents
// list's right-click menu, mods/tab-list, leaves it; taken once, if under 10 s old).
// Put to sleep by hand and refused, it says why. Text in the input box may be a draft or Claude
// Code's grey prompt suggestion (the screen text can't tell): the toast shows it, and a click on
// it (command agent-sleep.sleep-forced) sleeps it anyway. Auto sleep doesn't stop at that text in
// a Claude Code chat (it's almost always the suggestion); Codex shows none, so there it's a draft
// and the chat stays awake. The text is kept, and shown when the chat wakes, in case it was a draft.

import { View, div } from "gpui-kit";
import { exec, agents, terminals, focused, panes, spaces, run, notify, checking, appHome, shared, setShared, nextCommand } from "herdr";

const SLEEP_AFTER_MIN = 20;
const TICK_MS = 60_000;
const PER_TICK = 2; // agents put to sleep per minute at most
const RETRY_MS = 10 * 60_000; // after a "not now" (busy, draft), ask again this much later
const APPS = new Set(["claude-code", "codex"]);
const ZZ = "💤 ";

// 1 чат, 2 чата, 5 чатов.
const chats = (n) => (n % 10 === 1 && n % 100 !== 11 ? "чат" : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? "чата" : "чатов");

export default class AgentSleep extends View {
  init(_props, cx) {
    this.sleeping = [];
    this.seen = new Map(); // terminal → when it was last on screen
    this.skip = new Map(); // terminal → not before (ms)
    this.waking = new Set();
    this.woke = new Map(); // terminal → when we last woke it
    this.noWake = null; // the tab just put to sleep by hand, while it's still shown
    this.queue = Promise.resolve();
    this.started = Date.now();
    if (checking()) return;
    this.tick(cx, false);
    cx.timer.every(TICK_MS, (cx) => this.tick(cx, false));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "sleep-idle") this.tick(cx, true);
        else if (c === "sleep-this") this.sleepThis(cx);
        else if (c === "wake-all") this.wakeAll(cx);
        else if (c === "sleep-forced") {
          const f = this.forced;
          this.forced = null;
          if (f && Date.now() - f.at < 120_000) this.sleepAgent(agents().find((x) => x.address === f.terminal), cx, true);
        }
      }
    });
  }

  // sleep.py one at a time: they all write the journal.
  call(args) {
    const job = this.queue.then(async () => {
      const r = await exec("python3", ["-I", `${appHome()}/mods/agent-sleep/sleep.py`, ...args], { timeout: 90_000 });
      const out = JSON.parse(r.stdout || "{}");
      if (out.error) throw new Error(out.error);
      return out;
    });
    this.queue = job.catch(() => {});
    return job;
  }

  // A status from sleep.py: chats that ended their sleep, then the list of those still asleep.
  absorb(st, cx) {
    for (const r of st.ended) if (r.why !== "closed") this.restoreName(r);
    for (const r of st.ended) if (r.why === "cancelled")
      notify({ title: `Чат не разбужен: ${r.title}`, body: "В его вкладке теперь обычный shell, сам чат сохранён на диске.", level: "info" });
    for (const r of st.ended) if (r.draft && r.why !== "closed") {
      const text = String(r.draft);
      notify({ title: `${r.title}: в поле ввода было`, body: `«${text.length > 90 ? text.slice(0, 90) + "…" : text}» — если это был твой черновик, он вот. Подсказку Claude можно не замечать.`,
        level: "info", timeout: 8000 });
    }
    this.adopted(st.sleeping, cx);
    this.publish(st.sleeping, cx);
  }

  // Chats that were running when the Mac restarted, taken in asleep by sleep.py: their tab gets
  // 💤 like any sleeping one, and its name is noted so waking gives it back.
  adopted(list, cx) {
    const fresh = list.filter((r) => r.adopted && !r.tab && !this.waking.has(r.terminal));
    const placed = [];
    for (const r of fresh) {
      const id = panes().find((p) => p.terminal === r.terminal)?.tab;
      const tab = id && this.tabInfo(id);
      if (!tab) continue; // the window hasn't got its pane yet: next tick
      const meta = { tab: id, named: Boolean(tab.named), name: tab.name ?? null };
      r.tab = id;
      if (!String(tab.name ?? "").startsWith(ZZ.trim())) run("tab.rename", { id, name: ZZ + (meta.named ? meta.name : r.title) });
      placed.push(r.title);
      this.call(["meta", r.terminal, JSON.stringify(meta)]).catch((e) => console.log(`agent-sleep: ${e.message}`));
    }
    if (placed.length)
      notify({ title: `После перезапуска вернул ${placed.length} ${chats(placed.length)}`,
        body: `Они спят (💤) и проснутся, когда откроешь вкладку: ${placed.slice(0, 4).join(", ")}${placed.length > 4 ? "…" : ""}`,
        level: "success", timeout: 8000 });
  }

  publish(list, cx) {
    this.sleeping = list;
    setShared("agent-sleep.list", list.map((r) => ({ ...r, tab: this.tabOf(r) })));
    cx.notify();
  }

  tabOf(r) {
    return panes().find((p) => p.terminal === r.terminal)?.tab ?? r.tab;
  }

  tabInfo(id) {
    for (const s of spaces()) for (const t of s.tabs) if (t.id === id) return t;
    return null;
  }

  // Its tab back to the name it had: unnamed tabs follow the agent again.
  restoreName(r) {
    const id = this.tabOf(r);
    const tab = id && this.tabInfo(id);
    if (!tab || !String(tab.name ?? "").startsWith(ZZ.trim())) return;
    run("tab.rename", { id, name: r.named ? r.name ?? "" : "" });
  }

  markSeen(now) {
    const f = focused();
    for (const a of agents()) if (a.focused || (f && a.tab === f.tab)) this.seen.set(a.address, now);
  }

  candidates(now, force) {
    const f = focused();
    const awake = new Set(terminals().filter((x) => x.labels?.awake === "1").map((x) => x.address));
    return agents().filter((a) => {
      if (!APPS.has(a.app ?? a.program?.key) || a.pinned || awake.has(a.address) || a.address.includes("/")) return false;
      if (a.status !== "idle" && a.status !== "done") return false;
      if (a.focused || (f && a.tab === f.tab)) return false;
      if ((this.skip.get(a.address) ?? 0) > now) return false;
      if (force) return true;
      const quiet = Math.max(a.since ?? 0, this.seen.get(a.address) ?? 0, this.started);
      return now - quiet >= SLEEP_AFTER_MIN * 60_000;
    }).sort((x, y) => (x.since ?? 0) - (y.since ?? 0));
  }

  tick(cx, force) {
    cx.spawn(async (cx) => {
      const now = Date.now();
      this.markSeen(now);
      try {
        this.absorb(await this.call(["status"]), cx);
      } catch (e) {
        console.log(`agent-sleep: ${e.message}`);
        return;
      }
      const list = this.candidates(now, force);
      const slept = [];
      for (const a of force ? list : list.slice(0, PER_TICK)) {
        const r = await this.sleepOne(a, cx, false, true);
        if (r && !r.skip) slept.push(r);
      }
      if (force) {
        const mb = slept.reduce((s, r) => s + (r.mb ?? 0), 0);
        notify(slept.length
          ? { title: `Уснули ${slept.length}`, body: `Освобождено ~${mb} MB`, level: "success", timeout: 4000 }
          : { title: "Некого усыплять", body: "Простаивающих агентов без фоновой работы нет.", level: "info", timeout: 4000 });
      }
    });
  }

  // The record of a chat put to sleep, or { skip, why, ... } when it wasn't (sleep.py), or null
  // on an error. `force`: even with text in its input box.
  // `auto`: by the timer or "sleep idle": a Claude Code chat's input text doesn't stop it.
  async sleepOne(a, cx, force = false, auto = false) {
    const tab = this.tabInfo(a.tab);
    const meta = { tab: a.tab, named: Boolean(tab?.named), name: tab?.name ?? null, title: a.title,
      ...(force ? { force: true } : {}), ...(auto && (a.app ?? a.program?.key) === "claude-code" ? { ignore_draft: true } : {}) };
    try {
      const r = await this.call(["sleep", a.address, JSON.stringify(meta)]);
      if (r.skip) {
        this.skip.set(a.address, Date.now() + RETRY_MS);
        return r;
      }
      run("tab.rename", { id: a.tab, name: ZZ + (meta.named ? meta.name : r.title) });
      this.absorb(await this.call(["status"]), cx);
      return r;
    } catch (e) {
      this.skip.set(a.address, Date.now() + RETRY_MS);
      notify({ title: "Агент не уснул", body: `${a.title || a.address}: ${e.message}`, level: "warning" });
      return null;
    }
  }

  sleepThis(cx) {
    const f = focused();
    this.sleepAgent(agents().find((x) => x.address === f?.terminal) ?? agents().find((x) => x.tab === f?.tab), cx);
  }

  // By hand: this agent, now (sleep.py still refuses one that is busy or has unsent text).
  sleepAgent(a, cx, force = false) {
    if (!a || !APPS.has(a.app ?? a.program?.key) || a.address.includes("/")) {
      notify({ title: "Здесь нет агента Claude Code или Codex", level: "info", timeout: 3000 });
      return;
    }
    // A tab shown now would wake at once: it stays asleep until you've left it once.
    if (a.tab === focused()?.tab) this.noWake = a.tab;
    cx.spawn(async (cx) => {
      const r = await this.sleepOne(a, cx, force);
      if (!r) return; // an error: sleepOne said so
      if (!r.skip) return notify({ title: `Уснул: ${r.title}`, body: `Освобождено ~${r.mb} MB`, level: "success", timeout: 3000 });
      this.skip.delete(a.address); // by hand: no waiting before the next try
      this.refused(a, r);
    });
  }

  // Why a chat put to sleep by hand wasn't, in words.
  refused(a, r) {
    const name = a.title || a.address;
    if (r.why === "draft") {
      this.forced = { terminal: a.address, at: Date.now() };
      const text = String(r.draft ?? "");
      return notify({ title: "В поле ввода есть текст — не усыпил",
        body: `«${text.length > 70 ? text.slice(0, 70) + "…" : text}». Если это серая подсказка Claude, а не твой черновик, нажми сюда: усыплю всё равно.`,
        level: "warning", timeout: 15000, action: { name: "agent-sleep.sleep-forced" } });
    }
    const say = {
      state: r.state === "working" ? "Он сейчас работает." : r.state === "blocked" ? "Он ждёт твоего ответа." : `Он сейчас в состоянии «${r.state}».`,
      running: `Ещё работают его процессы: ${(r.running ?? []).join(", ")}. Они бы остановились вместе с ним.`,
      nochat: "В этом чате ещё ничего не было: сохранять нечего. Его можно просто закрыть.",
      process: "Агент запущен не отдельным процессом: его нельзя остановить, не закрыв терминал.",
      app: "Усыплять умею только Claude Code и Codex.",
      gone: "Этого терминала уже нет.",
    }[r.why] ?? r.skip;
    notify({ title: `Не усыпил: ${name}`, body: say, level: "info", timeout: 6000 });
  }

  wake(r, cx) {
    // One wake per chat: a list refresh can still show it asleep for a moment.
    if (this.waking.has(r.terminal) || Date.now() - (this.woke.get(r.terminal) ?? 0) < 30_000) return;
    this.waking.add(r.terminal);
    this.woke.set(r.terminal, Date.now());
    cx.spawn(async (cx) => {
      try {
        await this.call(["wake", r.terminal]);
        this.restoreName(r);
        this.absorb(await this.call(["status"]), cx);
      } catch (e) {
        notify({ title: "Не удалось разбудить", body: `${r.title}: ${e.message}`, level: "error" });
      }
      this.waking.delete(r.terminal);
      this.seen.set(r.terminal, Date.now());
    });
  }

  wakeAll(cx) {
    for (const r of this.sleeping) this.wake(r, cx);
  }

  render(cx) {
    // A request from the Agents list's menu: taken once, by this copy, out of the draw.
    const req = shared("agent-sleep.request");
    if (req && !checking()) cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (shared("agent-sleep.request")?.at !== req.at) return;
      setShared("agent-sleep.request", null);
      if (Date.now() - req.at < 10_000) this.sleepAgent(agents().find((x) => x.address === req.terminal), cx);
    });
    // Opening a sleeping chat's tab wakes it. A tab put to sleep by hand stays
    // asleep until you've left it once.
    const f = focused();
    if (this.noWake && f?.tab !== this.noWake) this.noWake = null;
    if (f?.tab && f.tab !== this.noWake && !checking()) {
      const r = this.sleeping.find((r) => this.tabOf(r) === f.tab);
      if (r) this.wake(r, cx);
    }
    return div();
  }
}
