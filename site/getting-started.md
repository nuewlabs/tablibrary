---
layout: default
title: Get started
description: Install TabLibrary on macOS, connect the browser extension, and save your first pages.
permalink: /getting-started/
---

# Get started

TabLibrary is a local service, a browser dashboard, and a Chromium extension.
The signed macOS app, prebuilt CLI, and store listing are being prepared for the
first public release. The no-build steps below apply once those artifacts are
published.

## macOS app

When the first signed release is available, download `TabLibrary-<version>.dmg`
from [GitHub Releases](https://github.com/nuewlabs/tablibrary/releases/latest).
Then drag **TabLibrary** into **Applications**, open it, install the browser
extension when its store listing is available, and import your open tabs.

The app and service run locally. The library is stored in
`~/Library/Application Support/TabLibrary/`.

## macOS CLI (prebuilt)

The prebuilt CLI archive and Homebrew formula will be published with the first
macOS release. After publication, install through the NuewLabs tap:

```sh
brew install nuewlabs/tap/tablibrary
tablibrary service install
tablibrary open
```

Or download the universal macOS CLI archive from
[GitHub Releases](https://github.com/nuewlabs/tablibrary/releases/latest).
Verify the archive against the published `SHA256SUMS`, extract the `tablibrary`
binary, and place it in a directory on your `PATH`. Then run the commands above.

The CLI can install or stage the extension for Developer mode:

```sh
tablibrary extension install --browser chrome
```

The Chrome Web Store listing is not available yet. Until it is published,
developers can stage the unpacked extension from a public source checkout.

## Connect an AI assistant

For an MCP client that supports stdio servers, run:

```sh
tablibrary mcp --print-config
```

Add the printed entry to the MCP client configuration. By default, the assistant
can search and stage organization plans for your review. Direct writes require
the explicit `--allow-writes` option.

See the [AI and MCP guide]({{ '/guide/' | relative_url }}) for client setup and
the copy-and-paste workflow.

## Build from source

After the source repository is public, developers can build from a checkout with
Rust 1.89 or later:

```sh
git clone https://github.com/nuewlabs/tablibrary.git
cd tablibrary
cargo install --path apps/tablibrary --locked
tablibrary service install
```

## Windows and Linux

Prebuilt Windows and Linux binaries are not part of the macOS-first release.
Follow the repository for platform release updates.

## Uninstall and local data

Uninstalling the service or removing the app does not delete your library. To
remove your data, delete `~/Library/Application Support/TabLibrary/` and
`~/Library/Logs/TabLibrary/` after uninstalling.
