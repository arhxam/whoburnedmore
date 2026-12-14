#!/usr/bin/env bash
# Preview onboarding without resetting stored preferences or closing other copies.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${1:-/tmp/burnbar-onboarding.png}"
rm -f "$OUT"
env BURNBAR_SHOT_PATH="$OUT" BURNBAR_SHOT_DELAY=2 BURNBAR_DISABLE_UPDATES=1 \
  "$PWD/dist/BurnBar.app/Contents/MacOS/BurnBar" \
  -onboarding.done NO -setup.startupReviewed NO -permissions.claudeLimits NO \
  -permissions.notifications NO -sync.enabled NO -SUEnableAutomaticChecks YES \
  -SUAutomaticallyUpdate NO >"$OUT.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
for _ in $(seq 1 15); do [[ -s "$OUT" ]] && break; sleep 1; done
[[ -s "$OUT" ]] || { echo "FAIL: onboarding shot not written"; exit 1; }
echo "captured $OUT"
