#!/usr/bin/env bash
# Sync personal Herdr customization between this repo and ~/.config/herdr-app.
#
#   ./sync.sh export   copy own files from ~/.config/herdr-app into ./herdr-app
#   ./sync.sh install  copy ./herdr-app into ~/.config/herdr-app (backs up what it replaces)
#   ./sync.sh diff     show what differs between the repo and the live config
#   ./sync.sh voice    build the dictation helper (./voice) into ~/.local/bin/herdr-voice
#
# "Own files" = what Herdr does not ship: mods and layouts missing from
# installed.json, keys.json, settings.json, own themes, AGENTS.local.md,
# programs.json. Herdr's own files and machine state (view.json, shared.json,
# data/, window.json, ...) are never touched.
set -euo pipefail

REPO="$(cd "$(dirname "$0")" && pwd)"
SRC="$REPO/herdr-app"
LIVE="${HERDR_CONFIG:-$HOME/.config/herdr-app}"
EXCLUDES=(--exclude '__pycache__' --exclude '*.pyc' --exclude '.covers' --exclude '*.d.ts' --exclude '.DS_Store')
TOP_FILES=(keys.json settings.json AGENTS.local.md programs.json)

# Names Herdr ships, read from installed.json ("mod" and "layout:name" keys).
shipped() {
  python3 -I -c '
import json, sys
try: d = json.load(open(sys.argv[1]))
except Exception: d = {}
for k in d: print(k)' "$LIVE/installed.json"
}

export_() {
  [ -d "$LIVE/mods" ] || { echo "no Herdr config at $LIVE" >&2; exit 1; }
  local ship; ship="$(shipped)"
  rm -rf "$SRC.tmp"; mkdir -p "$SRC.tmp/mods" "$SRC.tmp/layouts" "$SRC.tmp/themes"
  for d in "$LIVE"/mods/*/; do
    local m; m="$(basename "$d")"
    grep -qxF "$m" <<<"$ship" && continue
    rsync -a "${EXCLUDES[@]}" "$d" "$SRC.tmp/mods/$m/"
  done
  for f in "$LIVE"/layouts/*.json; do
    local l; l="$(basename "$f" .json)"
    grep -qxF "layout:$l" <<<"$ship" && continue
    cp -p "$f" "$SRC.tmp/layouts/"
  done
  for f in "$LIVE"/themes/*.json; do
    [ -e "$f" ] || continue
    local t; t="$(basename "$f" .json)"
    grep -qxF "layout:$t" <<<"$ship" && continue   # a theme named like a shipped layout ships with it
    cp -p "$f" "$SRC.tmp/themes/"
  done
  for f in "${TOP_FILES[@]}"; do
    [ -f "$LIVE/$f" ] && cp -p "$LIVE/$f" "$SRC.tmp/"
  done
  rm -rf "$SRC"; mv "$SRC.tmp" "$SRC"
  echo "exported to $SRC"
  git -C "$REPO" status --short -- herdr-app | head -40
}

install_() {
  [ -d "$SRC" ] || { echo "nothing to install: $SRC is missing" >&2; exit 1; }
  local stamp backup
  stamp="$(date +%Y%m%d-%H%M%S)"
  backup="$LIVE.backup-$stamp"
  mkdir -p "$LIVE"
  # Back up every live file the install would change or replace.
  (cd "$SRC" && find . -type f) | while read -r rel; do
    rel="${rel#./}"
    if [ -e "$LIVE/$rel" ] && ! cmp -s "$SRC/$rel" "$LIVE/$rel"; then
      mkdir -p "$backup/$(dirname "$rel")"
      cp -p "$LIVE/$rel" "$backup/$rel"
    fi
  done
  rsync -a "${EXCLUDES[@]}" "$SRC/" "$LIVE/"
  chmod +x "$LIVE"/mods/*/zzz 2>/dev/null || true
  git -C "$REPO" config core.hooksPath .githooks
  echo "installed into $LIVE"
  [ -d "$backup" ] && echo "replaced files backed up in $backup"
  if command -v herdr-app >/dev/null; then
    for d in "$SRC"/mods/*/; do herdr-app check "$LIVE/mods/$(basename "$d")" 2>&1 | grep -E '^check' || true; done
  fi
}

diff_() {
  # Export the live config into a temp folder and compare it with the repo.
  DIFF_TMP="$(mktemp -d)"
  trap 'rm -rf "$DIFF_TMP"' EXIT
  (SRC="$DIFF_TMP/live"; export_ >/dev/null)
  if diff -ru "$SRC" "$DIFF_TMP/live"; then echo "repo and live config match"; fi
}

voice_() {
  # The Voice buttons' helper: Swift + FluidAudio (Parakeet V3), whisper.cpp from Homebrew.
  # The first build takes several minutes; later ones only rebuild what changed.
  command -v whisper-server >/dev/null || echo "note: brew install whisper-cpp for the Whisper button" >&2
  (cd "$REPO/voice" && swift build -c release --build-system native)
  mkdir -p "$HOME/.local/bin"
  install -m 755 "$REPO/voice/.build/release/herdr-voice" "$HOME/.local/bin/herdr-voice"
  echo "installed $HOME/.local/bin/herdr-voice; loading Parakeet V3 once (downloads ~470 MB the first time)…"
  "$HOME/.local/bin/herdr-voice" warm
  local model="$HOME/Library/Application Support/whisper.cpp/models/ggml-large-v3-turbo-q8_0.bin"
  if [ ! -f "$model" ]; then
    echo "downloading the Whisper model (874 MB) to $model"
    mkdir -p "$(dirname "$model")"
    curl -fL --progress-bar -o "$model.part" \
      https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q8_0.bin && mv "$model.part" "$model"
  fi
}

case "${1:-}" in
  export)  export_ ;;
  install) install_ ;;
  diff)    diff_ ;;
  voice)   voice_ ;;
  *) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
