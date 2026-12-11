"""Keep-awake toggle for the ai-limits strip: caffeinate -di in its own session.

  caff.py status|on|off   -> prints "on" or "off"
The pid lives in ~/.cache/herdr-caffeinate.pid; only that process is ever stopped.
"""
import os, signal, subprocess, sys

PIDFILE = os.path.expanduser("~/.cache/herdr-caffeinate.pid")


def running():
    try:
        pid = int(open(PIDFILE).read().strip())
    except (OSError, ValueError):
        return None
    try:
        comm = subprocess.run(["ps", "-p", str(pid), "-o", "comm="], capture_output=True, text=True).stdout.strip()
    except OSError:
        return None
    return pid if comm.endswith("caffeinate") else None


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "status"
    pid = running()
    if cmd == "on" and not pid:
        os.makedirs(os.path.dirname(PIDFILE), exist_ok=True)
        p = subprocess.Popen(["/usr/bin/caffeinate", "-di"], start_new_session=True,
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        open(PIDFILE, "w").write(str(p.pid))
        pid = p.pid
    elif cmd == "off" and pid:
        os.kill(pid, signal.SIGTERM)
        try:
            os.remove(PIDFILE)
        except OSError:
            pass
        pid = None
    print("on" if pid else "off")


main()
