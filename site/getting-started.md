---
layout: default
title: Get started
description: Install TabLibrary on macOS, connect the browser extension, and save your first pages.
permalink: /getting-started/
---

# Get started

Set up the local app or CLI, connect the Chromium extension, and import your
open tabs.
{: .content-lead}

**TabLibrary 0.3.0 is available for macOS.** Install the signed app or CLI
with Homebrew, or download them from
[GitHub Releases](https://github.com/nuewlabs/tablibrary/releases/tag/v0.3.0).
The Chrome Web Store listing is not available yet, so browser capture requires
manual extension installation using the CLI.
{: .release-note}

<nav class="page-jump" aria-labelledby="on-this-page">
  <p id="on-this-page">On this page</p>
  <ul>
    <li><a href="#macos-app">macOS app</a></li>
    <li><a href="#macos-cli">macOS CLI</a></li>
    <li><a href="#install-the-browser-extension">Browser extension</a></li>
    <li><a href="#connect-an-ai-assistant">AI assistant</a></li>
    <li><a href="#build-from-source">Build from source</a></li>
    <li><a href="#windows-and-linux">Windows &amp; Linux</a></li>
    <li><a href="#uninstall-and-local-data">Uninstall &amp; data</a></li>
  </ul>
</nav>

## macOS app

Install the signed app with Homebrew:

```sh
brew install --cask nuewlabs/tap/tablibrary
```

Or download the
[universal macOS DMG](https://github.com/nuewlabs/tablibrary/releases/download/v0.3.0/TabLibrary-0.3.0.dmg),
drag **TabLibrary** into **Applications**, and open it. The app starts the
local service and opens the dashboard.

The app and service run locally. The library is stored in
`~/Library/Application Support/TabLibrary/`.

## macOS CLI

Install the CLI through the
[NuewLabs Homebrew tap](https://github.com/nuewlabs/homebrew-tap):

```sh
brew install nuewlabs/tap/tablibrary
tablibrary service install
tablibrary open
```

Or download the
[universal CLI archive](https://github.com/nuewlabs/tablibrary/releases/download/v0.3.0/tablibrary-0.3.0-macos-universal.tar.gz)
and [SHA256SUMS](https://github.com/nuewlabs/tablibrary/releases/download/v0.3.0/SHA256SUMS)
from the release. Verify the archive checksum before extracting the
`tablibrary` binary to a directory on your `PATH`.

## Install the browser extension

The Chrome Web Store listing is not available yet. Install the CLI using either
method above, then stage the extension for Chrome, Edge, Brave, or Arc:

```sh
tablibrary extension install --browser chrome
```

Use `edge`, `brave`, or `arc` instead of `chrome` for those browsers. The
command opens the browser's extensions page, copies the extension folder path,
and prints the steps to load it in Developer mode. Switch to the profile you
want to connect, enable Developer mode, choose **Load unpacked**, and select
the copied folder. Click the TabLibrary extension icon and choose **Save
pages**. Repeat the setup for each browser profile you want to connect.

## Connect an AI assistant

For an MCP client that supports stdio servers, run:

```sh
tablibrary mcp --print-config
```

For an app-only install, run
`/Applications/TabLibrary.app/Contents/MacOS/tablibrary mcp --print-config`.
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

Prebuilt Windows and Linux binaries are not available in this release.

## Uninstall and local data

Uninstalling the service or removing the app does not delete your library. To
remove your data, delete `~/Library/Application Support/TabLibrary/` and
`~/Library/Logs/TabLibrary/` after uninstalling.
