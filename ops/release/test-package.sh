#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Runs the browser tests against the program inside a built package, so the
# tested program is the one people download. Uses the CLI archive on macOS and
# the ZIP on Windows. Set TABLIBRARY_CHROMIUM to Chrome for Testing.
#
#   ops/release/test-package.sh ARTIFACT_DIRECTORY
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
if (($# != 1)); then echo "Usage: $0 ARTIFACT_DIRECTORY" >&2; exit 1; fi
ARTIFACTS="$(cd "$1" && pwd)"
VERSION="$(bash "$ROOT/ops/release/version.sh" app)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/tablibrary-package.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

case "$(uname -s)" in
  Darwin)
    tar -xzf "$ARTIFACTS/tablibrary-$VERSION-macos-universal.tar.gz" -C "$WORK"
    PROGRAM="$WORK/tablibrary"
    ALLOW_RUN=--allow-run=/bin/bash ;;
  MINGW* | MSYS*)
    # Git Bash on hosted runners has no unzip.
    FROM="$(cygpath -w "$ARTIFACTS/tablibrary-$VERSION-windows-x64.zip")" TO="$(cygpath -w "$WORK")" \
      pwsh -NoProfile -NonInteractive -Command '
        $ErrorActionPreference = "Stop"
        Expand-Archive -Path $env:FROM -DestinationPath $env:TO'
    PROGRAM="$(cygpath -w "$WORK/tablibrary.exe")"
    ALLOW_RUN=--allow-run ;;
  *) echo "Package tests require macOS or Git Bash on Windows." >&2; exit 1 ;;
esac

cd "$ROOT"
TABLIBRARY_TEST_PROGRAM="$PROGRAM" deno test --allow-read --allow-write \
  --allow-net=127.0.0.1 "$ALLOW_RUN" --allow-env \
  apps/tablibrary/tests/e2e_notes_and_login_test.js
echo "The browser tests passed against the packaged program, version $VERSION."
