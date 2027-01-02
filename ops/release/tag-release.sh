#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Tags the current origin/main commit with the next release version and pushes
# the tag,
# which starts the signed release workflow.
#
#   ops/release/tag-release.sh            release the next minor version, or a patch
#                                         when no feature merged
#   ops/release/tag-release.sh --major    release the next major version, after
#                                         you type it to confirm
set -euo pipefail

cd "$(dirname "$0")/../.."
MAJOR=false
case "$*" in
  "") ;;
  --major) MAJOR=true ;;
  *) echo "Usage: $0 [--major]" >&2; exit 1 ;;
esac

git fetch --quiet --tags origin main
if [[ "$(git rev-parse HEAD)" != "$(git rev-parse refs/remotes/origin/main)" ]]; then
  echo "Check out the current origin/main commit before tagging a release." >&2
  exit 1
fi
# A pushed tag cannot be moved or deleted, so check before tagging.
GITHUB_REPOSITORY="$(gh repo view --json nameWithOwner --jq .nameWithOwner)" \
  GITHUB_SHA="$(git rev-parse HEAD)" bash ops/release/check-release-ci.sh

VERSION="$(bash ops/release/version.sh release)"
if $MAJOR; then
  NEXT="$((${VERSION%%.*} + 1)).0.0"
  echo "The merged changes would release $VERSION. A major release makes this commit $NEXT." >&2
  ANSWER=""
  read -r -p "Type $NEXT to continue: " ANSWER || true
  if [[ "$ANSWER" != "$NEXT" ]]; then
    echo "Major release cancelled." >&2
    exit 1
  fi
  VERSION="$NEXT"
fi
TAG="v$VERSION"
if git rev-parse --quiet --verify "refs/tags/$TAG" >/dev/null; then
  echo "$TAG is already tagged and nothing has merged since." >&2
  exit 1
fi

git tag -a "$TAG" -m "TabLibrary $VERSION"
if ! git push origin "refs/tags/$TAG"; then
  git tag -d "$TAG" >/dev/null
  echo "Could not push $TAG; removed the local tag." >&2
  exit 1
fi
echo "Pushed $TAG. Approve the macos-release environment to build it."
