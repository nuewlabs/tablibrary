#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
if (($# < 1)); then echo "Usage: $0 ARTIFACT_DIRECTORY [--signed]" >&2; exit 1; fi
OUTPUT="$(cd "$1" && pwd)"
SIGNED=false
if (($# > 1)); then
  if [[ "$2" != --signed || $# -ne 2 ]]; then echo "Unknown arguments." >&2; exit 1; fi
  SIGNED=true
fi
VERSION="$(cargo read-manifest --manifest-path "$ROOT/apps/tablibrary/Cargo.toml" | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])')"
EXT_VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$ROOT/apps/browser-extension/extension/manifest.json")"
DMG="$OUTPUT/TabLibrary-$VERSION.dmg"
TAR="$OUTPUT/tablibrary-$VERSION-macos-universal.tar.gz"
ZIP="$OUTPUT/tablibrary-extension-$EXT_VERSION.zip"
for path in "$DMG" "$TAR" "$ZIP" "$OUTPUT/LICENSE" "$OUTPUT/THIRD-PARTY-NOTICES.md" "$OUTPUT/SHA256SUMS"; do
  if [[ ! -s "$path" ]]; then echo "Missing or empty artifact: $path" >&2; exit 1; fi
done
python3 - "$OUTPUT/SHA256SUMS" "$(basename "$DMG")" "$(basename "$TAR")" "$(basename "$ZIP")" <<'PY'
import re, sys
expected = set(sys.argv[2:] + ["LICENSE", "THIRD-PARTY-NOTICES.md"])
names = []
with open(sys.argv[1]) as source:
    for line in source:
        match = re.fullmatch(r"[a-f0-9]{64}  (?:\./)?([^\n]+)\n?", line)
        if not match:
            raise SystemExit("Invalid checksum entry.")
        names.append(match[1])
if set(names) != expected or len(names) != len(expected):
    raise SystemExit("Checksum index must cover every release artifact exactly once.")
PY
(cd "$OUTPUT" && shasum -a 256 -c SHA256SUMS)
WORK="$(mktemp -d "${TMPDIR:-/tmp}/tablibrary-verify.XXXXXX")"
MOUNTED=false
cleanup() {
  if $MOUNTED; then hdiutil detach -quiet "$WORK/mount"; fi
  rm -rf "$WORK"
}
trap cleanup EXIT
mkdir "$WORK/cli" "$WORK/extension" "$WORK/mount"
tar -xzf "$TAR" -C "$WORK/cli"
unzip -q "$ZIP" -d "$WORK/extension"
python3 - "$WORK/extension/manifest.json" "$EXT_VERSION" <<'PY'
import json, sys
with open(sys.argv[1]) as source:
    manifest = json.load(source)
if "key" in manifest or manifest["version"] != sys.argv[2]:
    raise SystemExit("Invalid store manifest: key present or version mismatch.")
PY
verify_binary() {
  local binary="$1" arch minimum
  for arch in arm64 x86_64; do
    lipo "$binary" -verify_arch "$arch"
    minimum="$(otool -arch "$arch" -l "$binary" | awk '
      $1 == "cmd" && $2 == "LC_BUILD_VERSION" { build = 1 }
      build && $1 == "minos" { minimum = $2; build = 0 }
      END { print minimum }
    ')"
    if [[ "$minimum" != 13.0 ]]; then
      echo "Unexpected minimum macOS version for $arch: $minimum ($binary)" >&2; exit 1
    fi
  done
  codesign --verify --strict "$binary"
}
verify_binary "$WORK/cli/tablibrary"
if [[ "$("$WORK/cli/tablibrary" --version)" != "tablibrary $VERSION" ]]; then
  echo "CLI version does not match the release version." >&2; exit 1
fi
cmp "$ROOT/LICENSE" "$WORK/cli/LICENSE"
cmp "$OUTPUT/THIRD-PARTY-NOTICES.md" "$WORK/cli/THIRD-PARTY-NOTICES.md"
hdiutil verify -quiet "$DMG"
hdiutil attach -quiet -readonly -nobrowse -mountpoint "$WORK/mount" "$DMG"
MOUNTED=true
APP="$WORK/mount/TabLibrary.app"
verify_binary "$APP/Contents/MacOS/tablibrary"
codesign --verify --deep --strict "$APP"
if [[ "$(plutil -extract CFBundleIdentifier raw -o - "$APP/Contents/Info.plist")" != com.nuewlabs.tablibrary ||
      "$(plutil -extract CFBundleShortVersionString raw -o - "$APP/Contents/Info.plist")" != "$VERSION" ]]; then
  echo "App identifier or version does not match the release." >&2; exit 1
fi
if [[ "$(readlink "$WORK/mount/Applications")" != /Applications ||
      ! -s "$APP/Contents/Resources/AppIcon.icns" ]]; then
  echo "Missing app icon or Applications shortcut." >&2; exit 1
fi
for destination in "$WORK/mount" "$APP/Contents/Resources"; do
  cmp "$ROOT/LICENSE" "$destination/LICENSE"
  cmp "$OUTPUT/THIRD-PARTY-NOTICES.md" "$destination/THIRD-PARTY-NOTICES.md"
done
if $SIGNED; then
  for code in "$APP" "$WORK/cli/tablibrary"; do
    details="$(codesign -d --verbose=4 "$code" 2>&1)"
    if ! printf '%s\n' "$details" | grep -q 'Authority=Developer ID Application:' ||
       ! printf '%s\n' "$details" | grep -q 'flags=.*runtime'; then
      echo "Missing Developer ID signature or Hardened Runtime: $code" >&2; exit 1
    fi
    spctl --assess --type execute --verbose=2 "$code"
  done
  codesign --verify --strict "$DMG"
  spctl --assess --type open --context context:primary-signature --verbose=2 "$DMG"
  xcrun stapler validate "$APP"
  xcrun stapler validate "$DMG"
fi
echo "Verified macOS universal app, CLI, store ZIP, notices, and checksums."
