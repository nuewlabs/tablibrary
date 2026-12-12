#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SOURCE="$ROOT/apps/browser-extension/extension"
VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$SOURCE/manifest.json")"
OUTPUT="${1:-$ROOT/dist/tablibrary-extension-$VERSION.zip}"
mkdir -p "$(dirname "$OUTPUT")"
OUTPUT="$(cd "$(dirname "$OUTPUT")" && pwd)/$(basename "$OUTPUT")"
if [[ -e "$OUTPUT" ]]; then
  echo "Output already exists: $OUTPUT. Choose a new path." >&2
  exit 1
fi
WORK="$(mktemp -d "${TMPDIR:-/tmp}/tablibrary-extension.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
STAGE="$WORK/extension"
mkdir -p "$STAGE/icons"
for name in manifest.json config.js background.js autofill.js vault-bridge.js \
  content-monitor.js popup.html popup.css popup.js \
  icons/icon-16.png icons/icon-32.png icons/icon-48.png icons/icon-128.png; do
  cp "$SOURCE/$name" "$STAGE/$name"
done
python3 - "$STAGE/manifest.json" <<'PY'
import json, sys
path = sys.argv[1]
with open(path) as source:
    manifest = json.load(source)
manifest.pop("key", None)
with open(path, "w") as output:
    json.dump(manifest, output, indent=2)
    output.write("\n")
PY
cp "$ROOT/LICENSE" "$STAGE/LICENSE"
(cd "$STAGE" && zip -X -q -r "$WORK/package.zip" .)
mv "$WORK/package.zip" "$OUTPUT"
echo "Store package: $OUTPUT (version $VERSION; unpacked key omitted)"
