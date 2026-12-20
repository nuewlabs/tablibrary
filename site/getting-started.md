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

**Release status.** The signed macOS app, prebuilt CLI, and Chrome Web Store
listing are in preparation. The no-build steps apply once they are published.
{: .release-note}

<nav class="page-jump" aria-labelledby="on-this-page">
  <p id="on-this-page">On this page</p>
  <ul>
    <li><a href="#macos-app">macOS app</a></li>
    <li><a href="#macos-cli-prebuilt">macOS CLI</a></li>
    <li><a href="#connect-an-ai-assistant">AI assistant</a></li>
    <li><a href="#build-from-source">Build from source</a></li>
    <li><a href="#windows-and-linux">Windows &amp; Linux</a></li>
    <li><a href="#uninstall-and-local-data">Uninstall &amp; data</a></li>
  </ul>
</nav>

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
