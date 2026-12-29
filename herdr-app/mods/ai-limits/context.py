#!/usr/bin/env python3
"""Context fill of the agent running in one Herdr terminal.

Usage: context.py <terminal-id>   (e.g. t6)
Prints one JSON object: {"agent", "used", "window", "model", "effort"} or {"agent": null}.
"account" (Codex only): "CT" for ~/.codex (work, the default), "My" for ~/.codex-2 (Gmail),
from the process's CODEX_HOME.
"effort": the reasoning effort of the chat's last request (Claude: its api-request
record's output_config.effort; Codex: the last turn_context's effort), "" if unknown.

Finds the agent process whose environment has HC_TERMINAL_ID=<id>, then reads
the newest token usage from that session's log:
  Claude Code: <config>/sessions/<pid>.json -> projects/*/<sessionId>.jsonl
  Codex:       the main-thread rollout-*.jsonl the codex process holds open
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
            found, effort, req_model = None, None, ""
            for line in reversed(tail_lines(logs[0])):
                if found and effort is not None:
                    break
                if effort is None and '"api-request"' in line and '"repl_main_thread"' in line:
                    try:
                        prm = json.loads(line).get("params") or {}
                        effort = (prm.get("output_config") or {}).get("effort") or ""
                        req_model = prm.get("model") or ""
                    except Exception:
                        pass
                    continue
                if found or '"usage"' not in line:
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
                found = {"agent": "claude", "used": used, "window": window, "model": model}
            out = found or {"agent": "claude", "used": None, "model": req_model}
            out["effort"] = effort or ""
            if req_model:
                out["model"] = req_model  # the last request's, newer than the last answer's after /model
            return out
    return None


def rollout_meta(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return json.loads(f.readline()).get("payload") or {}
    except Exception:
        return {}


def is_main_thread(meta):
    # Codex's own subagents (spawned threads, the guardian) write rollouts of
    # their own from the same process and cwd; their source is {"subagent": ...}.
    src = meta.get("source")
    return not (isinstance(src, dict) and "subagent" in src)


def open_rollouts(pid):
    out = subprocess.run(["lsof", "-p", str(pid), "-Fn"], capture_output=True, text=True).stdout
    return {l[1:] for l in out.splitlines() if l.startswith("n") and os.path.basename(l).startswith("rollout-") and l.endswith(".jsonl")}


def last_turn_model(path, chunk=1 << 20):
    """(model, effort) of the last turn_context, searched from the end of the file in
    chunks: a long turn can push it far past TAIL."""
    key = b'"type":"turn_context"'
    with open(path, "rb") as f:
        f.seek(0, 2)
        end = f.tell()
        while end > 0:
            start = max(0, end - chunk)
            f.seek(start)
            data = f.read(end - start + len(key))
            i = data.rfind(key)
            if i >= 0:
                f.seek(start + data.rfind(b"\n", 0, i) + 1)
                try:
                    pl = json.loads(f.readline()).get("payload") or {}
                    return pl.get("model") or "", pl.get("effort") or ""
                except Exception:
                    return "", ""
            end = start
    return "", ""


def codex_usage(path):
    usage, model, effort = None, "", ""
    for line in reversed(tail_lines(path)):
        if usage is None and '"token_count"' in line:
            try:
                info = (json.loads(line).get("payload") or {}).get("info") or {}
            except Exception:
                info = {}
            last, window = info.get("last_token_usage") or {}, info.get("model_context_window")
            if last and window:
                # The count Codex's /status shows as "used": the last request's total.
                usage = (last.get("total_tokens") or last.get("input_tokens"), window)
        elif not model and '"turn_context"' in line:
            try:
                d = json.loads(line)
            except Exception:
                d = {}
            if d.get("type") == "turn_context":
                model = (d.get("payload") or {}).get("model") or ""
                effort = (d.get("payload") or {}).get("effort") or ""
        if usage and model:
            break
    if not model:
        model, effort = last_turn_model(path)
    if not usage:
        return {"agent": "codex", "used": None, "model": model, "effort": effort}
    return {"agent": "codex", "used": usage[0], "window": usage[1], "model": model, "effort": effort}


def codex(tid):
    """The chat of the Codex process in terminal `tid`: the main-thread rollout it
    holds open (newest, if /new left an older one open too). A chat with no
    message yet has no rollout: "no messages yet", never a neighbour's chat."""
    pids = [pid for pid in subprocess.run(["pgrep", "-x", "codex"], capture_output=True, text=True).stdout.split()
            if has_terminal(pid, tid)]
    if not pids:
        return None
    held = [f for pid in pids for f in open_rollouts(pid) if is_main_thread(rollout_meta(f))]
    out = codex_usage(max(held, key=os.path.getmtime)) if held else {"agent": "codex", "used": None}
    out["account"] = codex_account(pids[0])
    return out


def codex_account(pid):
    env = " " + env_of(pid) + " "
    i = env.find(" CODEX_HOME=")
    home = (env[i + 12:].split() or [""])[0] if i >= 0 else ""
    return "My" if home.rstrip("/").endswith("/.codex-2") else "CT"


def main():
    tid = sys.argv[1] if len(sys.argv) > 1 else ""
    if not tid:
        print(json.dumps({"agent": None}))
        return
    print(json.dumps(claude(tid) or codex(tid) or {"agent": None}))


main()
