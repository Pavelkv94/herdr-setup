# My Herdr setup — notes for agents

Source of truth for this customization: the git repo `~/herdr-setup`,
branch `macbook-pro` (this computer; the Air has `macbook-air`, never merge
them, cherry-pick shared fixes)
(`./sync.sh export` after changing anything here, then commit and push;
`./sync.sh install` on a new machine). Never put keys or tokens in files:
mods read them from Keychain at run time.

Active layout: `layouts/main-limits.json`. Own mods (not shipped by Herdr):

- `agent-sleep` — puts idle Claude Code / Codex agents to sleep after 20 min
  off screen (SIGTERM, a `zzz` waiter stays in the terminal, tab renamed
  "💤 …"); opening the tab resumes the session. State:
  `~/.local/state/herdr-sleep/sleeping.json`. Uses `agent-resume/resume.py`
  and `tasks/work.py`.
- `agent-resume` — resumes agent sessions after a restart; Codex keeps
  `--approve-for-me`, `--no-daemon` and `-p <profile>`.
- `agents-pr` — agent list grouped by space, with PRs, sleeping agents,
  plain terminals and agents' memory use (`mem.py`); a "+" on each space
  header opens `new-menu-plus` for that space.
- `new-menu-plus` — new-tab menu: Claude CT / My, Codex "approve for me" and
  Codex "cti" (`codex -p cti`, ~/.codex/cti.config.toml); plain Codex is
  hidden. Takes an optional `space` prop.
- `ai-limits` — bottom bar with Claude CT / Codex / Cursor limits (Claude My
  and ElevenLabs are hidden: commented out in `PROVIDERS`),
  wraps to more rows on narrow windows; subscription renewal in tooltips.
- `workspace-chrome-plus` — clone of the shipped `workspace-chrome`
  (sidebar header + footer), same as on the MacBook Air: Settings is a gear
  right of the Herdr logo (with the update dot); the footer keeps Add machine,
  and on the folded rail Settings and Add machine sit side by side there.
- `tasks`, `messages`, `files-md`, `tab-list`, `tabs-plus`, `spaces-plus`,
  `spotify`.

Needs on the machine: `python3`, `claude`, `codex`, `hc`. Keychain items
the mods read (by name): `elevenlabs-api-key`, `cursor-access-token`,
`Claude Code-credentials[-<hash>]`; Codex reads `~/.codex/auth.json`.
Claude accounts: CT = `env -u CLAUDE_CONFIG_DIR claude`,
My = `CLAUDE_CONFIG_DIR=~/.claude-account2 claude`.
