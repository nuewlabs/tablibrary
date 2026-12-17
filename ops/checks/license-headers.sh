#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Fails when a source file lacks its SPDX license header in the first lines.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

readonly HEADER_LINES=5
missing=()
while IFS= read -r file; do
  if ! head -n "$HEADER_LINES" "$file" | grep -q "SPDX-License-Identifier: AGPL-3.0-only"; then
    missing+=("$file")
  fi
done < <(git ls-files --cached --others --exclude-standard -- \
  '*.rs' '*.js' '*.css' '*.html' '*.sh' '*.ps1')

if (( ${#missing[@]} )); then
  echo "Missing SPDX header (see CONTRIBUTING.md):" >&2
  printf '  %s\n' "${missing[@]}" >&2
  exit 1
fi
echo "license headers: ok"
