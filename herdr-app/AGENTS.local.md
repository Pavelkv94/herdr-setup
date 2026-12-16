# My Herdr setup — notes for agents

Source of truth for this customization: the git repo `~/herdr-setup`
(`./sync.sh export` after changing anything here, then commit and push;
`./sync.sh install` on a new machine). Never put keys or tokens in files:
mods read them from Keychain at run time.

Active layout: `layouts/main-limits.json`. Own mods (not shipped by Herdr):

- `agent-sleep` — puts idle Claude Code / Codex agents to sleep after 20 min
  off screen (SIGTERM, a `zzz` waiter stays in the terminal, tab renamed
  "💤 …"); opening the tab resumes the session. State:
  `~/.local/state/herdr-sleep/sleeping.json`. Uses `agent-resume/resume.py`
  and `tasks/work.py`.
- `agent-resume` — resumes agent sessions after a restart.
- `agents-pr` — agent list grouped by space, with PRs, sleeping agents,
  plain terminals and agents' memory use (`mem.py`).
- `ai-limits` — bottom bar with Claude / Codex CT+My / Antigravity / ElevenLabs limits,
  wraps to more rows on narrow windows; subscription renewal in tooltips.
- `sys-stats` — one line in the sidebar above Spotify: CPU %, RAM used (colored by
  memory pressure), CPU die temperature, network ↓↑; details in tooltips. A light
  replacement for the Stats menu bar app. Data from `~/.local/bin/herdr-sysstat`
  (`mods/sys-stats/sysstat.c`, built by the mod with clang if missing): one JSON
  snapshot per run. Polls every 5 s with the window in front, 15 s behind, never
  while hidden, and redraws only when the text changes.
- `files-md` — the Files panel: a file explorer (Material icons, git marks, ignored faded,
  right-click menu, drag & drop, multi-select, ⌘Z/⌘⌫/⌘C/⌘V on the tree) with previews in the
  panel (Markdown Preview/Edit, code, videos over the screen). Tree, menu, dialogs and file ops
  adapted from herdr-powertools' file-explorer (Apache-2.0; icons MIT); keys are handled in the
  tree itself, not keys.json, so ⌘Z stays the editor's in Markdown Edit.
- `tasks`, `messages`, `tab-list`, `tabs-plus`, `spaces-plus`,
  `new-menu-plus`, `spotify`.

Needs on the machine: `python3`, `clang` (Command Line Tools), `claude`, `codex`, `agy`, `hc`. Keychain items
the mods read (by name): `elevenlabs-api-key`,
`Claude Code-credentials`; Codex reads `~/.codex/auth.json` and `~/.codex-2/auth.json`.
Claude account: one, `~/.claude` (`env -u CLAUDE_CONFIG_DIR claude`).
Codex accounts: CT = `~/.codex`, My = `CODEX_HOME=~/.codex-2 codex`.
The + menu (new-menu-plus) offers Codex only with `--approve-for-me`: "Codex CT"
(`~/.codex`) and "Codex" (`CODEX_HOME=~/.codex-2`; local spaces only). tasks/work.py
finds sessions in every `~/.codex*` home; resume, sleep and Messages branches reopen
a chat with its own `CODEX_HOME`.
