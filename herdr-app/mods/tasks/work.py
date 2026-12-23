#!/usr/bin/env python3
"""Subagents and background commands of the Claude Code session in one Herdr terminal.

  work.py list <terminal-id>   →  {"agent", "configDir", "sessionId", "now", "subagents": [...], "shells": [...]}
  work.py stop <terminal-id> <shell-id>   →  {"stopped": [pids]} — SIGTERM to what writes its output file

Read from the files Claude Code writes, so it sees everything the session ran,
running or ended (the agent-crabs pane gets the same through hooks):
  <project>/<session>.jsonl                 — Agent / Bash calls, results, task notifications
  <project>/<session>/subagents/agent-*.jsonl, *.meta.json
  backgroundTaskId output files             — "[exited with code N]" when a shell ends
"""
import glob, json, os, re, subprocess, sys, time

HOME = os.path.expanduser("~")
# ~/.claude-skynet: CTI Skynet's profile (`skynet claude`).
CLAUDE_DIRS = [os.path.join(HOME, ".claude"), os.path.join(HOME, ".claude-account2"), os.path.join(HOME, ".claude-skynet")]
DETACHED = True  # list also looks for processes the agent left running
QUIET = 90  # a running subagent with no entry for this long is flagged

# API list prices per million tokens: input, output, cache read (cache write = 1.25 × input).
# Same table as the agent-crabs mod: under a subscription it's the API-equivalent cost.
PRICES = {
    "fable-5.1": (10, 50, 0.25), "mythos-5.1": (10, 50, 0.25), "fable-5": (10, 50, 1),
    "opus-5.5": (4, 20, 0.2), "opus-5": (5, 25, 0.5), "opus-4.8": (5, 25, 0.5), "opus-4.7": (5, 25, 0.5),
    "opus-4.6": (5, 25, 0.5), "sonnet-5.5": (2, 10, 0.2), "sonnet-5": (2, 10, 0.2), "sonnet-4.6": (3, 15, 0.3),
    "haiku-5.5": (0.1, 0.5, 0.01), "haiku-4.5": (1, 5, 0.1),
}
LONG_PROMPT = {"haiku-5.5": (100_000, 5)}
SMALL_WINDOW = {"haiku-4.5": 200_000}
READ = {"Read", "Glob", "Grep", "LS", "NotebookRead"}
EDIT = {"Edit", "Write", "MultiEdit", "NotebookEdit"}


def out(obj):
    print(json.dumps(obj, ensure_ascii=False))


def model_key(model):
    m = re.search(r"(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?!\d)", model or "", re.I)
    if not m:
        return ""
    return f"{m.group(1).lower()}-{m.group(2)}" + (f".{m.group(3)}" if m.group(3) else "")


def cost_of(model, u):
    key = model_key(model)
    p = PRICES.get(key)
    if not p:
        return None
    pin, pout, pread = p
    prompt = u["in"] + u["cr"] + u["cw"]
    above, factor = LONG_PROMPT.get(key, (None, 1))
    f = factor if above and prompt > above else 1
    return (u["in"] * pin + u["out"] * pout + u["cr"] * pread + u["cw"] * pin * 1.25) * f / 1e6


def ts(s):
    try:
        return time.mktime(time.strptime(s[:19], "%Y-%m-%dT%H:%M:%S")) - time.timezone if s else None
    except Exception:
        return None


_ENV = {}


def in_terminal(pid, tid):
    # Cached per run: summary asks about many terminals against the same pids.
    if pid not in _ENV:
        try:
            _ENV[pid] = subprocess.run(["ps", "eww", "-o", "command=", "-p", str(pid)], capture_output=True, text=True, timeout=5).stdout
        except Exception:
            _ENV[pid] = ""
    return f" HC_TERMINAL_ID={tid} " in _ENV[pid] + " "


def find_claude(tid):
    for cfg in CLAUDE_DIRS:
        for reg in glob.glob(os.path.join(cfg, "sessions", "*.json")):
            try:
                r = json.load(open(reg))
            except Exception:
                continue
            if r.get("pid") and in_terminal(r["pid"], tid):
                logs = glob.glob(os.path.join(cfg, "projects", "*", f"{r.get('sessionId')}.jsonl"))
                return {"configDir": cfg, "sessionId": r.get("sessionId"), "cwd": r.get("cwd"), "file": logs[0] if logs else None, "pid": str(r["pid"])}
    return None


def tags(text, tag):
    return [m.strip() for m in re.findall(rf"<{tag}>([\s\S]*?)</{tag}>", text)]


def endings(text):
    """{task id: (status, summary)} from <task-notification> blocks in a text."""
    res = {}
    for block in tags(text, "task-notification"):
        word = (tags(block, "status") or ["completed"])[0].lower()
        status = "done" if word == "completed" else "stopped" if word in ("killed", "stopped") else "failed"
        summary = (tags(block, "summary") or [None])[0]
        for i in tags(block, "task-id") + tags(block, "shell-id") + tags(block, "tool-use-id"):
            res[i] = (status, summary)
    return res


def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(b.get("text", "") if isinstance(b, dict) else str(b) for b in content)
    return ""


def short_arg(name, i):
    if name in READ | EDIT and i.get("file_path"):
        return os.path.basename(i["file_path"])
    for k in ("description", "pattern", "command", "query", "url", "prompt", "skill"):
        if i.get(k):
            return str(i[k]).splitlines()[0][:90]
    return ""


def tail(path, size):
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - size))
            return f.read().decode("utf-8", "replace")
    except Exception:
        return ""


def scan_main(log):
    """Agent and Bash calls of the main conversation and how they ended."""
    calls, results, shells, ends = {}, {}, {}, {}
    with open(log, encoding="utf-8", errors="replace") as f:
        for line in f:
            interesting = ('"tool_use"' in line and ('"Agent"' in line or '"Task"' in line or '"Bash"' in line)) \
                or "backgroundTaskId" in line or "task-notification" in line or '"tool_result"' in line and "agentId" in line
            if not interesting:
                continue
            try:
                d = json.loads(line)
            except Exception:
                continue
            content = (d.get("message") or {}).get("content")
            if "task-notification" in line:
                ends.update(endings(line))
            if isinstance(content, list):
                for b in content:
                    if not isinstance(b, dict):
                        continue
                    if b.get("type") == "tool_use" and b.get("name") in ("Agent", "Task", "Bash"):
                        calls[b["id"]] = {"name": b["name"], "input": b.get("input") or {}, "ts": d.get("timestamp")}
                    elif b.get("type") == "tool_result" and b.get("tool_use_id"):
                        results[b["tool_use_id"]] = {"error": bool(b.get("is_error")), "text": text_of(b.get("content")), "ts": d.get("timestamp")}
            r = d.get("toolUseResult")
            if isinstance(r, dict) and r.get("backgroundTaskId"):
                use = next((b.get("tool_use_id") for b in content or [] if isinstance(b, dict) and b.get("tool_use_id")), None)
                path = re.search(r"written to: (\S+?\.output)", json.dumps(content))
                shells[r["backgroundTaskId"]] = {"use": use, "ts": d.get("timestamp"), "file": path.group(1) if path else None}
    return calls, results, shells, ends


def scan_agent(path):
    """Usage, current step, todos, files and result of one subagent transcript."""
    usage = {"in": 0, "out": 0, "cr": 0, "cw": 0}
    seen, files, ops = set(), {}, 0
    model, ctx, last_ts, first_ts, current, todos, result, children, pending = None, 0, None, None, None, None, None, [], {}
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                d = json.loads(line)
            except Exception:
                continue
            first_ts = first_ts or d.get("timestamp")
            last_ts = d.get("timestamp") or last_ts
            m = d.get("message") or {}
            if d.get("type") == "assistant":
                model = m.get("model") or model
                u = m.get("usage") or {}
                if m.get("id") and m["id"] not in seen and u:
                    seen.add(m["id"])
                    usage["in"] += u.get("input_tokens", 0)
                    usage["out"] += u.get("output_tokens", 0)
                    usage["cr"] += u.get("cache_read_input_tokens", 0)
                    usage["cw"] += u.get("cache_creation_input_tokens", 0)
                    ctx = u.get("input_tokens", 0) + u.get("cache_read_input_tokens", 0) + u.get("cache_creation_input_tokens", 0)
                for b in m.get("content") or []:
                    if not isinstance(b, dict):
                        continue
                    if b.get("type") == "text" and b.get("text", "").strip():
                        result = b["text"].strip()
                    if b.get("type") != "tool_use":
                        continue
                    name, i = b.get("name"), b.get("input") or {}
                    if name == "SubagentHandback" and i.get("message"):
                        result = str(i["message"]).strip()
                        continue
                    ops += 1
                    pending[b["id"]] = {"tool": name, "arg": short_arg(name, i), "since": d.get("timestamp")}
                    if name in ("Agent", "Task"):
                        children.append(b["id"])
                    if name == "TodoWrite" and isinstance(i.get("todos"), list) and i["todos"]:
                        t = i["todos"]
                        cur = next((x for x in t if x.get("status") == "in_progress"), None)
                        todos = {"done": sum(x.get("status") == "completed" for x in t), "total": len(t),
                                 "current": (cur.get("activeForm") or cur.get("content")) if cur else None}
                    fp = i.get("file_path") or i.get("notebook_path")
                    if fp and name in READ | EDIT:
                        e = files.setdefault(fp, {"path": fp, "ops": "", "added": 0, "removed": 0})
                        op = "R" if name in READ else "W" if name == "Write" else "E"
                        if op not in e["ops"]:
                            e["ops"] += op
                        if name == "Write":
                            e["added"] += str(i.get("content", "")).count("\n") + 1
                        elif name == "Edit":
                            e["added"] += str(i.get("new_string", "")).count("\n") + 1
                            e["removed"] += str(i.get("old_string", "")).count("\n") + 1
            elif d.get("type") == "user":
                for b in m.get("content") or [] if isinstance(m.get("content"), list) else []:
                    if isinstance(b, dict) and b.get("type") == "tool_result":
                        pending.pop(b.get("tool_use_id"), None)
    if pending:
        current = list(pending.values())[-1]
    return {"model": model, "usage": usage, "ctx": ctx, "first": first_ts, "last": last_ts, "current": current,
            "todos": todos, "result": result, "ops": ops, "files": list(files.values())[-30:], "children": children}


def cmd_list(tid):
    c = find_claude(tid)
    if not c or not c.get("file"):
        if not codex_list(tid):
            out({"agent": None})
        return
    now = time.time()
    calls, results, shell_starts, ends = scan_main(c["file"])
    session_dir = c["file"][: -len(".jsonl")]

    agents, parent_of = [], {}
    for meta in sorted(glob.glob(os.path.join(session_dir, "subagents", "agent-*.meta.json")), key=os.path.getctime):
        try:
            m = json.load(open(meta))
        except Exception:
            continue
        tr = meta[: -len(".meta.json")] + ".jsonl"
        if not os.path.exists(tr):
            continue
        aid = os.path.basename(tr)[6:-6]
        a = scan_agent(tr)
        for ch in a.pop("children"):
            parent_of[ch] = aid
        use = m.get("toolUseId")
        end = ends.get(aid) or ends.get(use)
        res = results.get(use)
        if end:
            status = end[0]
        elif m.get("finished"):
            status = "failed" if res and res["error"] else "done"
        else:
            # Synchronous ones end with their tool result; nothing for 15 min means gone.
            status = "running" if not (res and m.get("requestShape") != "background") else ("failed" if res["error"] else "done")
            if status == "running" and now - os.path.getmtime(tr) > 15 * 60:
                status = "lost"
        quiet = status == "running" and now - os.path.getmtime(tr) > QUIET and not a["current"]
        window = SMALL_WINDOW.get(model_key(a["model"] or m.get("model") or ""), 1_000_000)
        agents.append({
            "id": aid, "use": use, "title": m.get("description") or (calls.get(use) or {}).get("input", {}).get("description") or "subagent",
            "type": m.get("agentType"), "model": a["model"] or m.get("model"), "status": status, "quiet": quiet,
            "background": m.get("requestShape") == "background", "depth": m.get("spawnDepth", 1),
            "started": a["first"], "ended": None if status == "running" else a["last"],
            "current": a["current"] if status == "running" else None, "todos": a["todos"],
            "ctx": a["ctx"], "window": window, "usage": a["usage"], "cost": cost_of(a["model"] or "", a["usage"]),
            "ops": a["ops"], "files": a["files"], "result": (a["result"] or (end[1] if end else None) or "")[:4000],
            "prompt": str((calls.get(use) or {}).get("input", {}).get("prompt", ""))[:1500],
        })
    for a in agents:
        a["parent"] = parent_of.get(a["use"])

    shells = []
    for sid, s in shell_starts.items():
        i = (calls.get(s["use"]) or {}).get("input", {})
        f = s["file"]
        body = tail(f, 6000) if f else ""
        m = re.search(r"\[exited with code (-?\d+)\]\s*$", body)
        end = ends.get(sid)
        status = "running"
        if m:
            status = "done" if m.group(1) == "0" else "failed"
        elif end:
            status = end[0]
        elif not f or not os.path.exists(f):
            status = "lost"
        ended = None
        if status != "running" and f and os.path.exists(f):
            ended = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(os.path.getmtime(f)))
        lines = [l for l in re.sub(r"\n?\[exited with code -?\d+\]\s*$", "", body).splitlines() if l.strip()][-8:]
        shells.append({
            "id": sid, "title": i.get("description") or (i.get("command") or "shell command")[:80],
            "command": (i.get("command") or "")[:1500], "status": status, "exit": int(m.group(1)) if m else None,
            "started": s["ts"], "ended": ended, "file": f, "output": "\n".join(l[:200] for l in lines),
        })
    # A shell killed from outside (TaskStop, a crash) never writes its exit line:
    # running means some process still holds its output file open.
    files = [x["file"] for x in shells if x["status"] == "running" and x["file"]]
    if files:
        try:
            held = subprocess.run(["lsof", "-Fn", "--"] + files, capture_output=True, text=True, timeout=10).stdout
            held = {l[1:] for l in held.splitlines() if l.startswith("n")}
            for x in shells:
                if x["status"] == "running" and x["file"] and x["file"] not in held and os.path.realpath(x["file"]) not in held:
                    x["status"] = "lost"
        except Exception:
            pass
    out({"agent": "claude", "configDir": c["configDir"], "sessionId": c["sessionId"], "cwd": c["cwd"],
         "now": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(now)), "subagents": agents, "shells": shells,
         "detached": claude_detached(c, tid) if DETACHED else []})


def cmd_stop(tid, sid):
    c = find_claude(tid)
    if not c or not c.get("file"):
        return out({"error": "no Claude session in this terminal"})
    _, _, shells, _ = scan_main(c["file"])
    f = (shells.get(sid) or {}).get("file")
    if not f:
        return out({"error": "unknown background command"})
    pids = subprocess.run(["lsof", "-t", f], capture_output=True, text=True).stdout.split()
    # Never the Claude process itself (it may hold the file open to read it).
    claude = set(subprocess.run(["pgrep", "-x", "claude"], capture_output=True, text=True).stdout.split())
    pids = [p for p in pids if p not in claude]
    for p in pids:
        try:
            os.kill(int(p), 15)
        except Exception:
            pass
    out({"stopped": pids})


# ---------------------------------------------------------------- Codex

ISO = lambda t: time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(t))


def proc_table():
    rows = subprocess.run(["ps", "-A", "-o", "pid=,ppid=,etime=,command="], capture_output=True, text=True).stdout.splitlines()
    procs = {}
    for r in rows:
        parts = r.split(None, 3)
        if len(parts) == 4:
            procs[parts[0]] = {"pid": parts[0], "ppid": parts[1], "etime": parts[2], "cmd": parts[3]}
    return procs


def etime_secs(e):
    secs = 0
    for mult, v in zip([1, 60, 3600, 86400], reversed(e.replace("-", ":").split(":"))):
        secs += mult * int(v or 0)
    return secs


def descendants(procs, root):
    kids, todo = [], [root]
    while todo:
        p = todo.pop()
        for q in procs.values():
            if q["ppid"] == p:
                kids.append(q)
                todo.append(q["pid"])
    return kids


UUID7 = re.compile(r"\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b")
# Every Codex account's home: ~/.codex, and ~/.codex-2 etc. (a second account runs with CODEX_HOME).
CODEX_HOMES = [os.path.join(HOME, ".codex")] + sorted(glob.glob(os.path.join(HOME, ".codex-*")))
ROLLOUT_GLOBS = [os.path.join(h, "sessions", "*", "*", "*", "rollout-*.jsonl") for h in CODEX_HOMES]


def rollouts(name="rollout-*"):
    return [f for g in ROLLOUT_GLOBS for f in glob.glob(g.replace("rollout-*", name))]


def codex_home_of(f):
    """The CODEX_HOME a rollout belongs to (the part before /sessions/)."""
    return f.split("/sessions/")[0] if f and "/sessions/" in f else None


def default_codex_home(h):
    return not h or os.path.realpath(h) == os.path.realpath(CODEX_HOMES[0])


def codex_tuis():
    """Interactive Codex processes in Herdr terminals: {pid: (tid, argv)}.
    Skips app-server daemons and helpers (a daemon started from a pane keeps its
    HC_TERMINAL_ID after the pane is gone)."""
    res = {}
    for pid in subprocess.run(["pgrep", "-x", "codex"], capture_output=True, text=True).stdout.split():
        try:
            line = subprocess.run(["ps", "eww", "-o", "ppid=,command=", "-p", pid], capture_output=True, text=True, timeout=5).stdout
        except Exception:
            continue
        m = re.search(r"\sHC_TERMINAL_ID=(\S+)", line)
        parts = line.split()
        if not m or len(parts) < 2 or parts[0] == "1":
            continue
        argv = line[: m.start()].split()[1:]
        if any(w in ("app-server", "sandbox", "exec", "exec-server", "mcp-server") for w in argv[1:3]):
            continue
        _ENV[pid] = line
        res[pid] = (m.group(1), argv)
    return res


_HELD = {}


def held_rollouts(pid):
    # lsof is slow (~1 s): once per pid per run.
    if pid not in _HELD:
        _HELD[pid] = set(re.findall(r"n(/\S*?/\.codex(?:-[^/\s]+)?/sessions/\S+?\.jsonl)", subprocess.run(
            ["lsof", "-p", pid, "-Fn"], capture_output=True, text=True).stdout))
    return _HELD[pid]


_META = {}


def rollout_meta(f):
    if f not in _META:
        try:
            with open(f, encoding="utf-8", errors="replace") as fh:
                _META[f] = json.loads(fh.readline()).get("payload") or {}
        except Exception:
            _META[f] = {}
    return _META[f]


def rollout_by_id(sid):
    for f in rollouts(f"rollout-*{sid}"):
        return (f, rollout_meta(f))
    return None


_TUIS = []
_ALL = []


def find_codex(tid):
    if not _TUIS:
        _TUIS.append(codex_tuis())
    tuis = _TUIS[0]
    mine = [p for p, (t, _) in tuis.items() if t == tid]
    if not mine:
        return None
    pid = mine[0]
    argv = tuis[pid][1]
    cwd = subprocess.run(["lsof", "-a", "-p", pid, "-d", "cwd", "-Fn"], capture_output=True, text=True).stdout
    cwd = next((l[1:] for l in cwd.splitlines() if l.startswith("n")), None)
    etime = subprocess.run(["ps", "-o", "etime=", "-p", pid], capture_output=True, text=True).stdout.strip()
    since = time.time() - etime_secs(etime) - 60
    metas = []
    if not _ALL:
        _ALL.append(rollouts())
    for f in _ALL[0]:
        try:
            if os.path.getmtime(f) < since:
                continue
        except OSError:
            continue
        metas.append((f, rollout_meta(f)))
    user = lambda x: x[1].get("thread_source") in (None, "user")
    # 1. The rollout this process holds open.
    held = held_rollouts(pid)
    main = next((x for x in metas if x[0] in held and user(x)), None)
    # 2. The session named on its command line (codex resume <id>, as branches open).
    if not main:
        ids = [w for w in argv if UUID7.fullmatch(w)]
        main = rollout_by_id(ids[-1]) if ids else None
    # 3. The newest-created chat in its folder that no other Codex terminal owns.
    #    By creation time, not last write: with a parent and its branch in one
    #    folder, "last written" flips between them and so did the ⑂ mark.
    if not main:
        taken = set()
        for p, (t, av) in tuis.items():
            if t == tid:
                continue
            taken |= held_rollouts(p)
            taken |= {r[0] for r in (rollout_by_id(w) for w in av if UUID7.fullmatch(w)) if r}
        cands = [x for x in metas if user(x) and x[0] not in taken and (not cwd or x[1].get("cwd") == cwd)]
        main = max(cands, key=lambda x: (x[1].get("timestamp") or "", x[0]), default=None)
    return {"pid": pid, "cwd": cwd, "main": main, "metas": metas}


def jsonl_slice(path, head=262144, tail_=1572864):
    """Entries from the start and the end of a big rollout, without reading all of it."""
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        if size <= head + tail_:
            chunks = [f.read()]
        else:
            first = f.read(head)
            f.seek(size - tail_)
            chunks = [first, f.read()]
    out_ = []
    for i, raw in enumerate(chunks):
        lines = raw.decode("utf-8", "replace").splitlines()
        if i == 1 and lines:
            lines = lines[1:]  # cut mid-line
        if i == 0 and len(chunks) == 2 and lines:
            lines = lines[:-1]
        for l in lines:
            try:
                out_.append(json.loads(l))
            except Exception:
                pass
    return out_, len(chunks) == 2


CMD_RE = re.compile(r'cmd\s*:\s*"((?:[^"\\]|\\.)*)"')


def codex_call_text(p):
    if p.get("type") == "custom_tool_call":
        m = CMD_RE.search(p.get("input") or "")
        if m:
            return "exec", json.loads(f'"{m.group(1)}"').splitlines()[0][:90]
        return p.get("name") or "tool", (p.get("input") or "").splitlines()[0][:90] if p.get("input") else ""
    try:
        a = json.loads(p.get("arguments") or "{}")
    except Exception:
        a = {}
    arg = a.get("cmd") or a.get("command") or a.get("task_name") or a.get("target") or ""
    if isinstance(arg, list):
        arg = " ".join(arg)
    return p.get("name") or "tool", str(arg).splitlines()[0][:90] if arg else ""


def codex_agent(path, meta, now):
    entries, cut = jsonl_slice(path)
    model = window = None
    usage = {"in": 0, "out": 0, "cr": 0, "cw": 0}
    ctx = 0
    status, ended, result, task, ops = "running", None, None, None, 0
    pending, files, last_ts = {}, {}, meta.get("timestamp")
    for d in entries:
        p = d.get("payload") or {}
        t, pt = d.get("type"), p.get("type")
        last_ts = d.get("timestamp") or last_ts
        if t == "event_msg" and pt == "thread_settings_applied":
            model = (p.get("thread_settings") or {}).get("model") or model
        elif t == "turn_context":
            model = p.get("model") or model
        elif t == "event_msg" and pt == "token_count" and p.get("info"):
            i = p["info"]
            tot, last = i.get("total_token_usage") or {}, i.get("last_token_usage") or {}
            usage = {"in": tot.get("input_tokens", 0) - tot.get("cached_input_tokens", 0), "cr": tot.get("cached_input_tokens", 0),
                     "out": tot.get("output_tokens", 0), "cw": tot.get("cache_write_input_tokens", 0)}
            ctx = last.get("input_tokens", 0)
            window = i.get("model_context_window") or window
        elif t == "event_msg" and pt == "task_started":
            status, ended = "running", None
        elif t == "event_msg" and pt == "task_complete":
            status, ended = "done", d.get("timestamp")
            result = p.get("last_agent_message") or result
            pending.clear()
        elif t == "event_msg" and pt == "turn_aborted":
            status, ended = "stopped", d.get("timestamp")
            pending.clear()
        elif t == "response_item" and pt == "agent_message" and task is None:
            txt = text_of([{"text": c.get("text", "")} for c in p.get("content") or [] if isinstance(c, dict)])
            if "Task name:" in txt or "NEW_TASK" in txt:
                task = txt
        elif t == "response_item" and pt in ("function_call", "custom_tool_call"):
            ops += 1
            tool, arg = codex_call_text(p)
            pending[p.get("call_id")] = {"tool": tool, "arg": arg, "since": d.get("timestamp")}
            for op, fp in re.findall(r"\*\*\* (Add|Update|Delete) File: (\S+)", p.get("input") or p.get("arguments") or ""):
                e = files.setdefault(fp, {"path": fp, "ops": "", "added": 0, "removed": 0})
                o = {"Add": "W", "Update": "E", "Delete": "D"}[op]
                if o not in e["ops"]:
                    e["ops"] += o
        elif t == "response_item" and pt in ("function_call_output", "custom_tool_call_output"):
            pending.pop(p.get("call_id"), None)
    current = list(pending.values())[-1] if pending and status == "running" else None
    try:
        moved = os.path.getmtime(path)
    except OSError:
        moved = now
    if status == "running" and now - moved > 15 * 60:
        status = "lost"
    src = ((meta.get("source") or {}).get("subagent") or {}).get("thread_spawn") or {}
    name = (meta.get("agent_path") or src.get("agent_path") or "").rstrip("/").split("/")[-1] or "subagent"
    nick = meta.get("agent_nickname") or src.get("agent_nickname")
    return {
        "id": meta.get("id"), "use": None, "parent": meta.get("parent_thread_id"),
        "title": name.replace("_", " "), "type": nick or "subagent", "model": model,
        "status": status, "quiet": status == "running" and now - moved > QUIET and not current,
        "background": True, "depth": src.get("depth", 1),
        "started": meta.get("timestamp"), "ended": ended if status != "running" else None,
        "current": current, "todos": None, "ctx": ctx, "window": window or 272_000, "usage": usage, "cost": None,
        "ops": ops if not cut else None, "files": list(files.values())[-30:], "result": (result or "")[:4000],
        "prompt": (task or "")[:1500],
    }


SHELL_RE = re.compile(r"^(?:/bin/|/usr/bin/|/opt/homebrew/bin/)?(?:zsh|bash|sh) -l?c (.*)$", re.S)


def codex_shells(c, procs, main_entries):
    shells = []
    for q in descendants(procs, c["pid"]):
        m = SHELL_RE.match(q["cmd"])
        if not m or procs.get(q["ppid"], {}).get("cmd", "").startswith(("/bin/zsh -", "zsh -", "bash -", "/bin/bash -")):
            continue
        secs = etime_secs(q["etime"])
        shells.append({"id": f"p{q['pid']}", "pid": q["pid"], "title": m.group(1).splitlines()[0][:80], "command": m.group(1)[:1500],
                       "status": "running", "exit": None, "started": ISO(time.time() - secs), "ended": None, "file": None, "output": ""})
    # Recent long commands that ended (5 s or more), from the session log.
    done = []
    for d in main_entries:
        p = d.get("payload") or {}
        it = p.get("item") or {}
        if p.get("type") == "item_completed" and it.get("type") == "CommandExecution":
            dur = it.get("duration") or {}
            secs = (dur.get("secs") or 0) + (dur.get("nanos") or 0) / 1e9
            if secs < 5:
                continue
            cmd = it.get("command")
            cmd = cmd[-1] if isinstance(cmd, list) and cmd else str(cmd or "")
            end_ms = p.get("completed_at_ms")
            end = end_ms / 1000 if end_ms else (ts(d.get("timestamp")) or time.time())
            code = it.get("exit_code")
            try:
                code = int(code)
            except Exception:
                code = None
            outp = [l for l in str(it.get("aggregated_output") or "").splitlines() if l.strip()][-8:]
            done.append({"id": it.get("id") or f"x{len(done)}", "pid": None, "title": cmd.splitlines()[0][:80] if cmd else "command",
                         "command": cmd[:1500], "status": "done" if code == 0 else "failed", "exit": code,
                         "started": ISO(end - secs), "ended": ISO(end), "file": None, "output": "\n".join(l[:200] for l in outp)})
    return shells + done[-15:]


def codex_list(tid):
    c = find_codex(tid)
    if not c:
        return False
    now = time.time()
    main_f, main_m = c["main"] or (None, {})
    agents = []
    if main_m.get("id"):
        tree = {main_m["id"]}
        subs = [x for x in c["metas"] if x[1].get("thread_source") == "subagent"]
        changed = True
        while changed:  # children, grandchildren, …
            changed = False
            for f, m in subs:
                if m.get("parent_thread_id") in tree and m.get("id") not in tree:
                    tree.add(m["id"]); changed = True
        for f, m in sorted(subs, key=lambda x: x[1].get("timestamp") or ""):
            if m.get("id") in tree:
                a = codex_agent(f, m, now)
                if a["parent"] == main_m["id"]:
                    a["parent"] = None
                agents.append(a)
    main_entries = jsonl_slice(main_f, 0, 3_000_000)[0] if main_f else []
    shells = codex_shells(c, proc_table(), main_entries)
    out({"agent": "codex", "sessionId": main_m.get("id"), "cwd": c["cwd"], "codexHome": codex_home_of(main_f), "now": ISO(now), "subagents": agents, "shells": shells,
         "detached": codex_detached(c, tid) if DETACHED else []})
    return True


def cmd_stop_pid(tid, pid):
    c = find_codex(tid)
    if not c:
        return out({"error": "no Codex session in this terminal"})
    procs = proc_table()
    tree = descendants(procs, c["pid"])
    if pid not in {q["pid"] for q in tree}:
        return out({"error": "that process is not run by this Codex session"})
    kill = [pid] + [q["pid"] for q in descendants(procs, pid)]
    for p in reversed(kill):
        try:
            os.kill(int(p), 15)
        except Exception:
            pass
    out({"stopped": kill})


def short_cmd(cmd):
    """Paths shortened to their last part, the interpreter's path too."""
    words = cmd.split()
    if not words:
        return cmd
    words[0] = os.path.basename(words[0]).lower() if "/" in words[0] else words[0]
    return " ".join(os.path.basename(w) if w.startswith("/") and len(w) > 1 else w for w in words)


_PS = []  # one process snapshot per run


def detached(match, root):
    """Live processes an agent started that left its process tree (nohup … &,
    setsid, a script that daemonizes): their environment still names the agent.
    Only the top of each such tree is listed."""
    if not _PS:
        try:
            _PS.append(subprocess.run(["ps", "-A", "-E", "-ww", "-o", "pid=,command="], capture_output=True, text=True, timeout=10).stdout)
        except Exception:
            return []
        _PS.append(proc_table())
    envs, procs = _PS
    inside = {root} | {q["pid"] for q in descendants(procs, root)}
    # Herdr's own helpers (mods' exec, like this script) can carry a pane's environment.
    for h in (q["pid"] for q in procs.values() if q["cmd"].endswith("/Herdr") or "/Herdr.app/" in q["cmd"].split(" ")[0]):
        inside |= {h} | {q["pid"] for q in descendants(procs, h)}
    hits = set()
    for line in envs.splitlines():
        parts = line.split(None, 1)
        if len(parts) == 2 and parts[0] in procs and parts[0] not in inside and match(" " + parts[1] + " "):
            hits.add(parts[0])
    now = time.time()
    res = []
    for pid in sorted(hits, key=int):
        p = procs[pid]
        if p["ppid"] in hits:
            continue
        kids = descendants(procs, pid)
        cwd = subprocess.run(["lsof", "-a", "-b", "-w", "-p", pid, "-d", "cwd", "-Fn"], capture_output=True, text=True).stdout
        cwd = next((l[1:] for l in cwd.splitlines() if l.startswith("n")), None)
        res.append({
            "id": f"d{pid}", "pid": pid, "detached": True, "title": short_cmd(p["cmd"])[:120], "command": p["cmd"][:1500],
            "status": "running", "exit": None, "started": ISO(now - etime_secs(p["etime"])), "ended": None, "file": None,
            "output": f"pid {pid}" + (f" \u00b7 {len(kids)} child process{'es' if len(kids) != 1 else ''}" if kids else "") + (f" \u00b7 {cwd}" if cwd else ""),
        })
    return res


def cmd_stop_detached(tid, pid):
    d = None
    c = find_claude(tid)
    if c:
        d = claude_detached(c, tid)
    else:
        x = find_codex(tid)
        d = codex_detached(x, tid) if x else None
    if not d or pid not in {q["pid"] for q in d}:
        return out({"error": "that process is not one this agent left running"})
    procs = proc_table()
    kill = [pid] + [q["pid"] for q in descendants(procs, pid)]
    for p in reversed(kill):
        try:
            os.kill(int(p), 15)
        except Exception:
            pass
    out({"stopped": kill})


def claude_detached(c, tid):
    sid = c.get("sessionId")
    # Its own session, or an earlier Claude session in this same tab (before /clear).
    return detached(lambda env: f" CLAUDE_CODE_SESSION_ID={sid} " in env
                    or (f" HC_TERMINAL_ID={tid} " in env and " CLAUDE_CODE_SESSION_ID=" in env), c.get("pid") or "0")


def codex_detached(c, tid):
    # Codex gives its commands CODEX_CLI_PATH; its app-server daemons are not "its" work.
    return [x for x in detached(lambda env: f" HC_TERMINAL_ID={tid} " in env and " CODEX_CLI_PATH=" in env, c["pid"])
            if " app-server" not in x["command"]]


KIDS_KEEP = 3 * 3600  # a finished child session stays listed this long
KIDS_MAX = 5          # finished ones shown at most, newest first


def child_sessions(subs):
    """The agent's own subagents (Claude Code's Agent tool, Codex's spawned threads)
    as child rows for the Agents list: all running ones, the last few finished."""
    now = time.time()
    top = [a for a in subs if not a.get("parent")]
    run = [a for a in top if a.get("status") == "running"]
    done = []
    for a in top:
        if a.get("status") == "running":
            continue
        end = ts(a.get("ended") or a.get("started"))
        if end and now - end <= KIDS_KEEP:
            done.append((end, a))
    done = [a for _, a in sorted(done, key=lambda x: x[0], reverse=True)[:KIDS_MAX]]
    done.reverse()
    return [{"id": a["id"], "title": a.get("title") or "subagent", "type": a.get("type"),
             "status": a.get("status"), "quiet": bool(a.get("quiet"))} for a in done + run]


def cmd_summary(tids):
    """Running subagents and background commands per terminal, for the Agents list."""
    import io, contextlib
    # agents/shells drive the Agents ring; loose (detached processes) only the Tasks dot.
    res = {}
    for tid in tids:
        buf = io.StringIO()
        try:
            with contextlib.redirect_stdout(buf):
                cmd_list(tid)
            d = json.loads(buf.getvalue() or "{}")
        except Exception:
            continue
        agents = [a["title"] for a in d.get("subagents") or [] if a.get("status") == "running"]
        shells = [x["title"] for x in d.get("shells") or [] if x.get("status") == "running"]
        loose = [x["title"] for x in d.get("detached") or []]
        kids = child_sessions(d.get("subagents") or [])
        if agents or shells or loose or kids:
            res[tid] = {"agents": agents, "shells": shells, "loose": loose, "kids": kids}
    out(res)


def main():
    a = sys.argv[1:]
    if a and a[0] == "summary":
        return cmd_summary(a[1:])
    if len(a) >= 2 and a[0] == "list":
        return cmd_list(a[1])
    if len(a) >= 3 and a[0] == "stop-detached":
        return cmd_stop_detached(a[1], a[2])
    if len(a) >= 3 and a[0] == "stop-pid":
        return cmd_stop_pid(a[1], a[2])
    if len(a) >= 3 and a[0] == "stop":
        return cmd_stop(a[1], a[2])
    out({"error": "usage: work.py list <t> | stop <t> <shell-id>"})


if __name__ == "__main__":
    main()
