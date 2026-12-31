#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CERT_DIR="${CERT_DIR:-$HOME/.nuewlabs/cert}"
REPO="${REPO:-nuewlabs/tablibrary}"
ENVIRONMENT="${ENVIRONMENT:-macos-release}"
NOTARY_PROFILE="${NOTARY_PROFILE:-tablibrary-release}"

usage() {
  cat <<EOF
Usage: $0 check | notary-profile | build OUTPUT_DIR | github

Reads Apple signing files from CERT_DIR (default: ~/.nuewlabs/cert):
  *.p12               Developer ID Application certificate with private key
  AuthKey_<KEY_ID>.p8 App Store Connect API key for notarization
  release.env         NOTARY_ISSUER_ID=<issuer UUID>
                      SIGNING_IDENTITY=<optional; detected from the keychain>

  check           Validate the folder, permissions, and derived values.
  notary-profile  Store the API key as notarytool profile '$NOTARY_PROFILE'.
  build DIR       Build, sign, and notarize release artifacts into DIR.
  github          Configure the '$ENVIRONMENT' environment and secrets on $REPO.
EOF
}

fail() {
  echo "$*" >&2
  exit 1
}

mode_of() {
  # GNU form first: GNU stat reads -f as "file system" and prints that too.
  stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"
}

require_private() {
  local mode
  mode="$(mode_of "$1")"
  if (((8#$mode & 8#077) != 0)); then
    fail "$1 is accessible to other users (mode $mode). Run: chmod 700 '$CERT_DIR' && chmod 600 '$CERT_DIR'/*"
  fi
}

single_match() {
  local label="$1"
  shift
  local matches=()
  local path
  for path in "$@"; do
    [[ -f "$path" ]] && matches+=("$path")
  done
  ((${#matches[@]} == 1)) || fail "Expected one $label in $CERT_DIR; found ${#matches[@]}."
  printf '%s\n' "${matches[0]}"
}

config_value() {
  local key="$1"
  [[ -f "$CERT_DIR/release.env" ]] || return 0
  sed -n "s/^${key}=//p" "$CERT_DIR/release.env" | tail -n 1 |
    sed -e "s/^[\"']//" -e "s/[\"']$//"
}

load() {
  [[ -d "$CERT_DIR" ]] || fail "Signing folder not found: $CERT_DIR"
  require_private "$CERT_DIR"
  P12="$(single_match "certificate (*.p12)" "$CERT_DIR"/*.p12)"
  P8="$(single_match "API key (AuthKey_*.p8)" "$CERT_DIR"/AuthKey_*.p8)"
  local file
  for file in "$CERT_DIR"/*; do
    [[ -f "$file" ]] && require_private "$file"
  done

  NOTARY_KEY_ID="$(basename "$P8" .p8)"
  NOTARY_KEY_ID="${NOTARY_KEY_ID#AuthKey_}"
  [[ "$NOTARY_KEY_ID" =~ ^[A-Z0-9]{10}$ ]] ||
    fail "API key file name must be AuthKey_<10-character key ID>.p8: $(basename "$P8")"

  NOTARY_ISSUER_ID="$(config_value NOTARY_ISSUER_ID)"
  [[ "$NOTARY_ISSUER_ID" =~ ^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$ ]] ||
    fail "Set NOTARY_ISSUER_ID=<issuer UUID> in $CERT_DIR/release.env."

  SIGNING_IDENTITY="$(config_value SIGNING_IDENTITY)"
  if [[ -z "$SIGNING_IDENTITY" ]]; then
    local identities
    identities="$(security find-identity -v -p codesigning 2>/dev/null |
      sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | sort -u)"
    (($(printf '%s' "$identities" | grep -c '^') == 1)) ||
      fail "Found no single Developer ID Application identity in the keychain. Set SIGNING_IDENTITY in $CERT_DIR/release.env."
    SIGNING_IDENTITY="$identities"
  fi
  [[ "$SIGNING_IDENTITY" == "Developer ID Application: "* ]] ||
    fail "SIGNING_IDENTITY must start with 'Developer ID Application: '."
}

summary() {
  echo "Signing folder:    $CERT_DIR"
  echo "Certificate:       $(basename "$P12")"
  echo "Signing identity:  $SIGNING_IDENTITY"
  echo "Notary key ID:     $NOTARY_KEY_ID"
  echo "Notary issuer ID:  $NOTARY_ISSUER_ID"
}

set_secret() {
  gh secret set "$1" --repo "$REPO" --env "$ENVIRONMENT" "${@:2}"
}

ensure_policy() {
  local type="$1" name="$2"
  if ! printf '%s\n' "$POLICIES" | grep -Fxq "$type:$name"; then
    gh api -X POST "repos/$REPO/environments/$ENVIRONMENT/deployment-branch-policies" \
      -f name="$name" -f type="$type" >/dev/null
  fi
}

configure_github() {
  local reviewer
  reviewer="$(gh api user --jq .id)"
  gh api -X PUT "repos/$REPO/environments/$ENVIRONMENT" --input - >/dev/null <<EOF
{
  "reviewers": [{ "type": "User", "id": $reviewer }],
  "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true }
}
EOF
  POLICIES="$(gh api "repos/$REPO/environments/$ENVIRONMENT/deployment-branch-policies" \
    --jq '.branch_policies[] | "\(.type):\(.name)"')"
  ensure_policy tag 'v*'
  ensure_policy branch main

  base64 <"$P12" | tr -d '\n' | set_secret MACOS_CERTIFICATE_P12_BASE64
  base64 <"$P8" | tr -d '\n' | set_secret MACOS_NOTARY_KEY_P8_BASE64
  set_secret MACOS_SIGNING_IDENTITY --body "$SIGNING_IDENTITY"
  set_secret MACOS_NOTARY_KEY_ID --body "$NOTARY_KEY_ID"
  set_secret MACOS_NOTARY_ISSUER_ID --body "$NOTARY_ISSUER_ID"
  echo "Enter the .p12 export password for MACOS_CERTIFICATE_PASSWORD."
  set_secret MACOS_CERTIFICATE_PASSWORD
  gh secret list --repo "$REPO" --env "$ENVIRONMENT"
}

case "${1:-}" in
  check)
    load
    summary
    ;;
  notary-profile)
    load
    xcrun notarytool store-credentials "$NOTARY_PROFILE" \
      --key "$P8" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER_ID"
    ;;
  build)
    (($# == 2)) || fail "build requires an empty output directory."
    load
    SIGNING_IDENTITY="$SIGNING_IDENTITY" NOTARY_PROFILE="$NOTARY_PROFILE" \
      bash "$ROOT/ops/release/dist-macos.sh" --sign --notarize --output "$2"
    ;;
  github)
    load
    summary
    configure_github
    ;;
  -h | --help)
    usage
    ;;
  *)
    usage >&2
    exit 1
    ;;
esac
