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

Your **first run signs you in**. Approve the short code at the printed link. The CLI then
binds this machine to your account so your usage lands on the leaderboard under your handle.
(Prefer to stay offline? Use `--local` and decline the optional publish prompt.)

### What leaves your machine

**Normal runs and background sync** upload daily usage totals: date, tool, model, token
counts, estimated cost and request counts when available. They can also send time-window
totals, tool/skill names and counts, and aggregate main-agent/subagent message and token
counts. Sync includes CLI, timezone and device metadata, plus any requested board/org
scope. Per-session rollups, session identifiers and project names are not uploaded.

**Opt-in verification is different:** `verify` sends a bounded per-request breakdown
from local Claude Code logs, including dates, timestamps, model, token counts and hashed
request identifiers. An interactive sync can also offer “Verify now?” for a suppressed
account; accepting starts this separate flow. Background sync does not send it. Neither
flow uploads prompts, code, file contents or file paths. See
[SECURITY.md](./SECURITY.md#what-leaves-your-machine) for payload details and source links.

Run `private` to drop off the board or `remove` to delete your dashboard and its data.
Use `--dry-run` to preview the normal usage payload without submitting it.
At most once a day the CLI also asks the npm registry for the latest version number, a
plain GET that sends nothing about you (see below).

> Want a local report with **no** network calls? `npx whoburnedmore --local` builds an
> HTML dashboard offline, including recorded tool calls, MCP tools, skills and subagent share when available.
> These attribution breakdowns describe local transcript evidence, not additional tokens or account-wide totals.
> In an interactive terminal it then offers to publish; decline
> that default-no prompt to keep everything local. Accepting signs in and uploads the
> normal sync payload.

## Supported sources

Most usage is read from logs and databases the agents keep **on this machine**. Cursor, Grok
Bot, Amp and Capy are read from the vendor with your own sign-in or key.

| Source | How it's read |
|---|---|
| Claude Code | Native reader for `~/.claude/projects` and `~/.config/claude/projects` (or comma-separated `CLAUDE_CONFIG_DIR`) |
| Codex CLI | ccusage's replay-aware reader for `sessions` and `archived_sessions` under `CODEX_HOME` (default `~/.codex`) |
| Gemini CLI, GitHub Copilot CLI, OpenCode, Droid, Goose, Kimi, Qwen, Kilo, OpenClaw, Hermes, pi, Codebuff | [ccusage](https://github.com/ccusage/ccusage) |
| Amp (local threads and cloud Orbs) | Your local Amp sign-in, used to run `amp usage --details` for your own per-day, per-model usage (finished days are cached locally, so a sync makes at most 8 of Amp's 60 hourly usage lookups; `--local` runs read only the cache). Older installs' `~/.local/share/amp/threads` via ccusage. Set `WHOBURNEDMORE_AMP=0` to turn it off |
| Google Antigravity (desktop, the `agy` CLI, IDE) | ccusage, from the conversation databases in `~/.gemini/antigravity*/conversations/*.db` |
| DeepSeek Harness | ccusage, from the session logs in `~/.dsh/sessions` |
| Grok Build CLI, ZCode | ccusage |
| AutoClaw (Z.ai) | ccusage's OpenClaw reader, pointed at AutoClaw's own `~/.openclaw-autoclaw` |
| Zed Agent, Kiro, Crush, Augment Code, Junie, Qoder, Mux, Mistral Vibe, CodeBuddy, WorkBuddy, Command Code, MiMo Code, Jcode, OpenCodeReview, Gajae-Code, Kimchi, Reasonix, Prime Agent, Freebuff, Fx, oh-my-pi, Senpi, Muse, Aside, Proma, bb | [tokscale](https://github.com/junhoyeo/tokscale), run `--offline` and restricted to agents nothing else here reads, so no day is counted twice |
| Cursor | Your local Cursor sign-in, used to fetch your own usage events from Cursor's dashboard API (the session token goes only to Cursor, never to whoburnedmore) |
| Grok Bot (desktop app and the Linux box) | Grok Bot is metered on your Cursor account, so it comes from the same Cursor sign-in and usage events, split out by its own model ids (`grok-bot-*`). It is listed as Grok Bot, not Cursor, and is separate from Grok Build (`grok`). Grok Bot's own app data has no token counts, and its weekly allowance percentage is a quota, not usage, so neither is read |
| Capy (capy.ai) | Capy runs its models on its servers, so there is no local log. With `CAPY_API_KEY` set (Capy app → Settings → API, or a `CAPY_API_KEY=` line in `~/.config/capy/usage.env`) the CLI reads your own per-day, per-model usage from Capy's usage API (the key goes only to `api.capy.ai`). The key covers the whole organization, so in a team set `CAPY_USER_ID` or `CAPY_USER_EMAIL`; otherwise nothing is read |
| Cline, Roo Code | Native reader for VS Code / Cursor extension task logs |
| Continue | Native reader for `~/.continue` |
| Devin (CLI, and Desktop's local sessions) | Native reader for `~/.local/share/devin/cli/sessions/*/log.jsonl` (Windows: `%APPDATA%\devin\cli`); older installs' `sessions.db` via tokscale |

### Not supported

The CLI never estimates usage it can't read, so these are left out:

- **Usage that exists only in a provider's cloud:** ChatGPT or Claude on the web or in
  apps, OpenAI dots, cloud agents such as Codex cloud tasks and Devin's hosted sessions,
  and Grok on the web or in X. The CLI has no local record to read for these. (Cursor, Grok
  Bot, Amp and Capy work because each vendor returns your own per-model token counts.)
- **OpenAI account totals.** Codex can report a token total per day for your account
  (`account/usage/read`), but with no model or input/output/cache split. The total may also
  include the local Codex sessions counted here, so adding it could count tokens twice.
- **Older Antigravity history** kept only as encrypted conversation logs.
- **Local model servers** (LM Studio, Unsloth) **and request proxies**, which would count
  other agents' requests again.

There is no import for past cloud usage. For local agents, history goes back as far as the
logs still on your disk.

### Something missing?

Run `npx whoburnedmore --dry-run` on the machine where you use the agent. It prints the tools
and days found there and submits nothing. Then compare:

| What you see | What it means | What to do |
|---|---|---|
| The source isn't in the table above | Unsupported | Nothing to fix locally. Open an issue if the agent keeps token counts on disk |
| The source is in the table but not in the dry run | No usage was found, or its reader failed; the dry run doesn't say which | Check that the agent's data is on this machine and under this user account. For Cursor and Grok Bot, check that you're signed in to Cursor; for Capy, that `CAPY_API_KEY` is set. For a ccusage source, run its reader alone to see any warnings: `npx ccusage@20.1.2 antigravity daily --offline` (or `opencode`, `dsh`, …) |
| The dry run is right but your page is behind | The sync is failing or stale | Run `npx whoburnedmore status` and check **Last sync**, then run `npx whoburnedmore` to see any error |

A recent **Last sync** means an upload succeeded. It doesn't mean every source was read.

## Commands

On a local desktop, the CLI opens links and reports for you. In a
[remote terminal](#remote-vms-and-ssh), it prints the link or file location instead.

```
npx whoburnedmore                sign in, submit to the leaderboard, get your dashboard link
npx whoburnedmore --board=CODE   compare with friends — sign in and join their board
npx whoburnedmore --org=SLUG --pass=CODE  submit to your organization's board (companies/hackathons)
npx whoburnedmore --local        build the dashboard locally and open it (offline, no upload)
npx whoburnedmore --dry-run      print exactly what would be sent, send nothing
npx whoburnedmore --no-submit    collect locally, send nothing
npx whoburnedmore link           bind a server/VM to your account (paste the one-time code from your profile)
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
background jobs do not automatically download a newer release. To make that
visible, the CLI checks the npm registry for a newer release at most once a day
(a small read-only GET, skipped in `--local` and `--dry-run`; opt out with
`WHOBURNEDMORE_VERSION_CHECK_OFFLINE=1`) and prints an upgrade note after
foreground runs and in `npx whoburnedmore status` when one exists. The server endpoint is
overridable with `WHOBURNEDMORE_API`.

### Large histories

Transcripts are parsed once and remembered, so only a first read of a very large
history takes long. Each run spends a limited time on it: 3 minutes when you run the
command yourself, 45 seconds in background sync. Until every Claude Code transcript has
been read, Claude Code is left out of the run (a partial total would replace correct
numbers), and the CLI prints how far it got, for example `read 17,551 of 50,965
transcripts`; background sync writes that to `sync.log`. Run it again to continue.

To read more per run, set `WHOBURNEDMORE_READ_BUDGET_MS` in milliseconds:

```sh
WHOBURNEDMORE_READ_BUDGET_MS=1200000 npx whoburnedmore --dry-run   # up to 20 minutes
```

The accepted range is 45 seconds to 60 minutes, and at most 4 minutes in background sync
so that a run always ends before the next one starts. It applies to every local reader
and to the `ccusage` fallback. Values that aren't a whole number are ignored.

### Remote VMs and SSH

Run `npx whoburnedmore` in the VM's terminal. Over SSH or on Linux without an X11
or Wayland display, the CLI skips the browser launch. Open the printed sign-in link
on your laptop or phone and approve the code. Leave the terminal running until it
prints your dashboard link. For `--local`, copy the generated HTML file from the
VM to view it elsewhere. Set `BROWSER=none` to skip automatic opening on any desktop.

Sync runs **every 15 minutes** while the VM and its scheduler are running. On Linux
the CLI tries cron, then a systemd user timer. Run `npx whoburnedmore status` after
a scheduled interval and check that **Last sync** advanced without a manual upload.
If there is no scheduler, run `npx whoburnedmore daemon` under a process manager
after signing in. The daemon stops syncing when it exits.

### Android (Termux)

`pkg install nodejs-lts`, then `npx whoburnedmore`. Termux has no scheduler the CLI
can install into, so leave `npx whoburnedmore daemon` running to keep your page
fresh. ccusage has no Android build, so Codex, Gemini CLI, opencode and the other
agents it reads are not counted there; Claude Code is.

### Windows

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
