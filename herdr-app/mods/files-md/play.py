"""play.py <file>: plays a video over the screen for the Files panel.

Builds player.swift into HerdrVideo.app (once, and again when the source
changes; in ~/.config/herdr-app/data/files-md/) and opens it with `open`.
LaunchServices starts it in the person's GUI session: a window started
straight from Herdr's exec never shows (exec runs in the background).
One at a time: a new video closes the last.
"""
import json, os, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "player.swift")
APP_HOME = os.environ.get("HERDR_APP_HOME") or os.path.expanduser("~/.config/herdr-app")
APP = os.path.join(APP_HOME, "data", "files-md", "HerdrVideo.app")
BIN = os.path.join(APP, "Contents", "MacOS", "HerdrVideo")
PLIST = """<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>app.herdr.files-md.video</string>
  <key>CFBundleName</key><string>HerdrVideo</string>
  <key>CFBundleExecutable</key><string>HerdrVideo</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
"""


def build():
    if os.path.exists(BIN) and os.path.getmtime(BIN) >= os.path.getmtime(SRC):
        return
    os.makedirs(os.path.dirname(BIN), exist_ok=True)
    with open(os.path.join(APP, "Contents", "Info.plist"), "w") as f:
        f.write(PLIST)
    r = subprocess.run(["xcrun", "swiftc", "-O", SRC, "-o", BIN], capture_output=True, text=True, timeout=300)
    if r.returncode != 0:
        sys.stderr.write(r.stderr[-1500:])
        sys.exit(1)


def main():
    f = os.path.abspath(sys.argv[1])
    build()
    subprocess.run(["pkill", "-f", BIN], capture_output=True)
    r = subprocess.run(["open", "-n", APP, "--args", f], capture_output=True, text=True, timeout=15)
    if r.returncode != 0:
        sys.stderr.write(r.stderr)
        sys.exit(1)
    print(json.dumps({"ok": True}))


main()
