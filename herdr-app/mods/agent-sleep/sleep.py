#!/usr/bin/env python3
"""Puts idle agents to sleep and wakes them: the chat stays on disk, the
process goes, the tab stays with a tiny waiter (zzz) in it.

  sleep.py sleep <terminal> '<json: {tab, named, name, force?, ignore_draft?}>'   stop the agent, leave zzz
    (a skip says why: {skip, why: state|draft|running|nochat|process|app|gone, ...};
     force / ignore_draft: sleep even with text in its input box; the text is kept as `draft`)
  sleep.py status                                          housekeeping, print the list
  sleep.py wake <terminal>                                 resume the chat in its tab
  sleep.py meta <terminal> '<json: {tab, named, name}>'     note the tab of an adopted chat

Journal: ~/.local/state/herdr-sleep/sleeping.json
  {"<terminal>": {agent, sessionId, configDir, argv, cwd, title, pid, slept, tab, named, name, unseen}}

Status of a record, from what runs in its terminal:
  zzz for it          sleeping
  the agent           woken (by Enter, a tab open, or by hand): forgotten
  a shell, same pid   the person pressed Ctrl-C in zzz: forgotten (same boot only:
                      pids repeat after a reboot)
  a shell, new pid    a restart (reboot, core loss) replaced zzz: zzz is put back
  no terminal         the tab was closed: forgotten, once a core that answers has
                      lacked it for 10 minutes (after a reboot terminals come back late)
Adopted: an agent that was running when the Mac restarted (Agent resume marks it
"lost") is put to sleep here too, so it comes back by itself and wakes when its
tab opens, instead of all of them starting at once. Every record dropped goes to
forgotten.jsonl beside the journal.
Session lookup and resume commands are Agent resume's (mods/agent-resume/resume.py).
"""
import json, os, re, shlex, signal, subprocess, sys, time

MODS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(MODS, "agent-resume"))
sys.path.insert(0, os.path.join(MODS, "tasks"))
import resume  # noqa: E402
import work  # noqa: E402

HOME = os.path.expanduser("~")
JOURNAL = os.path.join(HOME, ".local", "state", "herdr-sleep", "sleeping.json")
ZZZ = os.path.join(os.path.dirname(os.path.abspath(__file__)), "zzz")
AGENTS = {"claude-code": "claude", "codex": "codex"}
SHELLS = resume.SHELLS
# What an empty input box shows on its own (hc read has no colors to tell them apart).
PLACEHOLDER = re.compile(r'^(Try ".*"|Ask Codex.*|Implement \{feature\}|Find and fix a bug in @filename|Explain this codebase|'
                         r'Summarize recent commits|Write tests for @filename|Improve documentation in @filename|'
                         r'Run /review on my current changes|Use /skills.*)$')
# hc called from a terminal wraps a send in <hc from=…> for its parent; this one speaks for the person.
ENV = {k: v for k, v in os.environ.items() if not k.startswith("HC_")}


def hc(*args):
    r = subprocess.run(["hc", *args], capture_output=True, text=True, timeout=20, env=ENV)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip() or f"hc {args[0]} failed")
    return r.stdout


def get(addr):
    try:
        return json.loads(hc("get", addr, "--json"))
    except Exception:
        return None


def load():
    try:
        return json.load(open(JOURNAL))
    except Exception:
        return {}


def save(j):
    os.makedirs(os.path.dirname(JOURNAL), exist_ok=True)
    tmp = JOURNAL + ".tmp"
    with open(tmp, "w") as f:
        json.dump(j, f, ensure_ascii=False, indent=1)
    os.replace(tmp, JOURNAL)


def draft(addr):
    """Text the person left in the agent's input box, else None."""
    try:
        lines = json.loads(hc("read", addr, "--json")).get("text", "").splitlines()
    except Exception:
        return None
    for line in reversed(lines[-40:]):
        s = line.strip().strip("│").strip()
        m = re.match(r"^(?:❯|›|>)\s?(.*)$", s)
        if m:
            text = m.group(1).strip()
            return None if not text or PLACEHOLDER.match(text) else text
    return None


def busy(addr):
    """Subagents, background commands or processes it left running: they'd die with it."""
    import io, contextlib
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            work.cmd_summary([addr])
        d = json.loads(buf.getvalue() or "{}").get(addr) or {}
    except Exception:
        return None
    names = (d.get("agents") or []) + (d.get("shells") or []) + (d.get("loose") or [])
    return names or None


def zzz_line(addr, rec):
    # A leading space keeps it out of shell history (with HIST_IGNORE_SPACE).
    return " " + shlex.join([ZZZ, addr, rec.get("title") or rec["agent"], "--"]) + " " + resume.command(rec)


def tree_mb(pid):
    """Memory of a process and everything under it, in MB."""
    rows = subprocess.run(["ps", "-A", "-o", "pid=,ppid=,rss="], capture_output=True, text=True).stdout.split("\n")
    kids, rss = {}, {}
    for r in rows:
        parts = r.split()
        if len(parts) == 3:
            kids.setdefault(parts[1], []).append(parts[0])
            rss[parts[0]] = int(parts[2])
    total, todo = 0, [str(pid)]
    while todo:
        p = todo.pop()
        total += rss.get(p, 0)
        todo += kids.get(p, [])
    return round(total / 1024)


def wait_for(addr, test, secs):
    end = time.time() + secs
    while time.time() < end:
        t = get(addr)
        if t and test(t):
            return t
        time.sleep(0.25)
    return None


def fg(t):
    return t.get("foreground") or {}


def is_zzz(t, addr):
    argv = fg(t).get("argv") or []
    return len(argv) >= 3 and argv[1] == ZZZ and argv[2] == addr


def at_shell(t):
    f = fg(t)
    return f.get("name") in SHELLS or (f.get("pid") and f.get("pid") == t.get("pid"))


def do_sleep(addr, meta):
    t = get(addr)
    if not t:
        return {"skip": "no such terminal", "why": "gone"}
    st = t.get("status") or {}
    agent = AGENTS.get(st.get("app"))
    if not agent:
        return {"skip": "not Claude Code or Codex", "why": "app"}
    if st.get("state") not in ("idle", "done"):
        return {"skip": f"it is {st.get('state')}", "why": "state", "state": st.get("state")}
    # Text in the input box may be the person's draft, or Claude Code's grey prompt suggestion:
    # the screen text can't tell. `force` (they saw the text and said sleep anyway) and
    # `ignore_draft` (auto sleep of a Claude chat) go on; the text is kept in the record, and
    # shown when the chat wakes, in case it was a draft.
    text = draft(addr)
    if text and not (meta.get("force") or meta.get("ignore_draft")):
        return {"skip": "unsent text in its input", "why": "draft", "draft": text}
    left = busy(addr)
    if left:
        return {"skip": "still running: " + ", ".join(left[:3]), "why": "running", "running": left[:3]}
    s = resume.session_of(addr, agent)
    if not s:
        return {"skip": "its chat wasn't found", "why": "nochat"}
    title = resume.claude_title(s.pop("file", None)) if agent == "claude" else None
    title = title or meta.get("title") or ("Claude Code" if agent == "claude" else "Codex")
    pid = fg(t).get("pid")
    if not pid or pid == t.get("pid"):
        return {"skip": "the agent isn't its own process", "why": "process"}
    rec = {"agent": agent, **s, "title": title, "pid": t.get("pid"), "boot": resume.BOOT, "slept": int(time.time() * 1000),
           "tab": meta.get("tab"), "named": bool(meta.get("named")), "name": meta.get("name"),
           "unseen": st.get("state") == "done", "draft": text or None}
    rec["mb"] = mb = tree_mb(pid)
    os.kill(int(pid), signal.SIGTERM)
    t = wait_for(addr, at_shell, 10)
    if not t:
        try:
            os.kill(int(pid), signal.SIGKILL)
        except ProcessLookupError:
            pass
        t = wait_for(addr, at_shell, 5)
        if not t:
            return {"error": "the agent didn't stop"}
    hc("send", addr, zzz_line(addr, rec))
    if not wait_for(addr, lambda t: is_zzz(t, addr), 8):
        # The chat is safe on disk either way; say so, and resume it here.
        hc("send", addr, resume.command(rec))
        return {"error": "the waiter didn't start; the chat was resumed"}
    j = load()
    j[addr] = rec
    save(j)
    return {"slept": addr, "title": title, "agent": agent, "mb": mb}


GONE_GRACE_S = 10 * 60  # a terminal missing this long (with the core answering) was closed


def live_terminals():
    """Addresses the core lists as live, or None when it doesn't answer."""
    try:
        return {t.get("address") for t in json.loads(hc("ls", "--json")).get("terminals", [])
                if t.get("state") in (None, "live")}
    except Exception:
        return None


def adopt(j):
    """Chats Agent resume found lost after a restart, taken in as sleeping ones (pid -1:
    the loop below then starts zzz in the fresh shell). The tab is noted later (meta)."""
    try:
        lost = json.load(open(resume.JOURNAL))
    except Exception:
        return
    now = int(time.time() * 1000)
    for addr, r in lost.items():
        if not r.get("lost") or addr in j or not r.get("sessionId") or r.get("missing"):
            continue
        j[addr] = {"agent": r["agent"], "sessionId": r["sessionId"], "configDir": r.get("configDir"),
                   "cwd": r.get("cwd"), "argv": r.get("argv") or [],
                   "title": r.get("title") or ("Claude Code" if r["agent"] == "claude" else "Codex"),
                   "pid": -1, "slept": now, "tab": None, "named": False, "name": None,
                   "unseen": False, "draft": None, "adopted": True}


def drop(j, addr, why):
    resume.forget(JOURNAL, addr, j.pop(addr), why)


def status():
    j = load()
    adopt(j)
    sleeping, ended = [], []
    live = None
    for addr, rec in list(j.items()):
        t = get(addr)
        if not t or t.get("state") not in (None, "live"):
            # Right after a reboot the core may not answer yet, or not have brought the
            # terminals back: that is no closed tab. Forget only one missing for a while
            # from a core that answers.
            live = live if live is not None else live_terminals()
            now = time.time()
            if live is None or addr in live:
                sleeping.append({"terminal": addr, **rec})
                continue
            rec.setdefault("missing", now)
            if now - rec["missing"] < GONE_GRACE_S:
                sleeping.append({"terminal": addr, **rec})
                continue
            ended.append({"terminal": addr, **rec, "why": "closed"})
            drop(j, addr, "closed")
            continue
        rec.pop("missing", None)
        if is_zzz(t, addr):
            rec["pid"], rec["boot"] = t.get("pid"), resume.BOOT
            sleeping.append({"terminal": addr, **rec})
        elif at_shell(t) and t.get("pid") == rec.get("pid") and rec.get("boot") == resume.BOOT:
            ended.append({"terminal": addr, **rec, "why": "cancelled"})
            drop(j, addr, "cancelled")
        elif at_shell(t):
            # A restart left a fresh shell where zzz was: put the waiter back.
            try:
                hc("send", addr, zzz_line(addr, rec))
                rec["pid"] = t.get("pid")
                sleeping.append({"terminal": addr, **rec})
            except Exception:
                sleeping.append({"terminal": addr, **rec})
        else:
            ended.append({"terminal": addr, **rec, "why": "woken"})
            j.pop(addr)
    save(j)
    keep = ("terminal", "agent", "title", "slept", "tab", "named", "name", "unseen", "configDir", "cwd", "mb", "draft", "adopted")
    return {"sleeping": [{k: r.get(k) for k in keep} for r in sleeping],
            "ended": [{k: r.get(k) for k in keep + ("why",)} for r in ended]}


def meta(addr, m):
    j = load()
    rec = j.get(addr)
    if not rec:
        return {"skip": "not sleeping"}
    rec.update({"tab": m.get("tab"), "named": bool(m.get("named")), "name": m.get("name")})
    save(j)
    return {"ok": addr}


def wake(addr):
    j = load()
    rec = j.get(addr)
    if not rec:
        return {"skip": "not sleeping"}
    t = get(addr)
    if t and is_zzz(t, addr):
        os.kill(int(fg(t)["pid"]), signal.SIGUSR1)
        # Wait until zzz has handed over, so no later call signals it again.
        wait_for(addr, lambda t: not is_zzz(t, addr), 5)
        return {"woken": addr}
    if t and at_shell(t):
        hc("send", addr, resume.command(rec))
        return {"woken": addr}
    return {"skip": "something else runs there"}


if __name__ == "__main__":
    cmd, args = (sys.argv[1] if len(sys.argv) > 1 else "status"), sys.argv[2:]
    try:
        if cmd == "sleep":
            res = do_sleep(args[0], json.loads(args[1]) if len(args) > 1 else {})
        elif cmd == "wake":
            res = wake(args[0])
        elif cmd == "status":
            res = status()
        elif cmd == "meta":
            res = meta(args[0], json.loads(args[1]))
        else:
            res = {"error": f"unknown command {cmd}"}
    except Exception as e:
        res = {"error": str(e)}
    print(json.dumps(res, ensure_ascii=False))
