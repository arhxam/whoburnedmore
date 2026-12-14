#!/usr/bin/env bash
# Regression check: explicit local test launch must produce the fixed dashboard
# panel after AppKit's initial layout settles.
set -euo pipefail
cd "$(dirname "$0")/.."

BIN="dist/BurnBar.app/Contents/MacOS/BurnBar"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/burnbar-expanded.XXXXXX")"
LOG="$WORK/expanded.log"
SCREEN_KIND="${1:-notched}"
[[ "$SCREEN_KIND" == "notched" || "$SCREEN_KIND" == "external" ]] || {
  echo "usage: check-island-expanded.sh [notched|external]" >&2
  exit 2
}
[[ -x "$BIN" ]] || { echo "FAIL: build dist/BurnBar.app first" >&2; exit 1; }

env BURNBAR_ISLAND_EXPANDED=1 \
  BURNBAR_ISLAND_SCREEN="$SCREEN_KIND" \
  BURNBAR_ISLAND_DISABLE_AUTO_COLLAPSE=1 \
  BURNBAR_DISABLE_UPDATES=1 \
  "$BIN" -onboarding.done YES -permissions.notifications NO -permissions.claudeLimits NO -sync.enabled NO >"$LOG" 2>&1 &
APP_PID=$!
cleanup() {
  kill "$APP_PID" 2>/dev/null || true
  wait "$APP_PID" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

sleep 3
APP_STATE=$(ps -p "$APP_PID" -o stat= 2>/dev/null | tr -d ' ' || true)
[[ -n "$APP_STATE" && "$APP_STATE" != Z* ]] || {
  echo "FAIL: BurnBar exited during expanded launch" >&2
  tail -40 "$LOG" >&2
  exit 1
}

# Screen capture refreshes macOS display metadata. The island must stay on the
# selected laptop display when NSScreen instances are recreated.
if [[ "${BURNBAR_TEST_CAPTURE:-0}" == "1" ]]; then
  screencapture -x "$WORK/display.png"
fi
sleep 1

swift - "$APP_PID" "$SCREEN_KIND" <<'SWIFT'
import AppKit
import CoreGraphics
import Foundation

let pid = Int32(CommandLine.arguments[1])!
let screenKind = CommandLine.arguments[2]
let windows = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []
let candidates = windows.compactMap { window -> (String, CGRect)? in
    guard (window[kCGWindowOwnerPID as String] as? Int32) == pid,
          let bounds = window[kCGWindowBounds as String] as? [String: Any],
          let width = bounds["Width"] as? Int,
          let height = bounds["Height"] as? Int,
          let x = bounds["X"] as? Int,
          let y = bounds["Y"] as? Int else { return nil }
    return ("\(width)x\(height)", CGRect(x: x, y: y, width: width, height: height))
}
let sizes = candidates.map(\.0)
let mainTop = NSScreen.screens.first?.frame.maxY ?? 0
guard NSScreen.screens.contains(where: { screen in
    let notch = screen.safeAreaInsets.top
    guard (notch > 0) == (screenKind == "notched") else { return false }
    let top = screen.frame.maxY - (notch > 0 ? 0 : 6)
    let height = min(599 + notch, top - screen.visibleFrame.minY - 24)
    return candidates.contains { _, frame in
        abs(frame.width - min(404, screen.frame.width - 24)) <= 1 &&
        abs(frame.height - height) <= 1 &&
        abs(frame.midX - screen.frame.midX) <= 1 &&
        abs((mainTop - frame.minY) - top) <= 1
    }
}) else {
    fputs("FAIL: expanded dashboard missing on \(screenKind) display; sizes=\(sizes)\n", stderr)
    exit(1)
}
SWIFT

echo "PASS: BurnBar opened the dashboard on the $SCREEN_KIND display"
