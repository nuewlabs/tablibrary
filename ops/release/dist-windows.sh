#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Builds the Windows release archive. Run it in Git Bash on Windows.
#
#   ops/release/dist-windows.sh [--output EMPTY_DIRECTORY]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
MANIFEST="$ROOT/apps/tablibrary/Cargo.toml"
TARGET=x86_64-pc-windows-msvc
OUTPUT="$ROOT/dist"
while (($#)); do
  case "$1" in
    --output)
      if (($# < 2)); then echo "--output requires a directory." >&2; exit 1; fi
      OUTPUT="$2"; shift ;;
    --help)
      echo "Usage: $0 [--output EMPTY_DIRECTORY]"
      exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
  shift
done
case "$(uname -s)" in
  MINGW* | MSYS*) ;;
  *) echo "Windows release packaging requires Git Bash on Windows." >&2; exit 1 ;;
esac
for tool in git cargo rustc cargo-deny cargo-about pwsh sha256sum cygpath; do
  command -v "$tool" >/dev/null || { echo "Missing tool: $tool" >&2; exit 1; }
done
VERSION="$(bash "$ROOT/ops/release/version.sh" app)"
if [[ -n "${RELEASE_TAG:-}" && "$RELEASE_TAG" != "v$VERSION" ]]; then
  echo "Tag $RELEASE_TAG does not match this commit's version v$VERSION; fetch tags and check out the tag." >&2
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
PAYLOAD="$WORK/payload"
mkdir -p "$PAYLOAD" "$WORK/check" "$WORK/target"

(cd "$ROOT/apps/tablibrary" && cargo deny --locked check advisories licenses bans sources)
bash "$ROOT/ops/release/third-party-notices.sh" "$PAYLOAD/THIRD-PARTY-NOTICES.md"
# A static C runtime lets the program start on a PC that has never had the
# Visual C++ redistributable installed.
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/apps/tablibrary/target}"
CARGO_TARGET_DIR="$TARGET_DIR" RUSTFLAGS="-C target-feature=+crt-static" \
  cargo build --locked --release --manifest-path "$MANIFEST" --target "$TARGET"
cp "$TARGET_DIR/$TARGET/release/tablibrary.exe" "$ROOT/LICENSE" "$PAYLOAD/"

ZIP="tablibrary-$VERSION-windows-x64.zip"
FROM="$(cygpath -w "$PAYLOAD")" TO="$(cygpath -w "$WORK")\\$ZIP" CHECK="$(cygpath -w "$WORK/check")" \
  pwsh -NoProfile -NonInteractive -Command '
    $ErrorActionPreference = "Stop"
    Compress-Archive -Path (Join-Path $env:FROM "*") -DestinationPath $env:TO
    Expand-Archive -Path $env:TO -DestinationPath $env:CHECK'

for file in tablibrary.exe LICENSE THIRD-PARTY-NOTICES.md; do
  cmp "$PAYLOAD/$file" "$WORK/check/$file"
done
if [[ "$("$WORK/check/tablibrary.exe" --version | tr -d '\r')" != "tablibrary $VERSION" ]]; then
  echo "The program's version does not match the release version." >&2
  exit 1
fi
if grep -aqiE 'vcruntime[0-9_]*\.dll|msvcp[0-9_]*\.dll' "$WORK/check/tablibrary.exe"; then
  echo "The program needs the Visual C++ redistributable; build it with a static C runtime." >&2
  exit 1
fi
cp "$WORK/$ZIP" "$OUTPUT/"
(cd "$OUTPUT" && sha256sum --text "$ZIP" > SHA256SUMS && sha256sum -c SHA256SUMS)
echo "Windows release artifacts: $OUTPUT (not code-signed)"
