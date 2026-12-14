#!/usr/bin/env python3
"""Remembers which agent session runs in which Herdr terminal, so a restart
(reboot, logout, core crash) that leaves only empty shells can be undone.

  resume.py snapshot            update the journal, print {"pending": [...]}
  resume.py restore <t>...      resume those terminals' sessions in them
  resume.py dismiss <t>...      forget them

Journal: ~/.local/state/herdr-resume/journal.json
  {"<terminal>": {agent, sessionId, configDir, argv, title, where, cwd, pid, seen, lost}}

A terminal whose agent is gone while its root process (pid) is the one we saw
running the agent: the person quit the agent, so it's forgotten. A different
pid means the core replaced a lost program with a shell: that one is "lost"
and offered back. Session lookup is the Tasks panel's (mods/tasks/work.py).
"""
import json, os, shlex, subprocess, sys, time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "tasks"))
import work  # noqa: E402

HOME = os.path.expanduser("~")
JOURNAL = os.path.join(HOME, ".local", "state", "herdr-resume", "journal.json")
AGENTS = {"claude-code": "claude", "codex": "codex"}
SHELLS = ("zsh", "bash", "fish", "sh", "-zsh", "-bash")


def hc(*args):
    r = subprocess.run(["hc", *args], capture_output=True, text=True, timeout=15)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip() or f"hc {args[0]} failed")
    return r.stdout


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


def claude_live(sid):
    """Is this Claude session open in some process right now (resumed elsewhere)?"""
    for cfg in work.CLAUDE_DIRS:
        d = os.path.join(cfg, "sessions")
        for name in os.listdir(d) if os.path.isdir(d) else []:
            if not name.endswith(".json"):
                continue
            try:
                r = json.load(open(os.path.join(d, name)))
                if r.get("sessionId") == sid:
                    os.kill(int(r["pid"]), 0)
                    return True
            except Exception:
                continue
    return False


def claude_title(path):
    """The chat's name as Claude shows it: the person's /rename, else its own title."""
    if not path:
        return None
    try:
        out = subprocess.run(["grep", "-a", "-E", '"type":"(custom-title|ai-title|summary)"', path],
                             capture_output=True, text=True, timeout=10).stdout.splitlines()
    except Exception:
        return None
    custom = ai = None
    for line in out:
        try:
            e = json.loads(line)
        except Exception:
            continue
        if e.get("type") == "custom-title":
            custom = e.get("customTitle") or custom
        else:
            ai = e.get("aiTitle") or e.get("summary") or ai
    return custom or ai


def codex_flags(argv):
    """Launch flags worth keeping on resume: approval mode, daemon, config profile."""
    out, i = [], 0
    while i < len(argv):
        w = argv[i]
        if w in ("--approve-for-me", "--no-daemon"):
            out.append(w)
        elif w in ("-p", "--profile") and i + 1 < len(argv):
            out += [w, argv[i + 1]]
            i += 1
        elif w.startswith("--profile="):
            out.append(w)
        i += 1
    return out


def session_of(addr, agent):
    if agent == "claude":
        c = work.find_claude(addr)
        if not c or not c.get("sessionId"):
            return None
        return {"sessionId": c["sessionId"], "configDir": c["configDir"], "cwd": c.get("cwd"), "file": c.get("file"), "argv": []}
    c = work.find_codex(addr)
    if not c or not c.get("main"):
        return None
    _f, meta = c["main"]
    if not meta.get("id"):
        return None
    tuis = work._TUIS[0] if work._TUIS else {}
    argv = tuis.get(c["pid"], (None, []))[1]
    flags = codex_flags(argv)
    return {"sessionId": meta["id"], "configDir": None, "cwd": c.get("cwd") or meta.get("cwd"), "title": None, "argv": flags}


def snapshot():
    j = load()
    now = int(time.time() * 1000)
    live = json.loads(hc("ls", "--json")).get("terminals", [])
    seen = set()
    for t in live:
        addr = t["address"]
        seen.add(addr)
        agent = AGENTS.get(t.get("agent"))
        try:
            pid = json.loads(hc("get", addr, "--json")).get("pid")
        except Exception:
            continue
        rec = j.get(addr)
        if agent:
            s = session_of(addr, agent)
            if s:
                same = rec and rec.get("sessionId") == s["sessionId"]
                # Titles change rarely and logs are big: look again only every 10 minutes.
                fresh = same and now - (rec.get("titled") or 0) < 600_000
                title = rec.get("title") if fresh else (claude_title(s.pop("file", None)) if agent == "claude" else None)
                s.pop("file", None)
                j[addr] = {"agent": agent, **s, "title": title, "titled": rec.get("titled") if fresh else now,
                           "where": t.get("where"), "pid": pid, "seen": now, "lost": False}
            # else: an agent runs but its session isn't found right now; keep what we had
        elif rec:
            if rec.get("pid") == pid and not rec.get("lost"):
                j.pop(addr)  # the person quit the agent; the shell is the same process
            else:
                rec["lost"] = True
    for addr in list(j):
        if addr not in seen:
            j.pop(addr)  # the terminal was closed
        elif j[addr].get("lost") and j[addr]["agent"] == "claude" and claude_live(j[addr]["sessionId"]):
            j.pop(addr)  # already resumed somewhere else
    save(j)
    pending = [{"terminal": a, **{k: r.get(k) for k in ("agent", "sessionId", "title", "where", "configDir", "seen")}}
               for a, r in j.items() if r.get("lost")]
    pending.sort(key=lambda r: -(r.get("seen") or 0))
    return {"pending": pending}


def command(rec):
    sid = rec["sessionId"]
    if rec["agent"] == "codex":
        return shlex.join(["codex", "resume", *rec.get("argv", []), sid])
    cfg = rec.get("configDir")
    if not cfg or os.path.realpath(cfg) == os.path.realpath(os.path.join(HOME, ".claude")):
        # Setting CLAUDE_CONFIG_DIR, even to ~/.claude, makes Claude look for another Keychain login.
        return shlex.join(["env", "-u", "CLAUDE_CONFIG_DIR", "claude", "--resume", sid])
    return shlex.join(["env", f"CLAUDE_CONFIG_DIR={cfg}", "claude", "--resume", sid])


def restore(addrs):
    j = load()
    done, failed = [], {}
    for a in addrs:
        rec = j.get(a)
        if not rec or not rec.get("lost"):
            failed[a] = "nothing to resume"
            continue
        try:
            t = json.loads(hc("get", a, "--json"))
            if (t.get("foreground") or {}).get("name") not in SHELLS:
                failed[a] = "something already runs there"
                continue
            hc("send", a, command(rec))
            rec["lost"] = False
            rec["pid"] = t.get("pid")
            done.append(a)
        except Exception as e:
            failed[a] = str(e)
    save(j)
    return {"restored": done, "failed": failed}


def dismiss(addrs):
    j = load()
    for a in addrs:
        j.pop(a, None)
    save(j)
    return {"dismissed": addrs}


if __name__ == "__main__":
    cmd, args = (sys.argv[1] if len(sys.argv) > 1 else "snapshot"), sys.argv[2:]
    try:
        res = {"snapshot": lambda: snapshot(), "restore": lambda: restore(args), "dismiss": lambda: dismiss(args)}[cmd]()
    except KeyError:
        res = {"error": f"unknown command {cmd}"}
    except Exception as e:
        res = {"error": str(e)}
    print(json.dumps(res, ensure_ascii=False))
