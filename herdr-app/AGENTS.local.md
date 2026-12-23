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
  Keep awake: the Agents list's right-click menu (`tab-list`) "Keep awake" labels the chat's
  terminal `awake=1` (`hc label`); agent-sleep skips it (timer and "sleep idle"), agents-pr
  shows a yellow sun by its name (list and grid). Then the menu offers "Stop keeping awake"
  (removes the label) instead of "Keep awake" and "Put to sleep". The label lives with the
  terminal in herdr-core: it survives Herdr restarts and goes when the terminal is closed.
  Put to sleep by hand and refused, the toast says why (sleep.py's `why`). Text in the
  input box can be Claude Code's grey prompt suggestion (enabled here) or a real draft: the
  screen text can't tell, so the toast shows it and a click sleeps it anyway (`force`).
  Auto sleep goes past that text in Claude Code chats (almost always the suggestion), not in
  Codex ones (no suggestions there: it's a draft). The text is kept in the journal (`draft`) and
  shown in a toast when the chat wakes.
- `agent-resume` — resumes agent sessions after a restart; Codex keeps
  `--approve-for-me`, `--no-daemon`, `-p <profile>` and its `CODEX_HOME`.
  After a reboot both journals keep their records (a terminal missing from a core that
  answers goes only after 10 min; "the person quit / pressed Ctrl-C" needs the same pid
  *and* the same boot, `kern.boottime`). Agents that were running come back asleep on
  their own: sleep.py adopts resume.py's lost records (zzz, 💤 tab, one toast), and the
  focused tab wakes at once; the Resume card only shows what wasn't adopted.
  Every dropped record is appended to `forgotten.jsonl` in `~/.local/state/herdr-resume/`
  or `herdr-sleep/` (session id, cwd, title) to bring a chat back by hand.
- `agents-pr` — agent list grouped by space, with PRs, sleeping agents,
  plain terminals and agents' memory use (`mem.py`).
  Right-click a row (menu: `tab-list`, mode "agent"): "Open beside" moves the session
  into the shown tab, right of the focused pane (`terminal.park`, then `terminal.keep
  place:right` once the pane is gone; done by agents-pr via shared `agents-pr.move`, since
  keep right after park in one go fails); "Move to own tab" moves it back out;
  "Put to sleep" asks agent-sleep via shared `agent-sleep.request`.
- `pane-plus` — the pane header in main-limits and main-neon (clone of Herdr's `pane`).
  Its close button on a session opened beside (label `beside=1`, set by agents-pr) doesn't
  end it: the session goes back to a tab of its own (agents-pr, `agents-pr.move` with
  `stay`), you stay on your tab. In main-neon only: cyan wash on the focused pane, scanner
  glint while working, pulsing "Needs you"; under main-limits it looks like Herdr's own.
- `ai-limits` — bottom bar with this Mac's limits: Claude CT / Codex / Cursor (Claude My
  and ElevenLabs are hidden: commented out in `PROVIDERS`), wraps to more rows on narrow
  windows; subscription renewal in tooltips. Also the dictation button (Whisper only;
  Parakeet was dropped: worse text; through `~/.local/bin/herdr-voice`, built by `./sync.sh voice`) and the
  focused chat's context indicator (`context.py`).
- `new-menu-plus` — new-tab menu: Claude CT / My / Skynet and Codex "approve for me";
  plain Codex, Codex "cti" (`codex -p cti`), Grok and Antigravity are left out. On another machine one entry per agent. Takes an
  optional `space` prop (agents-pr's "+", shown when hovering a space header).
  Also "Claude Code · Skynet" (only where `~/.local/bin/skynet` exists, local spaces):
  `sh -c 'hc label $HC_TERMINAL_ID skynet=1; exec skynet claude'`. CTI Skynet runs Claude
  through the corporate gateway with the profile `~/.claude-skynet`. agents-pr shows
  terminals labelled `skynet=1` with a red eye (`mods/agents-pr/skynet.svg`) in the list,
  tab rows and grid. The mods' CLAUDE_DIRS include `~/.claude-skynet`; resume, sleep and
  Messages branches reopen such chats with `skynet claude --resume <id>`. Skynet for Codex
  isn't installed; `codex -p cti` (by hand, ~/.codex/cti.config.toml) uses the same gateway.
- `workspace-chrome-plus` — clone of the shipped `workspace-chrome`
  (sidebar header + footer), same as on the MacBook Air: Settings is a gear
  right of the Herdr logo (with the update dot); the footer keeps Add machine,
  and on the folded rail Settings and Add machine sit side by side there.
- `sys-stats` — at the right end of the bottom status bar (layout row `status-row`:
  shipped `workspace-status` + this mod with props `{bar: true}`, 300 px): CPU %, RAM used (colored by
  memory pressure), CPU die temperature, SSD % used (sizes in the tooltip).
  Hovering CPU or RAM opens a card with the top 6 apps (processes grouped by .app,
  the 3 hungriest highlighted), scanned only while hovered; only this user's
  processes. A light replacement for the Stats menu bar app. Data from
  `~/.local/bin/herdr-sysstat` (`mods/sys-stats/sysstat.c`, rebuilt by the mod with
  clang when missing or older than the source). Polls every 5 s with the window in
  front, 15 s behind, never while hidden, and redraws only when the text changes.
- `files-md` — the Files panel: a full file explorer (icons, git marks, menu, drag & drop,
  selection, undo) and the terminal link handler for files.
- `tasks`, `messages`, `tab-list`, `tabs-plus`, `spaces-plus`, `spotify`.
- `spotify` — now-playing card driven by AppleScript. Changes show at once:
  `~/.local/bin/herdr-spotify-wait` (`mods/spotify/spotify-wait.swift`, built by the mod
  with `xcrun swiftc` when missing or older than the source) waits for Spotify's
  `com.spotify.client.PlaybackStateChanged` broadcast; polling is only a fallback/resync.

Neon look (an experiment kept apart): `layouts/main-neon.json` is a copy of
`main-limits` with window blur, a translucent blue-violet gradient, its own theme
`themes/main-neon.json`, veiled inactive panes, and a mod used only there:
`toast-neon` (notifications slide in, level stripe,
one glint). Own mods
add effects only while `shared("layout") === "main-neon"`: `agents-pr` (pulse,
flash on done; no glint on rows: that stays in the pane header), `ai-limits` (bars spring, pulse at ≥90%),
`sys-stats` (CPU sparkline), `spotify` (equalizer while playing), `files-md`
(rows cascade in, changed file flashes). Under `main-limits` all of them look as
before. Back: `herdr-app do layout.switch --name main-limits`. Animations are
native (`loop`/`spring`/`transition`) and run only while something is going on.

Needs on the machine: `python3`, `clang` and `swiftc` (Command Line Tools), `claude`, `codex`, `hc`.
Keychain items the mods read (by name): `cursor-access-token`,
`Claude Code-credentials[-<hash>]` (and `elevenlabs-api-key` if ElevenLabs comes back);
Codex reads `~/.codex/auth.json`.
Claude accounts: CT = `env -u CLAUDE_CONFIG_DIR claude`,
My = `CLAUDE_CONFIG_DIR=~/.claude-account2 claude`.
Codex: one account, `~/.codex` (plus the `cti` profile). tasks/work.py would also find
sessions in other `~/.codex*` homes (the Air has a second one); resume, sleep and
Messages branches reopen a chat with its own `CODEX_HOME`.
