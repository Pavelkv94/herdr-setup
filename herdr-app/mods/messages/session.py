#!/usr/bin/env python3
"""Your messages in the agent session running in one Herdr terminal.

  session.py list <terminal-id>
      {"agent": "claude"|"codex"|null, "configDir", "sessionId", "cwd",
       "messages": [{"uuid", "text", "ts"}]}   (oldest first, current branch only)
  session.py branch <terminal-id> <message-uuid>
      Copies the conversation up to the end of that message's turn into a new
      Claude session (the original is never modified) and prints
      {"sessionId", "configDir", "cwd"}.

The agent process is found by HC_TERMINAL_ID in its environment.
"""
import glob, json, os, re, subprocess, sys, uuid

HOME = os.path.expanduser("~")
# ~/.claude-skynet: CTI Skynet's profile (`skynet claude`).
CLAUDE_DIRS = [os.path.join(HOME, ".claude"), os.path.join(HOME, ".claude-account2"), os.path.join(HOME, ".claude-skynet")]
SKIP_PREFIXES = ("<command-name>", "<command-message>", "<local-command-", "<bash-input>", "<bash-stdout>",
                 "<bash-stderr>", "[Request interrupted", "<task-notification>", "Caveat: The messages below")


def out(obj):
    print(json.dumps(obj, ensure_ascii=False))


def in_terminal(pid, tid):
    try:
        env = subprocess.run(["ps", "eww", "-o", "command=", "-p", str(pid)], capture_output=True, text=True, timeout=5).stdout
    except Exception:
        return False
    return f" HC_TERMINAL_ID={tid} " in env + " "


def find_claude(tid):
    for cfg in CLAUDE_DIRS:
        for reg in glob.glob(os.path.join(cfg, "sessions", "*.json")):
            try:
                r = json.load(open(reg))
            except Exception:
                continue
            if r.get("pid") and in_terminal(r["pid"], tid):
                logs = glob.glob(os.path.join(cfg, "projects", "*", f"{r.get('sessionId')}.jsonl"))
                return {"configDir": cfg, "sessionId": r.get("sessionId"), "cwd": r.get("cwd"), "file": logs[0] if logs else None}
    return None


def load(path):
    entries = []
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            if '"uuid"' not in line:
                continue
            try:
                d = json.loads(line)
            except Exception:
                continue
            if d.get("uuid"):
                entries.append(d)
    return entries


def chain(entries):
    """The current branch: from the newest entry back through its parents."""
    by = {d["uuid"]: d for d in entries}
    tail = next((d for d in reversed(entries) if not d.get("isSidechain")), None)
    seen, out_ = set(), []
    while tail and tail["uuid"] not in seen:
        seen.add(tail["uuid"])
        out_.append(tail)
        tail = by.get(tail.get("parentUuid") or tail.get("logicalParentUuid"))
    return list(reversed(out_)), by


def prompt_text(d):
    """The text you typed, or None for tool results, meta and command noise."""
    if d.get("type") != "user" or d.get("isMeta") or d.get("isSidechain") or d.get("isCompactSummary"):
        return None
    c = (d.get("message") or {}).get("content")
    if isinstance(c, str):
        text = c
    elif isinstance(c, list):
        if any(isinstance(b, dict) and b.get("type") == "tool_result" for b in c):
            return None
        text = "\n".join(b.get("text", "") for b in c if isinstance(b, dict) and b.get("type") == "text")
        if any(isinstance(b, dict) and b.get("type") == "image" for b in c):
            text = (text + " [image]").strip()
    else:
        return None
    text = re.sub(r"<system-reminder>.*?</system-reminder>", "", text, flags=re.S).strip()
    if not text or text.startswith(SKIP_PREFIXES):
        return None
    return text


def reply_text(d):
    """The visible text of one assistant entry (thinking and tool calls aside)."""
    if d.get("type") != "assistant" or d.get("isSidechain"):
        return None
    c = (d.get("message") or {}).get("content")
    if not isinstance(c, list):
        return None
    text = "\n".join(b.get("text", "") for b in c if isinstance(b, dict) and b.get("type") == "text").strip()
    return text or None


def claude_messages(info):
    if not info.get("file"):
        return []
    entries = chain(load(info["file"]))[0]
    msgs = []
    for d in entries:
        t = prompt_text(d)
        if t is not None:
            msgs.append({"uuid": d["uuid"], "role": "user", "text": t[:300], "ts": d.get("timestamp")})
            continue
        t = reply_text(d)
        if t is not None:
            msgs.append({"uuid": d["uuid"], "role": "assistant", "text": t[:300], "ts": d.get("timestamp")})
    return msgs


def find_codex(tid):
    # Same session lookup as the Tasks panel and the Agents list (tasks/work.py).
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tasks"))
    import work
    c = work.find_codex(tid)
    if not c:
        return None
    f, m = c["main"] or (None, {})
    return {"cwd": c["cwd"], "sessionId": m.get("id"), "file": f, "codexHome": work.codex_home_of(f)}


CODEX_SKIP = ("<environment_context>", "# AGENTS.md instructions", "<user_instructions>", "<permissions",
              "<turn_aborted>", "<user_shell_command>", "<subagent_notification>", "<skill>")


def codex_text(content, kind):
    return "\n".join(b.get("text", "") for b in content or [] if isinstance(b, dict) and b.get("type") == kind).strip()


def codex_messages(info):
    """Messages from a Codex rollout. Newer Codex logs only response_item
    messages; older ones also had user_message/agent_message events, which are
    used only when there are no response items (so nothing shows twice)."""
    if not info.get("file"):
        return []
    items, events = [], []
    with open(info["file"], encoding="utf-8", errors="replace") as f:
        for n, line in enumerate(f):
            if '"message"' not in line:
                continue
            try:
                d = json.loads(line)
            except Exception:
                continue
            p = d.get("payload") or {}
            ts = d.get("timestamp")
            if d.get("type") == "response_item" and p.get("type") == "message":
                if p.get("role") == "user":
                    t = codex_text(p.get("content"), "input_text")
                    if t and not t.startswith(CODEX_SKIP):
                        items.append({"uuid": f"L{n}", "role": "user", "text": t[:300], "ts": ts})
                elif p.get("role") == "assistant":
                    t = codex_text(p.get("content"), "output_text")
                    if t:
                        items.append({"uuid": f"L{n}", "role": "assistant", "text": t[:300], "ts": ts})
            elif d.get("type") == "event_msg" and p.get("type") in ("user_message", "agent_message"):
                t = (p.get("message") or "").strip()
                if t:
                    events.append({"uuid": None, "role": "user" if p["type"] == "user_message" else "assistant", "text": t[:300], "ts": ts})
    return items or events


def cmd_list(tid):
    c = find_claude(tid)
    if c:
        return out({"agent": "claude", "configDir": c["configDir"], "sessionId": c["sessionId"], "cwd": c["cwd"], "messages": claude_messages(c)})
    x = find_codex(tid)
    if x:
        return out({"agent": "codex", "sessionId": x["sessionId"], "cwd": x["cwd"], "codexHome": x.get("codexHome"), "messages": codex_messages(x)})
    out({"agent": None, "messages": []})


def cmd_branch(tid, target, c=None):
    c = c or find_claude(tid)
    if not c or not c.get("file"):
        return out({"error": "no Claude session in this terminal"})
    all_entries = load(c["file"])
    entries, by = chain(all_entries)
    ids = [d["uuid"] for d in entries]
    if target not in ids:
        return out({"error": "message not found in the current conversation"})
    at = ids.index(target)
    if prompt_text(entries[at]) is not None:
        # Your message: the conversation just before it, to send it again or differently.
        end = at
    elif reply_text(entries[at]) is not None:
        # A reply: the conversation up to and including that text. Tool calls
        # after it in the same reply are left out, so nothing waits on a result.
        end = at + 1
    else:
        return out({"error": "branch from a message you sent or a reply's text"})
    if end == 0 or not any(prompt_text(d) is not None for d in entries[:end]) and end == at:
        return out({"error": "nothing before the first message"})
    keep = set(ids[:end])
    new = str(uuid.uuid4())
    dest = os.path.join(os.path.dirname(c["file"]), new + ".jsonl")
    with open(dest, "w", encoding="utf-8") as w:
        for d in all_entries:
            if d["uuid"] in keep:
                d = dict(d)
                d["sessionId"] = new
                # Same lineage mark Claude Code's own forks carry (--fork-session).
                d["forkedFrom"] = {"sessionId": c.get("sessionId") or os.path.basename(c["file"])[:-6], "messageUuid": target}
                if "session_id" in d:
                    d["session_id"] = new
                w.write(json.dumps(d, ensure_ascii=False) + "\n")
    out({"sessionId": new, "configDir": c["configDir"], "cwd": c["cwd"]})


def cmd_branch_codex(info, target):
    """A new Codex rollout with the conversation up to a message (see cmd_branch)."""
    if not info or not info.get("file") or not target or not target.startswith("L"):
        return out({"error": "no Codex session in this terminal"})
    at = int(target[1:])
    lines = open(info["file"], encoding="utf-8", errors="replace").read().splitlines()
    try:
        d = json.loads(lines[at])
        role = (d.get("payload") or {}).get("role")
    except Exception:
        return out({"error": "message not found"})
    if role == "user":
        # Cut where that turn started, so the branch ends on a finished turn.
        end = at
        for i in range(at - 1, 0, -1):
            try:
                p = json.loads(lines[i]).get("payload") or {}
            except Exception:
                continue
            if p.get("type") == "task_started":
                end = i
                break
            if p.get("type") == "task_complete":
                break
    else:
        end = at + 1
    if not any(m["role"] == "user" and int(m["uuid"][1:]) < end for m in codex_messages(info) if m.get("uuid")):
        return out({"error": "nothing before the first message"})
    meta = json.loads(lines[0])
    old = (meta.get("payload") or {}).get("id")
    new = str(uuid.uuid7()) if hasattr(uuid, "uuid7") else str(uuid.uuid4())
    meta["payload"]["id"] = new
    meta["payload"]["forked_from_id"] = old
    import time
    now = time.time()
    # The branch goes to the same Codex account (CODEX_HOME) as the chat it comes from.
    src = info.get("file") or ""
    codex_home = src.split("/sessions/")[0] if "/sessions/" in src else os.path.join(HOME, ".codex")
    folder = os.path.join(codex_home, "sessions", time.strftime("%Y/%m/%d", time.localtime(now)))
    os.makedirs(folder, exist_ok=True)
    dest = os.path.join(folder, f"rollout-{time.strftime('%Y-%m-%dT%H-%M-%S', time.localtime(now))}-{new}.jsonl")
    with open(dest, "w", encoding="utf-8") as w:
        w.write(json.dumps(meta, ensure_ascii=False) + "\n")
        for line in lines[1:end]:
            w.write((line.replace(old, new) if old else line) + "\n")
    out({"sessionId": new, "agent": "codex", "cwd": info.get("cwd") or (meta["payload"].get("cwd")), "file": dest, "codexHome": codex_home})


def main():
    a = sys.argv[1:]
    if len(a) >= 2 and a[0] == "list":
        return cmd_list(a[1])
    if len(a) >= 3 and a[0] == "branch":
        if find_claude(a[1]):
            return cmd_branch(a[1], a[2])
        return cmd_branch_codex(find_codex(a[1]), a[2])
    if len(a) >= 3 and a[0] == "codex-branch-file":  # testing
        return cmd_branch_codex({"file": os.path.abspath(a[1])}, a[2])
    if len(a) >= 3 and a[0] == "branch-file":  # testing: a session file instead of a terminal
        f = os.path.abspath(a[1])
        return cmd_branch(None, a[2], {"file": f, "configDir": os.path.dirname(os.path.dirname(os.path.dirname(f))), "cwd": None})
    if len(a) >= 2 and a[0] == "codex-list-file":
        return out({"messages": codex_messages({"file": os.path.abspath(a[1])})})
    if len(a) >= 2 and a[0] == "list-file":
        return out({"messages": claude_messages({"file": os.path.abspath(a[1])})})
    out({"error": "usage: session.py list <t> | branch <t> <uuid>"})


main()
