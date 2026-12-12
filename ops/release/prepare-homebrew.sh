#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail
if (($# != 2)); then echo "Usage: $0 ARTIFACT_DIRECTORY OUTPUT_DIRECTORY" >&2; exit 1; fi
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ARTIFACTS="$(cd "$1" && pwd)"
OUTPUT="$2"
VERSION="$(cargo read-manifest --manifest-path "$ROOT/apps/tablibrary/Cargo.toml" | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])')"
(cd "$ARTIFACTS" && shasum -a 256 -c SHA256SUMS)
TAR="tablibrary-$VERSION-macos-universal.tar.gz"
DMG="TabLibrary-$VERSION.dmg"
TAR_SHA="$(shasum -a 256 "$ARTIFACTS/$TAR" | awk '{print $1}')"
DMG_SHA="$(shasum -a 256 "$ARTIFACTS/$DMG" | awk '{print $1}')"
if [[ -e "$OUTPUT/Formula/tablibrary.rb" || -e "$OUTPUT/Casks/tablibrary.rb" ]]; then
  echo "Generated tap files already exist. Choose a new output directory." >&2
  exit 1
fi
mkdir -p "$OUTPUT/Formula" "$OUTPUT/Casks"
cat > "$OUTPUT/Formula/tablibrary.rb" <<EOF
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
class Tablibrary < Formula
  desc "Private browsing memory for you and your AI agents"
  homepage "https://nuewlabs.github.io/tablibrary/"
  url "https://github.com/nuewlabs/tablibrary/releases/download/v$VERSION/$TAR"
  sha256 "$TAR_SHA"
  license "AGPL-3.0-only"
  depends_on macos: :ventura

  def install
    bin.install "tablibrary"
    doc.install "THIRD-PARTY-NOTICES.md"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/tablibrary --version")
  end
end
EOF
cat > "$OUTPUT/Casks/tablibrary.rb" <<EOF
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
cask "tablibrary" do
  version "$VERSION"
  sha256 "$DMG_SHA"
  url "https://github.com/nuewlabs/tablibrary/releases/download/v#{version}/TabLibrary-#{version}.dmg"
  name "TabLibrary"
  desc "Private browsing memory for you and your AI agents"
  homepage "https://nuewlabs.github.io/tablibrary/"
  depends_on macos: ">= :ventura"
  app "TabLibrary.app"
end
EOF
echo "Homebrew proposal: $OUTPUT. Publish only after the signed release is public."
