---
layout: default
title: Get started
description: Install TabLibrary on macOS, connect the browser extension, and save your first pages.
permalink: /getting-started/
---

# Get started

TabLibrary is a local service, a browser dashboard, and a Chromium extension.
Start with the macOS app or install the prebuilt CLI. You do not need to install
Rust or build TabLibrary from source.

## macOS app (recommended)

1. Download the latest signed `TabLibrary-<version>.dmg` from
   [GitHub Releases](https://github.com/nuewlabs/tablibrary/releases/latest).
2. Drag **TabLibrary** into **Applications**.
3. Open TabLibrary from Applications. It starts the local service and opens the
   dashboard in your browser.
4. Choose **Add the browser extension** and install TabLibrary from the Chrome
   Web Store.
5. Return to the dashboard and import your open tabs.

The app and service run locally. The library is stored in
`~/Library/Application Support/TabLibrary/`.

## macOS CLI (prebuilt, no Rust required)

Install the CLI through the NuewLabs Homebrew tap:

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

Store installation is the recommended path for people who do not want to use
Developer mode.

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

Developers can build from a checkout with Rust 1.89 or later:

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
