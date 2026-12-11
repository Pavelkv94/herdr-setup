#!/usr/bin/env python3
"""Context fill of the agent running in one Herdr terminal.

Usage: context.py <terminal-id>   (e.g. t6)
Prints one JSON object: {"agent", "used", "window", "model"} or {"agent": null}.

Finds the agent process whose environment has HC_TERMINAL_ID=<id>, then reads
the newest token usage from that session's log:
  Claude Code: <config>/sessions/<pid>.json -> projects/*/<sessionId>.jsonl
  Codex:       ~/.codex/sessions/**/rollout-*.jsonl with the same cwd, newest
"""
import glob, json, os, subprocess, sys, time

HOME = os.path.expanduser("~")
CLAUDE_DIRS = [os.path.join(HOME, ".claude"), os.path.join(HOME, ".claude-account2")]
# Context window per Claude model (substring match, first wins). "[1m]" in a
# model id, or more tokens than the window, means the 1M window.
CLAUDE_WINDOWS = [("opus-5", 1_000_000), ("sonnet-5", 1_000_000), ("fable", 1_000_000), ("", 200_000)]
TAIL = 400_000  # bytes read from the end of a log


def env_of(pid):
    try:
        out = subprocess.run(["ps", "eww", "-o", "command=", "-p", str(pid)], capture_output=True, text=True, timeout=5).stdout
    except Exception:
        return ""
    return out


def has_terminal(pid, tid):
    return f" HC_TERMINAL_ID={tid} " in env_of(pid) + " "


def tail_lines(path):
    with open(path, "rb") as f:
        f.seek(0, 2)
        size = f.tell()
        f.seek(max(0, size - TAIL))
        data = f.read().decode("utf-8", "replace")
    lines = data.splitlines()
    return lines[1:] if size > TAIL else lines


def claude(tid):
    for cfg in CLAUDE_DIRS:
        for reg in glob.glob(os.path.join(cfg, "sessions", "*.json")):
            try:
                r = json.load(open(reg))
            except Exception:
                continue
            pid = r.get("pid")
            if not pid or not has_terminal(pid, tid):
                continue
            logs = glob.glob(os.path.join(cfg, "projects", "*", f"{r.get('sessionId')}.jsonl"))
            if not logs:
                return {"agent": "claude", "used": None}
            for line in reversed(tail_lines(logs[0])):
                if '"usage"' not in line:
                    continue
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                m = d.get("message") or {}
                u = m.get("usage") if isinstance(m, dict) else None
                if d.get("type") != "assistant" or d.get("isSidechain") or not u:
                    continue
                used = (u.get("input_tokens") or 0) + (u.get("cache_creation_input_tokens") or 0) + (u.get("cache_read_input_tokens") or 0)
                model = m.get("model") or ""
                window = 1_000_000 if "[1m]" in model else next(w for k, w in CLAUDE_WINDOWS if k in model)
                if used > window:
                    window = 1_000_000
                return {"agent": "claude", "used": used, "window": window, "model": model}
            return {"agent": "claude", "used": None}
    return None


def codex(tid):
    pids = subprocess.run(["pgrep", "-x", "codex"], capture_output=True, text=True).stdout.split()
    for pid in pids:
        env = env_of(pid)
        if f" HC_TERMINAL_ID={tid} " not in env + " ":
            continue
        cwd = subprocess.run(["lsof", "-a", "-p", pid, "-d", "cwd", "-Fn"], capture_output=True, text=True).stdout
        cwd = next((l[1:] for l in cwd.splitlines() if l.startswith("n")), None)
        started = subprocess.run(["ps", "-o", "etime=", "-p", pid], capture_output=True, text=True).stdout.strip()
        # etime: [[dd-]hh:]mm:ss
        secs, parts = 0, started.replace("-", ":").split(":")
        for mult, v in zip([1, 60, 3600, 86400], reversed(parts)):
            secs += mult * int(v or 0)
        since = time.time() - secs - 60
        files = [f for f in glob.glob(os.path.join(HOME, ".codex", "sessions", "*", "*", "*", "rollout-*.jsonl")) if os.path.getmtime(f) >= since]
        for f in sorted(files, key=os.path.getmtime, reverse=True):
            try:
                first = json.loads(open(f).readline())
            except Exception:
                continue
            if cwd and (first.get("payload") or {}).get("cwd") != cwd:
                continue
            for line in reversed(tail_lines(f)):
                if '"token_count"' not in line:
                    continue
                try:
                    info = (json.loads(line).get("payload") or {}).get("info") or {}
                except Exception:
                    continue
                last, window = info.get("last_token_usage") or {}, info.get("model_context_window")
                if last and window:
                    return {"agent": "codex", "used": last.get("total_tokens") or last.get("input_tokens"), "window": window, "model": ""}
            return {"agent": "codex", "used": None}
        return {"agent": "codex", "used": None}
    return None


def main():
    tid = sys.argv[1] if len(sys.argv) > 1 else ""
    if not tid:
        print(json.dumps({"agent": None}))
        return
    print(json.dumps(claude(tid) or codex(tid) or {"agent": None}))


main()
