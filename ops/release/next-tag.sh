#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Prints the tag to release HEAD as, or fails when HEAD cannot be released. The
# release workflow runs it before building. It creates no tag: publishing the
# draft release does.
#
#   ops/release/next-tag.sh          the next minor version, or a patch when no
#                                    feature merged
#   ops/release/next-tag.sh 1.0.0    the next major version, typed by the owner
#
# Needs GITHUB_REPOSITORY, and gh signed in with write access, because GitHub
# hides drafts from everyone else.
set -euo pipefail

: "${GITHUB_REPOSITORY:?GitHub repository is required}"
cd "$(dirname "$0")/../.."
if [[ -n "${1:-}" ]]; then
  TAG="v$1"
  bash ops/release/version.sh check-release "$TAG" >&2
else
  TAG="v$(bash ops/release/version.sh release)"
fi
if git rev-parse --quiet --verify "refs/tags/$TAG" >/dev/null; then
  echo "$TAG is already released and nothing has merged since." >&2
  exit 1
fi
DRAFT="$(gh api --paginate "repos/$GITHUB_REPOSITORY/releases" \
  --jq ".[] | select(.tag_name == \"$TAG\") | .html_url")"
if [[ -n "$DRAFT" ]]; then
  echo "$TAG already has a draft. Publish it, or delete it to build again: $DRAFT" >&2
  exit 1
fi
echo "$TAG"
