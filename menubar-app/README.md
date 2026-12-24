# whoburnedmore

Native macOS menu bar app showing **live token burn + remaining usage limits**
across your AI coding tools — Claude Code, Codex, Cursor (and Grok Bot), Cline, Roo, Continue,
and the ccusage long tail — with an optional [whoburnedmore](https://whoburnedmore.com)
leaderboard context. Standalone-first: fully useful signed-out and offline.

## Dashboard

Click the flame in the menu bar or hover below the camera and click the revealed
value. The dashboard shows local token totals and estimated API cost. Switch
the 14-day chart between tokens and cost. Hover to inspect a day or click to
pin it. The streak is bounded by this history, so a full chart shows 14+.

Limits show the most used window for each provider. Expand a row for other
windows and credits. The dashboard shows percentage used. Codex percentage
slots in the menu bar follow Codex’s percentage remaining convention.
Settings → Dashboard controls sections and the first provider. Settings →
Providers filters rows, while totals and top models cover all tools.
Leaderboard visibility is independent of sync consent.

## Architecture

Two processes, one privacy rule — nothing sensitive crosses a boundary:

- **whoburnedmore for macOS** (SwiftUI in AppKit status items and panels, macOS 14+): UI, notifications,
  the Claude limits fetch (Keychain "Claude Code-credentials" → Anthropic's OAuth
  usage endpoint; the token lives in memory for one request, is never written
  anywhere, and is never refreshed — rotating it would break `claude`'s login),
  and the whoburnedmore strip (public `GET /v1/users/:handle`).
- **burnbar-sidecar** (TypeScript compiled to a bun single-file executable, in
  `Contents/Resources/`): reuses the whoburnedmore CLI's native readers
  (`src/native/*`) with their per-file parse caches, re-orchestrated
  because `collectAll`'s ccusage `require.resolve` cannot run inside a compiled
  binary. The ccusage long tail runs via the standalone `ccusage` platform binary
  (also in Resources). Codex rate limits are parsed straight from
  `$CODEX_HOME/sessions` rollout JSONL — no auth needed.

Real-time: the sidecar `watch` command puts `fs.watch` (FSEvents) recursively on
every tool's log root, coalesces bursts for 1.5s from their first event,
re-collects the native tier (warm cache = sub-second), and emits only changed
snapshots. A 30-second native safety poll covers missed FSEvents. Codex-limit
events refresh independently within 1 s; a cached 5-second fallback advances
reset boundaries without repeatedly traversing or reparsing the session tree.
New provider roots are discovered every 60 seconds, and the ccusage/Cursor tier
refreshes every 5 minutes.
Caches live in `~/.config/burnbar`, isolated from the CLI's launchd sync. The watch
sidecar keeps parsed caches in memory and writes them at most once a minute
and at shutdown. It runs at utility QoS (parser children inherit it), starts at
most one event-driven collect every 5 seconds, reuses the Claude aggregate
when no Claude transcript changed, and reruns the archive-wide
Codex parser at most once a minute. Live leaderboard syncs are answered by the
watch sidecar itself (`{"cmd":"sync"}` on stdin → `syncResult`), reusing the
native tier the UI already shows; a one-shot `sync` process is only the
fallback.

Unchanged Claude/Codex transcript metadata reuses aggregate results instead of
launching another parser or loading the complete parse cache. Fast/slow Codex
requests share one in-flight collection, and at most two external parsers run
concurrently. Watchers retire redundant roots. Live leaderboard sync schedules
a deadline only while changed usage or a failed upload is pending; it does not
wake every five seconds when idle. Quit/cancellation terminates owned parsers.

Settings → Menu bar offers one, two, or three independently selected source/value
items, plus icon-only mode. Reducing the count preserves hidden choices. Fresh
installs show one token counter; upgrades preserve existing visible items.

## Sidecar protocol

NDJSON on stdout, one event per line (`sidecar/src/protocol.ts` is the source of
truth): `hello`, `snapshot {summary}`, `limits {codex, cursor}`, `alert {kind,
provider, level, percent}` (80/95% rising edges + window resets), `status`,
`heartbeat`. Stdin accepts `{"cmd":"refresh"}` and `{"cmd":"quit"}`. Unknown
event types must be ignored by consumers. `Summary` includes `sessionsToday`
(today's top 5 sessions by tokens — `{name, tool, tokens}`, best-effort via the
ccusage `session` rollup). `Limits.cursor` is Cursor's plan usage
(`{present, planPercent, used, limit, renewsAt}`), fetched best-effort over the
network from the local Cursor session cookie — always `present: false` when
Cursor isn't installed/signed in or the endpoint fails.

Commands: `snapshot` / `limits` (one-shot JSON), `sync` (one-shot: collect +
submit to whoburnedmore using the CLI's stored sign-in; `--dry-run` prints row
counts instead of submitting; prints `{error:"not-connected"}` exit 3 if no CLI
token is configured), `watch` (stream), `version`.

## Build

Requires: Xcode 15+, [bun](https://bun.sh), [xcodegen](https://github.com/yonaskolb/XcodeGen),
Node.js 22+ and npm. Install both platform binaries for the universal bundle.

```bash
npm install --no-package-lock
cd menubar-app
npm install --force --no-package-lock  # install both x64 and arm64 ccusage packages
bash scripts/build-app.sh      # sidecar + xcodebuild + assemble + Developer ID sign
bash scripts/make-dmg.sh       # dist/whoburnedmore.dmg + compatibility alias
open dist/BurnBar.app
```

The first-run window and **Settings → General** offer **Launch at login** using
macOS Login Items. If approval is pending, open Login Items from that screen
and allow whoburnedmore. Existing users can review setup from the dashboard
or dismiss the invitation. No login item is added without a user action.

Sparkle 2 checks daily and asks before installing by default (**Ask first**).
**Automatic** downloads updates in the background for installation on quit.
**Manual** disables scheduling. **Check for Updates…** works in all three modes.
Sparkle stores these preferences across upgrades.

Run `bash scripts/release.sh "$PWD/release-notes/0.8.11.md"` with a configured
Apple notary profile (`BURNBAR_NOTARY_PROFILE`) or App Store Connect CLI
profile (`BURNBAR_ASC_PROFILE`) and the existing Sparkle signing account. Validate the
signed, stapled artifacts with `bash scripts/publish-release.sh --version 0.8.11
--build 8011 --notes release-notes/0.8.11.md --dry-run` before publishing. Mac releases use `macos-v<version>` tags so they do not
start the CLI’s npm publishing workflow. Stable latest-download links stay the same.

The internal Xcode target, module, executable, bundle identifier, environment
variables, and on-disk paths retain `BurnBar`/`burnbar` for compatibility with
existing installations. New releases publish `whoburnedmore.dmg` as the primary
artifact and an exact byte-for-byte `BurnBar.dmg` alias for older links/updaters.
Appcast release notes follow the same rule: `whoburnedmore.md` is primary and
`BurnBar.md` remains as a byte-identical compatibility asset.

## Run & debug

- `BURNBAR_DEBUG_WINDOW=1` opens the popover content in a floating window
  (used by `scripts/debug-window-shot.sh` for screenshot verification).
- `WHOBURNEDMORE_API` overrides the API origin and wins over `BURNBAR_API_BASE`; `WHOBURNEDMORE_WEB` overrides the website;
  `BURNBAR_SIDECAR` / `BURNBAR_CCUSAGE` point at dev binaries;
  `BURNBAR_CACHE_DIR`, `BURNBAR_DEBOUNCE_MS`, `BURNBAR_NATIVE_POLL_MS`,
  `BURNBAR_LIMITS_POLL_MS`, `BURNBAR_WATCH_RESCAN_MS`, and
  `BURNBAR_SLOW_INTERVAL_MS` tune the engine.
- `BURNBAR_CHECK_FOR_UPDATES_ON_LAUNCH=1` exercises Sparkle's foreground
  update-check path for release verification.
- Menu bar items are source-first (Overall / Claude / Codex / other providers),
  and only offer metrics that source can truthfully provide. Notification,
  Claude-limit, and launch-at-login permissions are explicit in Settings.

## Tests

```bash
npx tsc --noEmit
npm test                            # release scripts, protocol, summarize, codex limits,
                                     # forecast/thresholds, real-binary watch integration
bash scripts/run-swift-tests.sh      # BurnBarCore: formatters, meter states, decoders
```

## Verification scripts

`scripts/check-snapshot.sh` (real burn via compiled binary) ·
`scripts/check-claude-usage.sh` (live usage endpoint) ·
`scripts/check-codex-limits.sh` · `scripts/check-launch.sh` ·
`scripts/debug-window-shot.sh [--offline]`

## Distribution status

Developer ID signing, notarization, a stapled DMG, and Sparkle auto-update are
part of the release path. A Homebrew cask is not currently provided. whoburnedmore
performs its own opt-in live leaderboard sync through the sidecar while agents
are active, throttled to at most twice per minute. The CLI launchd job remains
a slower independent convergence path, not whoburnedmore's primary live path.

## First run & how whoburnedmore connects

**Minute one (no account needed):** download the DMG → drag to Applications →
open. whoburnedmore detects which AI tools have local logs (`~/.claude`, `~/.codex`,
Cursor's app storage, VS Code globalStorage, `~/.continue`) and starts the
sidecar's file watchers immediately — the flame + your chosen metrics appear in
the menu bar within seconds, all parsed on-device. The onboarding window shows
which tools were found and separately offers launch at login, notification
permission, and read-only Claude Code Keychain access for 5h/weekly limits.
Declining any of them leaves local burn tracking fully functional; Codex limits
come from local session files and need no additional permission.

**The whoburnedmore interconnect (all optional):**
1. *Already a CLI user?* whoburnedmore reads `~/.config/whoburnedmore/config.json` —
   the same file `npx whoburnedmore` writes — and shows your signed-in state. Enable leaderboard sync to fetch your daily rank and nearby entries.
2. *New user?* Settings → Account → Connect and enable sync runs the device flow against the
   real API (`POST /v1/auth/device` → browser approval → token polled), then
   writes the SAME config.json the CLI uses — app and CLI stay interchangeable,
   one sign-in for both.
3. *Getting ON the leaderboard:* the "Sync my usage" toggle (Settings → General)
   makes the app submit through the sidecar's `sync` command — the identical
   payload/endpoint the CLI's 15-minute launchd job uses (idempotent server
   upserts, so app + CLI coexisting is safe). Being *listed publicly* still
   follows the site's privacy gate: signed in AND ≥1 social handle on your
   profile; until then your data is private to you.
4. *Offline/site down:* the dashboard offers a retry. Local usage and Codex limits continue working. Claude and Cursor limits require their providers to be reachable.

"Tokens this session" counts burn observed while whoburnedmore is running within the
current 5-hour window (it can't see tokens burned while it wasn't running).
