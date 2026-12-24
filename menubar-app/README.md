# whoburnedmore

A Mac menu bar app that shows how many tokens your AI coding tools used today,
what they would cost, and how close you are to your limits. It works without an
account and offline. The [whoburnedmore](https://whoburnedmore.com) leaderboard
is optional.

## What it does

- **Menu bar:** a flame and one value: tokens today, cost today, the highest
  limit used, tokens and limit, or the icon only.
- **Dashboard** (click the flame): today's total, the last 14 days, each tool,
  each limit, and your place on today's leaderboard. Days start at 00:00 UTC,
  like the leaderboard's.
- **Settings:** one page. A new install shares nothing and asks for nothing.

Limits always mean "used". A notification, when turned on, comes at 80%, at 95%,
and when a limit that was high has reset.

## How it works

Two processes:

- **The app** (`Sources/`, SwiftUI and AppKit, macOS 14+) draws the UI, asks
  Anthropic for the Claude limits and whoburnedmore for the leaderboard. The Claude
  Code token is read from the Keychain only when "Show Claude limits" is on. It
  stays in memory for one request and is never written or refreshed.
- **`burnbar-sidecar`** (`sidecar/`, TypeScript compiled with bun) reads usage. It
  shares its readers with the CLI (`packages/cli/src`) and runs two bundled
  parsers, `ccusage` and `tokscale`. The app and `npx whoburnedmore` therefore
  count the same tools the same way.

The sidecar reads in two tiers. The **native tier** (Claude, Codex, Cline, Roo,
Continue) runs when a log file changes. The **slow tier** (everything else) runs every five
minutes. When a source can't be read, its last good numbers stay on screen,
the dashboard says that some usage couldn't be read, and only fresh rows are
uploaded.

Caches live in `~/.config/burnbar`. Sign-in is shared with the CLI in
`~/.config/whoburnedmore/config.json`. When "Share my usage" is on, the app uploads
token totals per day, tool and model, at most twice a minute.

`sidecar/src/protocol.ts` defines the messages between the two: one JSON object
per line. The app sends `refresh`, `sync` and `quit`, and ignores events it
doesn't know.

## Build

You need Xcode 15+, [bun](https://bun.sh),
[xcodegen](https://github.com/yonaskolb/XcodeGen), and Node.js 22+ with npm.

```bash
npm install --no-package-lock
cd menubar-app
npm install --force --no-package-lock  # both x64 and arm64 parsers
bash scripts/build-app.sh              # build, assemble, sign
bash scripts/make-dmg.sh               # dist/whoburnedmore.dmg and its alias
open dist/BurnBar.app
```

## Test

```bash
npx tsc --noEmit
npm test                         # sidecar and release scripts
bash scripts/run-swift-tests.sh  # BurnBarCore
bash scripts/check-snapshot.sh   # this Mac's real usage
bash scripts/check-launch.sh     # the built app starts and stops cleanly
```

Useful when developing: `BURNBAR_OPEN=dashboard` (or `settings`) opens that window
at launch, `BURNBAR_SIDECAR`, `BURNBAR_CCUSAGE` and `BURNBAR_TOKSCALE` point at
other binaries, and `WHOBURNEDMORE_API` and `WHOBURNEDMORE_WEB` point at another
server.

## Release

The version lives in `project.yml` and `package.json`. Releases are signed,
notarized, tagged `macos-v<version>` and delivered by Sparkle, which checks daily.

```bash
bash scripts/release.sh "$PWD/release-notes/<version>.md"
bash scripts/publish-release.sh --version <version> --build <build> --notes release-notes/<version>.md --dry-run
```

The app was first called BurnBar. The internal target, bundle identifier,
environment variables and paths keep `BurnBar`/`burnbar` for compatibility with
existing installs. Each release also has a byte-identical `BurnBar.dmg` for old links.
