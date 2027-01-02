#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Applies the repository's merge and security settings and every ruleset in
# ops/github/rulesets/. Safe to rerun.
#
# Admins can merge a pull request without the review in main-review.json, because
# a sole maintainer cannot approve their own. Nobody can merge one without the
# checks in main.json, so update the live ruleset when renaming a required job.
#
#   ops/github/apply-repo-settings.sh [OWNER/REPO]
#
# Needs gh signed in as a repository admin. Branch protection and the
# public-only security features need a public repository or a paid plan;
# the script reports which settings it could not apply and exits 1.
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
RULESETS_DIR="$ROOT/ops/github/rulesets"
REPO="${1:-$(gh repo view --json nameWithOwner --jq .nameWithOwner)}"
readonly ROOT RULESETS_DIR REPO

not_applied=()

apply_merge_settings() {
  gh api --method PATCH "repos/$REPO" --silent \
    -F allow_squash_merge=true \
    -F allow_merge_commit=false \
    -F allow_rebase_merge=false \
    -F delete_branch_on_merge=true \
    -F allow_update_branch=true \
    -f squash_merge_commit_title=PR_TITLE \
    -f squash_merge_commit_message=PR_BODY
  echo "merge settings: squash only, branches deleted after merge"
}

enable_dependabot() {
  gh api --method PUT "repos/$REPO/vulnerability-alerts" --silent
  gh api --method PUT "repos/$REPO/automated-security-fixes" --silent
  echo "dependabot: alerts and security updates on"
}

enable_public_security_features() {
  if [[ "$(gh repo view "$REPO" --json visibility --jq .visibility)" != "PUBLIC" ]]; then
    not_applied+=("private vulnerability reporting and secret scanning (repository is private)")
    return
  fi
  gh api --method PUT "repos/$REPO/private-vulnerability-reporting" --silent
  gh api --method PATCH "repos/$REPO" --silent --input - <<'JSON'
{"security_and_analysis": {
  "secret_scanning": {"status": "enabled"},
  "secret_scanning_push_protection": {"status": "enabled"}
}}
JSON
  echo "security: private vulnerability reporting, secret scanning, push protection on"
}

apply_ruleset() {
  local file="$1" name existing_id
  name="$(jq -r .name "$file")"
  if ! existing_id="$(gh api "repos/$REPO/rulesets" \
    --jq ".[] | select(.name == \"$name\") | .id" 2>&1)"; then
    not_applied+=("ruleset \"$name\": $existing_id")
    return
  fi
  if [[ -n "$existing_id" ]]; then
    gh api --method PUT "repos/$REPO/rulesets/$existing_id" --silent --input "$file"
  else
    gh api --method POST "repos/$REPO/rulesets" --silent --input "$file"
  fi
  echo "ruleset \"$name\": applied"
}

apply_merge_settings
enable_dependabot
enable_public_security_features
for ruleset in "$RULESETS_DIR"/*.json; do
  apply_ruleset "$ruleset"
done

if (( ${#not_applied[@]} )); then
  echo "Not applied to $REPO:" >&2
  printf '  %s\n' "${not_applied[@]}" >&2
  exit 1
fi
