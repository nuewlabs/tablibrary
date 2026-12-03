#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Fails when the pre-rename product name appears outside its allowed places.
#
# Allowed: Implemented decision records (they describe their own time), this
# check, dashboard localStorage keys (renaming them would drop saved browser
# settings), and the index title of an Implemented record.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

hits="$(
  git grep -n -I --untracked -e 'tab-library' -e 'Tab Library' -- \
    ':!product/decisions/and.261123.*' \
    ':!product/decisions/and.261124.*' \
    ':!product/decisions/and.261126.*' \
    ':!ops/checks/name-check.sh' |
    grep -v \
      -e '"tab-library-view-prefs"' \
      -e '"tab-library-extension-id"' \
      -e '"tab-library-org-note:"' \
      -e '^product/decisions/README\.md:[0-9]*:| \[and\.261124\.mcp-server\.md\]' ||
    true
)"

if [[ -n "$hits" ]]; then
  echo "Old product name found; use TabLibrary or tablibrary:" >&2
  echo "$hits" >&2
  exit 1
fi
echo "name check: ok"
