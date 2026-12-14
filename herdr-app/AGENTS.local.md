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
- `tasks`, `messages`, `files-md`, `tab-list`, `tabs-plus`, `spaces-plus`,
  `new-menu-plus`, `spotify`.

Needs on the machine: `python3`, `claude`, `codex`, `agy`, `hc`. Keychain items
the mods read (by name): `elevenlabs-api-key`,
`Claude Code-credentials`; Codex reads `~/.codex/auth.json` and `~/.codex-2/auth.json`.
Claude account: one, `~/.claude` (`env -u CLAUDE_CONFIG_DIR claude`).
Codex accounts: CT = `~/.codex`, My = `CODEX_HOME=~/.codex-2 codex`.
The + menu (new-menu-plus) offers Codex only with `--approve-for-me`: "Codex CT"
(`~/.codex`) and "Codex" (`CODEX_HOME=~/.codex-2`; local spaces only). tasks/work.py
finds sessions in every `~/.codex*` home; resume, sleep and Messages branches reopen
a chat with its own `CODEX_HOME`.
