# whoburnedmore

> Find out who burned more — submit your AI coding-agent token usage to the public
> leaderboard at [whoburnedmore.com](https://whoburnedmore.com).

```bash
npx whoburnedmore
```

**This is the real, production CLI** — the exact code published to npm and run on users'
machines. This repository is a public, always-in-sync mirror of it.

## What it does

`whoburnedmore` reads your local AI coding-agent usage (Claude Code, Codex, Gemini CLI,
Copilot, Cursor, Devin, Zed, Kiro and 40+ more, via [ccusage](https://github.com/ccusage/ccusage),
[tokscale](https://github.com/junhoyeo/tokscale) and its own native readers), adds up
the tokens and estimated cost, and **submits your daily totals to the whoburnedmore.com
server** so you land on the public leaderboard and get a shareable dashboard.

Your **first run signs you in** — the CLI opens a page and you approve a short code — then
binds this machine to your account so your usage lands on the leaderboard under your handle.
(Prefer to stay fully offline? `--local` never signs in and never uploads.)

### What leaves your machine

Only **daily aggregate numbers** — date, tool, model, token counts, and estimated cost
(plus optional per-session / per-tool rollups). **Never** your prompts, your code, file
contents, or file paths. Run `private` to drop off the board, `remove` to delete your
dashboard and its data, or use `--local` to stay fully offline.

> Want a 100%-local report that makes **no** network calls at all? Use `npx whoburnedmore
> --local`, which builds an HTML dashboard on your machine and uploads nothing.

## Supported sources

Usage is read only from logs and databases the agents keep **on this machine**.

| Source | How it's read |
|---|---|
| Claude Code | Native reader for `~/.claude/projects` and `~/.config/claude/projects` (or comma-separated `CLAUDE_CONFIG_DIR`) |
| Codex CLI | ccusage's replay-aware reader for `sessions` and `archived_sessions` under `CODEX_HOME` (default `~/.codex`) |
| Gemini CLI, GitHub Copilot CLI, OpenCode, Droid, Goose, Kimi, Qwen, Kilo, OpenClaw, Hermes, pi, Codebuff | [ccusage](https://github.com/ccusage/ccusage) |
| Amp (local threads and cloud Orbs) | Your local Amp sign-in, used to run `amp usage --details` for your own per-day, per-model usage (finished days are cached locally, so a sync makes at most 8 of Amp's 60 hourly usage lookups; `--local` runs read only the cache). Older installs' `~/.local/share/amp/threads` via ccusage. Set `WHOBURNEDMORE_AMP=0` to turn it off |
| Google Antigravity (desktop, CLI, IDE), Grok Build CLI, ZCode | ccusage |
| Grok Bot (desktop app and the Linux box) | Native reader. The desktop transcript mirror (`~/Library/Application Support/Grok Bot/sand-client-persistence` on macOS, `%APPDATA%\Grok Bot\sand-client-persistence` on Windows, `~/.config/Grok Bot/sand-client-persistence` elsewhere) and the box store (`/home/box/sand-data`, alias `/home/box/agent-data`, or `SAND_DATA_ROOT`) do **not** currently record per-request tokens. The reader counts a row only when a record has explicit token fields, or when Cursor's usage events include `product: "grok-bot"`. Override the directory with `WHOBURNEDMORE_GROKBOT_DIR`. Set `WHOBURNEDMORE_GROKBOT=0` to turn the local reader off. This is not Grok Build (`grok`) |
| Zed Agent, Kiro, Crush, Augment Code, Junie, Qoder, Mux, Mistral Vibe, CodeBuddy, WorkBuddy, Command Code, MiMo Code, Jcode, OpenCodeReview, Gajae-Code, Kimchi, Reasonix, Prime Agent, Freebuff, Fx, oh-my-pi, Senpi, Muse, Aside, Proma, bb | [tokscale](https://github.com/junhoyeo/tokscale), run `--offline` and restricted to agents nothing else here reads, so no day is counted twice |
| Cursor | Your local Cursor sign-in, used to fetch your own usage events from Cursor's dashboard API (the session token goes only to Cursor, never to whoburnedmore) |
| Cline, Roo Code | Native reader for VS Code / Cursor extension task logs |
| Continue | Native reader for `~/.continue` |
| Devin (CLI, and Desktop's local sessions) | Native reader for `~/.local/share/devin/cli/sessions/*/log.jsonl` (Windows: `%APPDATA%\devin\cli`); older installs' `sessions.db` via tokscale |

**Not supported:** usage that only exists in a provider's cloud — ChatGPT or Claude on the
web or in apps, cloud agents (including Devin's hosted sessions), and Grok on the web or in X.
Grok Bot's weekly allowance percentage is also not usage: the CLI never estimates tokens
from quotas, message text, or activity counts. There is no local record to read, and the
CLI never estimates usage it can't read. Local
model servers (LM Studio, Unsloth) and request proxies are deliberately not counted. Older Antigravity builds that kept only
encrypted conversation logs can't be counted either.

**Something missing?** Run `npx whoburnedmore --dry-run` to see exactly which tools and
days were found on this machine (nothing is sent). If a source you use isn't listed, its data
isn't readable locally yet. If it's listed but empty, run the CLI on the machine where you
use that agent. If the numbers are right locally but your page is stale, run
`npx whoburnedmore status` to check background sync.

## Commands

```
npx whoburnedmore                sign in, submit, land on the leaderboard, open your dashboard
npx whoburnedmore --board=CODE   compare with friends — sign in and join their board
npx whoburnedmore --org=SLUG     submit to your organization's board (companies/hackathons)
npx whoburnedmore --local        build the dashboard locally and open it (offline, no upload)
npx whoburnedmore --dry-run      print exactly what would be sent, send nothing
npx whoburnedmore --no-submit    collect locally, send nothing
npx whoburnedmore link --token=TOKEN  bind a server/VM to your account (token from your profile)
npx whoburnedmore daemon         keep syncing in the foreground (containers with no scheduler)
npx whoburnedmore private        hide your dashboard from the leaderboard
npx whoburnedmore public         put it back
npx whoburnedmore remove         delete your dashboard and its data
npx whoburnedmore verify         delisted? re-verify your usage to get back on
npx whoburnedmore status         check background-sync health (last sync, staleness)
npx whoburnedmore install-sync     turn on 15-minute background sync
npx whoburnedmore uninstall-sync   turn off the background sync
```

After your first run, a background sync keeps your page fresh automatically
every 15 minutes (`uninstall-sync` to stop). The installed background job runs
the exact CLI version that installed it, with npm lifecycle scripts disabled.
Run an updated CLI in the foreground to repair the job and advance its version;
background jobs do not automatically download a newer release. The server endpoint is
overridable with `WHOBURNEDMORE_API`.

On Windows, sync runs while you are signed in using a windowless Windows Script
Host launcher. It keeps your normal user/network access and writes output and exit
codes to `~/.config/whoburnedmore/sync.log` (or `WHOBURNEDMORE_CONFIG_DIR/sync.log`).
The log rotates to `sync.log.1` after 256 KiB. Windows Script Host and Windows
PowerShell must be available; managed machines may restrict them.

To repair an older Windows task that opens a console, run `whoburnedmore install-sync`
from an updated installation. `whoburnedmore status` reports stale definitions and
the last successful upload. If a run still fails, inspect `sync.log` or run
`whoburnedmore sync` in a terminal. A task result of `1` alone does not identify
whether npm, collection, authentication, or an upload failed. Setting the task's
`Hidden` property only hides it in Task Scheduler; changing its logon type to S4U
can restrict network/encrypted-file access and is not the windowless-sync fix.
Tasks explicitly disabled in Task Scheduler stay disabled during automatic repair;
`install-sync` explicitly enables them again.

## Privacy & transparency

This repository exists so you can read exactly what the CLI does before you run it. It
contains no secrets and no server code — just the client that talks to the public API.

## menubar-app/

[`menubar-app/`](./menubar-app/) is the source for **BurnBar**, a native macOS menu bar
app that shows live token burn and remaining usage limits across your AI coding tools. See
[`menubar-app/README.md`](./menubar-app/README.md) for its architecture and build steps.

## Build

```bash
npm install
npm run build   # bundles src/index.ts -> dist/index.js
npm test
```

## License

MIT
