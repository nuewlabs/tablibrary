#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail

: "${GITHUB_REPOSITORY:?GitHub repository is required}"
: "${GITHUB_SHA:?Tagged commit SHA is required}"

result="$(gh api --method GET \
  "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs" \
  -f branch=main -f event=push -f "head_sha=$GITHUB_SHA" -F per_page=1 \
  --jq '.workflow_runs[0] | .conclusion // .status // "not found"')"

if [[ "$result" != success ]]; then
  printf 'The tagged commit %s needs a successful main CI run (latest: %s). Wait for CI to pass, then rerun the release workflow.\n' \
    "$GITHUB_SHA" "$result" >&2
  exit 1
fi

printf 'Main CI passed for tagged commit %s.\n' "$GITHUB_SHA"
