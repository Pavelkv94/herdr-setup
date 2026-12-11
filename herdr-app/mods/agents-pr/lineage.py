#!/usr/bin/env python3
"""Which agent chat was branched from which.

  lineage.py  →  {"<terminal>": {"session": id, "forkedFrom": id|null, "agent": "claude"|"codex"}}

Claude Code marks a fork's entries with forkedFrom {sessionId, messageUuid}
(its own --fork-session, and the Messages panel's ⑂ Branch); Codex puts
forked_from_id in the rollout's session_meta.
"""
import glob, json, os, re, subprocess, sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "tasks"))
import work  # noqa: E402  (session lookup shared with the Tasks panel)


def claude_fork(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for i, line in enumerate(f):
                if i > 400:
                    break
                if '"forkedFrom"' in line:
                    d = json.loads(line).get("forkedFrom") or {}
                    return d.get("sessionId")
    except Exception:
        pass
    return None


def first_uuid(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for i, line in enumerate(f):
                if i > 50:
                    break
                if '"uuid"' in line:
                    u = json.loads(line).get("uuid")
                    if u:
                        return u
    except Exception:
        pass
    return None


CACHE = os.path.join(os.path.expanduser("~"), ".cache", "herdr-lineage.json")


UUID_RE = re.compile(r'"uuid":"([0-9a-f-]{36})"')


def uuids(path, limit=400):
    out = []
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            m = UUID_RE.search(line)
            if m:
                out.append(m.group(1))
                if len(out) >= limit:
                    break
    return out


def copied_from(path, sid):
    """Older branches carry no mark. A branch is a copy of the chat it came
    from, so the parent is the older session in the same project holding the
    most of the branch's entries (the original, not a sibling branch).
    Cached: it never changes."""
    try:
        cache = json.load(open(CACHE))
    except Exception:
        cache = {}
    if sid in cache:
        return cache[sid]
    mine = uuids(path)
    born = os.stat(path).st_birthtime
    best, best_n = None, 0
    if mine:
        for other in glob.glob(os.path.join(os.path.dirname(path), "*.jsonl")):
            if other == path or os.stat(other).st_birthtime >= born:
                continue
            with open(other, encoding="utf-8", errors="replace") as f:
                body = f.read()
            if mine[0] not in body:
                continue
            n = sum(1 for u in mine if u in body)
            if n > best_n or (n == best_n and best and os.stat(other).st_birthtime < os.stat(best).st_birthtime):
                best, best_n = other, n
    cache[sid] = os.path.basename(best)[:-6] if best else None
    try:
        os.makedirs(os.path.dirname(CACHE), exist_ok=True)
        json.dump(cache, open(CACHE, "w"))
    except Exception:
        pass
    return cache[sid]


def codex_parent(sid):
    for f in glob.glob(os.path.join(os.path.expanduser("~"), ".codex", "sessions", "*", "*", "*", f"rollout-*{sid}*.jsonl")):
        try:
            return (json.loads(open(f).readline()).get("payload") or {}).get("forked_from_id")
        except Exception:
            return None
    return None


def claude_parent(sid):
    for cfg in work.CLAUDE_DIRS:
        for f in glob.glob(os.path.join(cfg, "projects", "*", f"{sid}.jsonl")):
            return claude_fork(f) or copied_from(f, sid)
    return None


def ancestors(rec):
    """forkedFrom, its own forkedFrom, … (so a branch of a closed branch still finds a live chat)."""
    chain, cur = [], rec.get("forkedFrom")
    step = codex_parent if rec["agent"] == "codex" else claude_parent
    while cur and cur not in chain and len(chain) < 6:
        chain.append(cur)
        cur = step(cur)
    return chain


def main():
    res = {}
    for cfg in work.CLAUDE_DIRS:
        for reg in glob.glob(os.path.join(cfg, "sessions", "*.json")):
            try:
                r = json.load(open(reg))
            except Exception:
                continue
            pid, sid = r.get("pid"), r.get("sessionId")
            if not pid or not sid:
                continue
            env = subprocess.run(["ps", "eww", "-o", "command=", "-p", str(pid)], capture_output=True, text=True).stdout
            m = [w for w in env.split() if w.startswith("HC_TERMINAL_ID=")]
            if not m:
                continue
            logs = glob.glob(os.path.join(cfg, "projects", "*", f"{sid}.jsonl"))
            res[m[0].split("=", 1)[1]] = {"agent": "claude", "session": sid, "forkedFrom": (claude_fork(logs[0]) or copied_from(logs[0], sid)) if logs else None}
    for tid in sorted({t for t, _ in work.codex_tuis().values()}):
        c = work.find_codex(tid)
        meta = (c or {}).get("main") or (None, {})
        if meta[1].get("id"):
            res[tid] = {"agent": "codex", "session": meta[1]["id"], "forkedFrom": meta[1].get("forked_from_id")}
    for rec in res.values():
        rec["ancestors"] = ancestors(rec)
    print(json.dumps(res))


main()
