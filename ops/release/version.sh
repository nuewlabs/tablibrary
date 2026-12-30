#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Computes versions from the changes merged to main; see
# product/decisions/and.261229.computed-versions.md.
#
#   ops/release/version.sh app                  version a build at HEAD carries
#   ops/release/version.sh release              version to release HEAD as
#   ops/release/version.sh extension            extension version at HEAD
#   ops/release/version.sh check-release TAG    fail unless TAG is the next release
#   ops/release/version.sh check-title TITLE    fail unless TITLE has a change type
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/tablibrary-version.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
rustc --edition 2024 -o "$WORK/version" "$ROOT/apps/tablibrary/build/version_cli.rs"
"$WORK/version" "$ROOT" "$@"
