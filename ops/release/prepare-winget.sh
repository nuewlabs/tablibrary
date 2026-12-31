#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Writes the winget manifests for a Windows release archive.
#
#   ops/release/prepare-winget.sh ARTIFACT_DIRECTORY OUTPUT_DIRECTORY
#
# Submit them to microsoft/winget-pkgs only after the release is public;
# see ops/runbook/release.md.
set -euo pipefail
if (($# != 2)); then echo "Usage: $0 ARTIFACT_DIRECTORY OUTPUT_DIRECTORY" >&2; exit 1; fi
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ARTIFACTS="$(cd "$1" && pwd)"
VERSION="$(bash "$ROOT/ops/release/version.sh" app)"
ZIP="tablibrary-$VERSION-windows-x64.zip"
# Hosted Windows runners have only sha256sum, and older macOS only shasum.
if command -v sha256sum >/dev/null; then SUM=(sha256sum); else SUM=(shasum -a 256); fi
(cd "$ARTIFACTS" && "${SUM[@]}" -c SHA256SUMS)
if ! grep -q "  $ZIP\$" "$ARTIFACTS/SHA256SUMS"; then
  echo "SHA256SUMS does not list $ZIP." >&2
  exit 1
fi
SHA="$("${SUM[@]}" "$ARTIFACTS/$ZIP" | awk '{print toupper($1)}')"
ID=NuewLabs.TabLibrary
REPO=https://github.com/nuewlabs/tablibrary
SITE=https://nuewlabs.github.io/tablibrary
SCHEMA=1.10.0
DIR="$2/manifests/n/NuewLabs/TabLibrary/$VERSION"
if [[ -e "$DIR" ]]; then
  echo "Generated manifests already exist. Choose a new output directory." >&2
  exit 1
fi
mkdir -p "$DIR"
header() {
  printf '# yaml-language-server: $schema=https://aka.ms/winget-manifest.%s.%s.schema.json\n\n' "$1" "$SCHEMA"
  printf 'PackageIdentifier: %s\nPackageVersion: %s\n' "$ID" "$VERSION"
}
{
  header version
  cat <<EOF
DefaultLocale: en-US
ManifestType: version
ManifestVersion: $SCHEMA
EOF
} > "$DIR/$ID.yaml"
{
  header installer
  cat <<EOF
InstallerType: zip
NestedInstallerType: portable
NestedInstallerFiles:
- RelativeFilePath: tablibrary.exe
  PortableCommandAlias: tablibrary
Commands:
- tablibrary
Installers:
- Architecture: x64
  InstallerUrl: $REPO/releases/download/v$VERSION/$ZIP
  InstallerSha256: $SHA
ManifestType: installer
ManifestVersion: $SCHEMA
EOF
} > "$DIR/$ID.installer.yaml"
{
  header defaultLocale
  cat <<EOF
PackageLocale: en-US
Publisher: NuewLabs
PublisherUrl: https://github.com/nuewlabs
PublisherSupportUrl: $SITE/support/
PrivacyUrl: $SITE/privacy/
PackageName: TabLibrary
PackageUrl: $SITE/
License: AGPL-3.0-only
LicenseUrl: $REPO/blob/v$VERSION/LICENSE
ShortDescription: Private browsing memory for you and your AI agents
Description: >-
  TabLibrary keeps the pages you save, across browsers and profiles, in a
  library on your own computer. Search them, organize them with an AI
  assistant, and keep their logins in an encrypted local vault. No account,
  cloud sync, or telemetry.
Tags:
- bookmarks
- browser
- local-first
- mcp
- password-manager
- tabs
ReleaseNotesUrl: $REPO/releases/tag/v$VERSION
InstallationNotes: Run "tablibrary service install" to start TabLibrary at sign-in, then "tablibrary open".
ManifestType: defaultLocale
ManifestVersion: $SCHEMA
EOF
} > "$DIR/$ID.locale.en-US.yaml"
echo "winget manifests: $DIR. Submit them only after the release is public."
