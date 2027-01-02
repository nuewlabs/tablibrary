#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Fails unless the full CI run, started by hand on main, passed for this commit.
# Pull requests skip the platforms they cannot affect, and merging runs nothing.
set -euo pipefail

: "${GITHUB_REPOSITORY:?GitHub repository is required}"
: "${GITHUB_SHA:?Tagged commit SHA is required}"

result="$(gh api --method GET \
  "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs" \
  -f branch=main -f event=workflow_dispatch -f "head_sha=$GITHUB_SHA" -F per_page=1 \
  --jq '.workflow_runs[0] | .conclusion // .status // "not found"')"

if [[ "$result" != success ]]; then
  printf 'Commit %s needs a successful full CI run on main (latest: %s). Start one with "gh workflow run ci.yml --ref main", wait for it to pass, then try again.\n' \
    "$GITHUB_SHA" "$result" >&2
  exit 1
fi

printf 'The full CI run passed for commit %s.\n' "$GITHUB_SHA"
