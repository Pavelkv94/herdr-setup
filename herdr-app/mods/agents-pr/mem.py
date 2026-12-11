#!/usr/bin/env python3
"""Memory of each agent in Herdr: the agent's process and everything it started
(MCP servers, shells, subagents), as resident memory (RSS, like `ps`).

  mem.py <terminal>...   -> {"agents": {"<terminal>": mb}, "herdr": mb}

The terminal's shell is left out: it stays when the agent sleeps.
"herdr" is the app window and herdr-core together.
"""
import json, os, subprocess, sys

ENV = {k: v for k, v in os.environ.items() if not k.startswith("HC_")}


def table():
    rows = subprocess.run(["ps", "-A", "-o", "pid=,ppid=,rss=,comm="], capture_output=True, text=True, timeout=10).stdout
    kids, rss, comm = {}, {}, {}
    for r in rows.splitlines():
        parts = r.split(None, 3)
        if len(parts) == 4:
            kids.setdefault(parts[1], []).append(parts[0])
            rss[parts[0]] = int(parts[2])
            comm[parts[0]] = parts[3]
    return kids, rss, comm


def tree_kb(pid, kids, rss):
    total, todo, seen = 0, [str(pid)], set()
    while todo:
        p = todo.pop()
        if p in seen:
            continue
        seen.add(p)
        total += rss.get(p, 0)
        todo += kids.get(p, [])
    return total


def main(addrs):
    kids, rss, comm = table()
    out = {}
    for a in addrs:
        try:
            t = json.loads(subprocess.run(["hc", "get", a, "--json"], capture_output=True, text=True, timeout=5, env=ENV).stdout)
        except Exception:
            continue
        fg = (t.get("foreground") or {}).get("pid")
        root = t.get("pid")
        # The agent itself, or (started as the terminal's first program) the whole terminal.
        pid = fg if fg and fg != root else root
        if pid:
            out[a] = round(tree_kb(pid, kids, rss) / 1024)
    herdr = sum(v for p, v in rss.items() if "Herdr" in comm.get(p, "") or comm.get(p, "").endswith("herdr-core"))
    print(json.dumps({"agents": out, "herdr": round(herdr / 1024)}))


if __name__ == "__main__":
    main(sys.argv[1:])
