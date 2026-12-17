# herdr-setup

My [Herdr](https://herdr.dev) customization: own mods, layout, keys,
settings and theme. No keys or tokens are stored here: the mods read them
from the macOS Keychain at run time.

## What's inside

`herdr-app/` mirrors `~/.config/herdr-app`, with only my own files:

| Path | What it is |
|---|---|
| `herdr-app/mods/` | own mods: agent-sleep (puts idle agents to sleep), agents-pr (agent list + memory use), ai-limits (usage limits bar, dictation buttons), tasks, messages and more |
| `herdr-app/layouts/main-limits.json` | the main layout |
| `herdr-app/keys.json`, `settings.json` | key bindings and settings |
| `herdr-app/themes/` | own theme |
| `herdr-app/AGENTS.local.md` | notes on this setup for agents |
| `voice/` | `herdr-voice`, the dictation helper behind the Parakeet / Whisper buttons |
| `sync.sh` | `install`, `export`, `diff` between this repo and Herdr; `voice` builds the helper |

Herdr's shipped mods and machine state (`view.json`, `shared.json`, `data/`,
`window.json`, …) are not included.

## Branches = computers

Each computer has its own accounts (the limits bar, the + menu), so each has
its own branch, and they are equals:

| Branch | Computer |
|---|---|
| `macbook-pro` | MacBook Pro (this branch; it used to be `main`) |
| `macbook-air` | MacBook Air (the default branch on GitHub) |

Device branches are **never merged**. Bring a shared mod improvement over as a
single commit: `git cherry-pick <commit>`. What enforces it:
- `.githooks/pre-push` refuses to push a device branch that picked up the
  other one's commits (a merge, a `git pull` from the other branch);
- the `keep-devices-apart` Action is meant to close pull requests between
  them at once;
- on GitHub they can't be deleted or rewritten with a force push.

A new computer is a new branch: add it to the lists in `.githooks/pre-push`,
`.github/workflows/keep-devices-apart.yml` and the branch rule on GitHub.

## Dictation (the Parakeet / Whisper buttons)

The buttons in the bottom bar record through our own Swift helper in `voice/`.
Parakeet V3 ([FluidAudio](https://github.com/FluidInference/FluidAudio)) and
Whisper large-v3-turbo ([WhisperKit](https://github.com/argmaxinc/argmax-oss-swift))
both run on the Neural Engine and are loaded for each dictation, so nothing stays
in memory between them. Parakeet is the fastest (about 0.1–0.5 s after Stop);
Whisper is slower (about 1.5–4 s) but keeps English terms in Latin script.
A level meter next to the buttons shows the microphone while recording; the
text is pasted into the focused pane.

```sh
./sync.sh voice   # builds ~/.local/bin/herdr-voice, downloads and compiles both models
```

The first build takes a few minutes, and the first model load downloads ~2 GB
and compiles the models for the Neural Engine (several minutes, once). Models
live in `~/Library/Application Support/FluidAudio` and
`~/Library/Application Support/herdr-voice/whisperkit`. Every dictation is logged to
`~/Library/Caches/herdr-voice/history.jsonl` (engine, length, time, text).

## Changed something → save it to the repo

```sh
cd ~/herdr-setup
./sync.sh diff      # what changed compared to the repo
./sync.sh export    # copy own files from ~/.config/herdr-app
git add -A && git commit -m "..." && git push   # to this computer's branch
```

## New machine

1. Install Herdr and start it once (this creates `~/.config/herdr-app`).
2. Install the dependencies: `python3`, `claude`, `codex` (and sign in to them).
3. Clone and install:
   ```sh
   git clone git@github.com:Pavelkv94/herdr-setup.git ~/herdr-setup
   cd ~/herdr-setup && git switch <this-computer's-branch> && ./sync.sh install
   ```
   Files it replaces are backed up to `~/.config/herdr-app.backup-<time>/`.
   Mods load right away; if the active layout didn't switch, press
   `ctrl-shift-l` → main-limits.
4. Keys: add them in a regular terminal (not via `!` in Claude Code, which
   has no input):
   ```sh
   security add-generic-password -U -a "$USER" -s elevenlabs-api-key -w
   ```
   The Cursor token (`cursor-access-token`) and the Claude/Codex accounts
   appear once you sign in to those apps.
5. Dictation: `./sync.sh voice` (see above).

## Leak protection

`.githooks/pre-commit` blocks commits whose changes look like keys or
tokens, contain home-directory paths, or add machine-state files.
`./sync.sh install` turns it on (`git config core.hooksPath .githooks`);
in an existing clone, run that command yourself.
