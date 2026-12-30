#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Sets the extension's next major version in manifest.json after you type it
# to confirm. The version applies from the merge of the pull request that
# carries the change.
#
#   ops/release/extension-major.sh
set -euo pipefail

cd "$(dirname "$0")/../.."
VERSION="$(bash ops/release/version.sh extension)"
NEXT="$((${VERSION%%.*} + 1)).0.0"
echo "The merged changes give extension $VERSION. A major release makes it $NEXT." >&2
ANSWER=""
read -r -p "Type $NEXT to continue: " ANSWER || true
if [[ "$ANSWER" != "$NEXT" ]]; then
  echo "Major release cancelled." >&2
  exit 1
fi
MANIFEST=apps/browser-extension/extension/manifest.json
UPDATED="$(sed -E "s/\"version\": \"[^\"]*\"/\"version\": \"$NEXT\"/" "$MANIFEST")"
printf '%s\n' "$UPDATED" > "$MANIFEST"
echo "Set extension $NEXT in manifest.json. Open a pull request with only this change."
