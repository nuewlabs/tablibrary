#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
MANIFEST="$ROOT/apps/tablibrary/Cargo.toml"
OUTPUT="$ROOT/dist"
SIGN=false
NOTARIZE=false
while (($#)); do
  case "$1" in
    --sign) SIGN=true ;;
    --notarize) NOTARIZE=true ;;
    --output)
      if (($# < 2)); then echo "--output requires a directory." >&2; exit 1; fi
      OUTPUT="$2"; shift ;;
    --help)
      echo "Usage: $0 [--sign [--notarize]] [--output EMPTY_DIRECTORY]"
      exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
  shift
done
if $NOTARIZE && ! $SIGN; then
  echo "--notarize requires --sign." >&2
  exit 1
fi
if [[ "$(uname -s)" != Darwin ]]; then
  echo "macOS release packaging requires macOS." >&2
  exit 1
fi
if $SIGN; then
  : "${SIGNING_IDENTITY:?Set SIGNING_IDENTITY to a Developer ID Application identity.}"
fi
for tool in cargo cargo-deny cargo-about rustup python3 lipo codesign hdiutil \
  plutil ditto zip shasum otool; do
  command -v "$tool" >/dev/null || { echo "Missing tool: $tool" >&2; exit 1; }
done
SIGN_ARGS=()
NOTARY_ARGS=()
if $SIGN; then
  SIGN_ARGS=(--sign "$SIGNING_IDENTITY" --timestamp)
  if [[ -n "${SIGNING_KEYCHAIN:-}" ]]; then
    SIGN_ARGS+=(--keychain "$SIGNING_KEYCHAIN")
  fi
  IDENTITIES="$(security find-identity -v -p codesigning "${SIGNING_KEYCHAIN:-login.keychain-db}")"
  if ! printf '%s\n' "$IDENTITIES" | grep -F 'Developer ID Application:' | grep -Fq "$SIGNING_IDENTITY"; then
    echo "A valid Developer ID Application identity is required: $SIGNING_IDENTITY" >&2
    exit 1
  fi
fi
if $NOTARIZE; then
  : "${NOTARY_PROFILE:?Set NOTARY_PROFILE to a notarytool keychain profile.}"
  NOTARY_ARGS=(--keychain-profile "$NOTARY_PROFILE")
  if [[ -n "${SIGNING_KEYCHAIN:-}" ]]; then
    NOTARY_ARGS+=(--keychain "$SIGNING_KEYCHAIN")
  fi
  xcrun --find notarytool >/dev/null
fi
for target in aarch64-apple-darwin x86_64-apple-darwin; do
  if ! rustup target list --installed | grep -qx "$target"; then
    echo "Missing Rust target. Run: rustup target add $target" >&2
    exit 1
  fi
done
VERSION="$(cargo read-manifest --manifest-path "$MANIFEST" | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])')"
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "A stable x.y.z package version is required for the Mac bundle." >&2
  exit 1
fi
if [[ -n "${RELEASE_TAG:-}" && "$RELEASE_TAG" != "v$VERSION" ]]; then
  echo "Tag $RELEASE_TAG does not match Cargo version v$VERSION." >&2
  exit 1
fi
mkdir -p "$OUTPUT"
OUTPUT="$(cd "$OUTPUT" && pwd)"
if [[ -n "$(find "$OUTPUT" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
  echo "Output must be empty: $OUTPUT. Choose a new directory." >&2
  exit 1
fi
WORK="$(mktemp -d "${TMPDIR:-/tmp}/tablibrary-release.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
ARTIFACTS="$WORK/artifacts"
PAYLOAD="$WORK/payload"
APP="$PAYLOAD/TabLibrary.app"
CLI="$PAYLOAD/cli"
mkdir -p "$ARTIFACTS" "$APP/Contents/MacOS" "$APP/Contents/Resources" "$CLI"

cargo deny --manifest-path "$MANIFEST" --locked check advisories licenses bans sources
bash "$ROOT/ops/release/third-party-notices.sh" "$WORK/THIRD-PARTY-NOTICES.md"
TARGET_DIR="$(cargo metadata --manifest-path "$MANIFEST" --no-deps --format-version 1 | python3 -c 'import json,sys; print(json.load(sys.stdin)["target_directory"])')"
for target in aarch64-apple-darwin x86_64-apple-darwin; do
  MACOSX_DEPLOYMENT_TARGET=13.0 cargo build --locked --release \
    --manifest-path "$MANIFEST" --target "$target"
done
lipo -create "$TARGET_DIR/aarch64-apple-darwin/release/tablibrary" \
  "$TARGET_DIR/x86_64-apple-darwin/release/tablibrary" -output "$CLI/tablibrary"
chmod 755 "$CLI/tablibrary"
cp "$CLI/tablibrary" "$APP/Contents/MacOS/tablibrary"
sed "s/__VERSION__/$VERSION/g" "$ROOT/ops/release/macos/Info.plist" > "$APP/Contents/Info.plist"
plutil -lint "$APP/Contents/Info.plist"
cp "$ROOT/ops/release/macos/AppIcon.icns" "$APP/Contents/Resources/"
for destination in "$CLI" "$APP/Contents/Resources"; do
  cp "$ROOT/LICENSE" "$WORK/THIRD-PARTY-NOTICES.md" "$destination/"
done
if $SIGN; then
  for code in "$CLI/tablibrary" "$APP"; do
    codesign "${SIGN_ARGS[@]}" --force --options runtime \
      --identifier com.nuewlabs.tablibrary \
      --entitlements "$ROOT/ops/release/macos/entitlements.plist" \
      "$code"
  done
else
  codesign --force --sign - "$CLI/tablibrary"
  codesign --force --sign - "$APP"
  echo "Unsigned rehearsal: ad-hoc signatures are not trusted for public distribution." >&2
fi
notarize() {
  local archive="$1" label="$2" report="$WORK/notary-$2.json" status id
  xcrun notarytool submit "$archive" "${NOTARY_ARGS[@]}" --wait --output-format json > "$report"
  status="$(plutil -extract status raw -o - "$report")"
  if [[ "$status" != Accepted ]]; then
    id="$(plutil -extract id raw -o - "$report")"
    xcrun notarytool log "$id" "${NOTARY_ARGS[@]}" "$WORK/notary-$label-log.json"
    cat "$WORK/notary-$label-log.json" >&2
    echo "Notarization failed for $label: $status" >&2
    exit 1
  fi
}
if $NOTARIZE; then
  ditto -c -k --keepParent "$PAYLOAD" "$WORK/notarization.zip"
  notarize "$WORK/notarization.zip" executables
  xcrun stapler staple "$APP"
fi
tar -czf "$ARTIFACTS/tablibrary-$VERSION-macos-universal.tar.gz" -C "$CLI" \
  tablibrary LICENSE THIRD-PARTY-NOTICES.md
DMG_SOURCE="$WORK/dmg"
mkdir "$DMG_SOURCE"
ditto "$APP" "$DMG_SOURCE/TabLibrary.app"
ln -s /Applications "$DMG_SOURCE/Applications"
cp "$ROOT/LICENSE" "$WORK/THIRD-PARTY-NOTICES.md" "$DMG_SOURCE/"
DMG="$ARTIFACTS/TabLibrary-$VERSION.dmg"
hdiutil create -quiet -volname TabLibrary -srcfolder "$DMG_SOURCE" -format UDZO "$DMG"
if $SIGN; then
  codesign "${SIGN_ARGS[@]}" "$DMG"
fi
if $NOTARIZE; then
  notarize "$DMG" disk-image
  xcrun stapler staple "$DMG"
fi
bash "$ROOT/ops/release/package-extension.sh" "$ARTIFACTS/tablibrary-extension-$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$ROOT/apps/browser-extension/extension/manifest.json").zip"
cp "$ROOT/LICENSE" "$WORK/THIRD-PARTY-NOTICES.md" "$ARTIFACTS/"
(cd "$ARTIFACTS" && shasum -a 256 ./*.dmg ./*.tar.gz ./*.zip LICENSE THIRD-PARTY-NOTICES.md > SHA256SUMS)
if $NOTARIZE; then
  bash "$ROOT/ops/release/verify-macos.sh" "$ARTIFACTS" --signed
else
  bash "$ROOT/ops/release/verify-macos.sh" "$ARTIFACTS"
fi
cp "$ARTIFACTS/"* "$OUTPUT/"
if ! $NOTARIZE; then
  echo "Rehearsal artifacts only. Public releases require --sign --notarize." >&2
fi
echo "Release artifacts: $OUTPUT"
