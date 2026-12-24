#!/usr/bin/env bash
# Build + sign dist/BurnBar.app (rubric item 7).
#  1. bun-compile the sidecar
#  2. xcodegen + xcodebuild Release (unsigned)
#  3. copy sidecar + standalone ccusage and tokscale into Contents/Resources
#  4. codesign inside-out with Developer ID + hardened runtime
set -euo pipefail
cd "$(dirname "$0")/.."

IDENTITY="${BURNBAR_SIGN_IDENTITY:-Developer ID Application: Arham Amin (84MFPMUB97)}"

echo "==> app icon"
[[ -f Resources/AppIcon.icns ]] || bash scripts/gen-app-icon.sh

echo "==> sidecar"
rm -f sidecar/dist/burnbar-sidecar sidecar/dist/burnbar-sidecar.lipo \
  sidecar/dist/burnbar-sidecar-arm64 sidecar/dist/burnbar-sidecar-x64
(cd sidecar && \
  bun build --compile --target=bun-darwin-arm64 --outfile dist/burnbar-sidecar-arm64 ./src/main.ts >/dev/null && \
  bun build --compile --target=bun-darwin-x64 --outfile dist/burnbar-sidecar-x64 ./src/main.ts >/dev/null && \
  lipo -create dist/burnbar-sidecar-arm64 dist/burnbar-sidecar-x64 -output dist/burnbar-sidecar.lipo)

echo "==> xcodebuild"
xcodegen generate >/dev/null
xcodebuild -project BurnBar.xcodeproj -scheme BurnBar -configuration Release \
  -derivedDataPath build -destination "generic/platform=macOS" ARCHS="arm64 x86_64" ONLY_ACTIVE_ARCH=NO build 2>&1 | grep -E "error:|BUILD (SUCCEEDED|FAILED)"

echo "==> assemble"
rm -rf dist/BurnBar.app
mkdir -p dist
cp -R build/Build/Products/Release/BurnBar.app dist/
RES="dist/BurnBar.app/Contents/Resources"
mkdir -p "$RES"
cp Resources/AppIcon.icns "$RES/AppIcon.icns"
cp sidecar/dist/burnbar-sidecar.lipo "$RES/burnbar-sidecar"
# bundle_reader <name> <npm platform package, without the arch>: one universal
# binary from the two platform packages, at the exact version package.json pins.
bundle_reader() {
  local name="$1" package="$2" arch pinned version binaries=()
  for arch in arm64 x64; do
    pinned=$(node -p "require('./package.json').devDependencies['$package-$arch']")
    version=$(node -p "require('./node_modules/$package-$arch/package.json').version")
    [[ "$version" == "$pinned" ]] || { echo "ERROR: $name $arch is $version, expected $pinned" >&2; exit 1; }
    binaries+=("node_modules/$package-$arch/bin/$name")
  done
  lipo -create "${binaries[@]}" -output "$RES/$name"
  chmod +x "$RES/$name"
}
bundle_reader ccusage @ccusage/ccusage-darwin
bundle_reader tokscale @tokscale/cli-darwin

echo "==> architecture gate"
for BIN in dist/BurnBar.app/Contents/MacOS/BurnBar "$RES/burnbar-sidecar" "$RES/ccusage" "$RES/tokscale"; do
  lipo "$BIN" -verify_arch arm64 x86_64
done

echo "==> codesign"
# Inside-out: nested executables/frameworks first, then the bundle.
# The bun sidecar + ccusage JIT, so they carry the JIT entitlements; tokscale
# and the app itself are hardened-runtime clean. All with a secure timestamp for notarization.
SIDECAR_ENT="sidecar.entitlements"
APP_ENT="BurnBar.entitlements"
codesign --force --options runtime --timestamp --entitlements "$SIDECAR_ENT" --sign "$IDENTITY" "$RES/burnbar-sidecar"
codesign --force --options runtime --timestamp --entitlements "$SIDECAR_ENT" --sign "$IDENTITY" "$RES/ccusage"
codesign --force --options runtime --timestamp --sign "$IDENTITY" "$RES/tokscale"
bash scripts/sign-embedded-code.sh dist/BurnBar.app "$IDENTITY"
codesign --force --options runtime --timestamp --entitlements "$APP_ENT" --sign "$IDENTITY" dist/BurnBar.app

codesign --verify --strict --deep --verbose=4 dist/BurnBar.app
echo "==> signed OK"
