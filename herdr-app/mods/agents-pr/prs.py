#!/usr/bin/env python3
"""PRs each agent worked with, from its session log.

  prs.py <terminal>…  →  {"<terminal>": [{"repo": "owner/name", "number": 820}, …]}

The branch of a pane's folder misses PRs in nested repos, worktrees and other
checkouts, so this reads what the agent itself touched: github.com/…/pull/N links
(gh pr create prints one) and `gh pr <verb> N -R owner/name`. Newest mention first;
only the last ~4 MB of a log is read.
"""
import os, re, sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tasks"))
import work  # noqa: E402

URL = re.compile(r"github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/(\d+)")
GH = re.compile(r"gh pr (?:view|create|merge|checks|edit|comment|ready|review|diff|close|reopen)\s+(\d+)\b[^\n\"]{0,200}?(?:-R|--repo)[ =]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)")
GH2 = re.compile(r"gh pr (?:view|merge|checks|edit|comment|ready|review|diff|close|reopen)\s+(?:-R|--repo)[ =]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)\s+(\d+)\b")
TAIL = 4 * 1024 * 1024
KEEP = 6


def log_of(tid):
    c = work.find_claude(tid)
    if c and c.get("file"):
        return c["file"]
    x = work.find_codex(tid)
    return (x or {}).get("main", [None])[0] if x and x.get("main") else None


def mentions(path):
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            f.seek(max(0, size - TAIL))
            text = f.read().decode("utf-8", "replace")
    except Exception:
        return []
    hits = []
    for m in URL.finditer(text):
        hits.append((m.start(), m.group(1), int(m.group(2))))
    for m in GH.finditer(text):
        hits.append((m.start(), m.group(2), int(m.group(1))))
    for m in GH2.finditer(text):
        hits.append((m.start(), m.group(1), int(m.group(2))))
    seen, out = set(), []
    for _, repo, n in sorted(hits, reverse=True):
        repo = re.sub(r"\.git$", "", repo)
        k = (repo.lower(), n)
        if k in seen:
            continue
        seen.add(k)
        out.append({"repo": repo, "number": n})
        if len(out) >= KEEP:
            break
    return out


def main():
    import json
    res = {}
    for tid in sys.argv[1:]:
        p = log_of(tid)
        found = mentions(p) if p else []
        if found:
            res[tid] = found
    print(json.dumps(res))


main()
