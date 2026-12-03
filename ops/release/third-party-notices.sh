#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Writes the third-party license notices that ship with every release.
#
#   ops/release/third-party-notices.sh [OUTPUT]
#
# OUTPUT defaults to dist/THIRD-PARTY-NOTICES.md. Needs cargo-about from
# mise.toml (`mise install`).
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
OUTPUT="${1:-$ROOT/dist/THIRD-PARTY-NOTICES.md}"
readonly ROOT OUTPUT

mkdir -p "$(dirname "$OUTPUT")"
cd "$ROOT/apps/tablibrary"
cargo about generate --fail --locked --output-file "$OUTPUT" about.hbs
echo "wrote $OUTPUT"
