---
layout: default
title: Get started
description: Install TabLibrary on macOS or Windows, connect the browser extension, and save your first pages.
permalink: /getting-started/
---

# Get started

Set up the local app or CLI, connect the Chromium extension, and import your
open tabs.
{: .content-lead}

**TabLibrary runs on macOS 13 or later and Windows 10 or 11.** Download it for
either from the
[latest GitHub release](https://github.com/nuewlabs/tablibrary/releases/latest).
On macOS, you can also install the signed app or CLI with Homebrew.
The browser extension is on the
[Chrome Web Store](https://chromewebstore.google.com/detail/tablibrary/ppmheabhkegcboehdbhmcdcjbinklkfo).
{: .release-note}

<nav class="page-jump" aria-labelledby="on-this-page">
  <p id="on-this-page">On this page</p>
  <ul>
    <li><a href="#macos-app">macOS app</a></li>
    <li><a href="#macos-cli">macOS CLI</a></li>
    <li><a href="#windows">Windows</a></li>
    <li><a href="#install-the-browser-extension">Browser extension</a></li>
    <li><a href="#connect-an-ai-assistant">AI assistant</a></li>
    <li><a href="#build-from-source">Build from source</a></li>
    <li><a href="#update">Update</a></li>
    <li><a href="#uninstall-and-local-data">Uninstall &amp; data</a></li>
  </ul>
</nav>

## macOS app

Install the signed app with Homebrew:

```sh
brew install --cask nuewlabs/tap/tablibrary
```

Or download the universal macOS DMG from the
[latest GitHub release](https://github.com/nuewlabs/tablibrary/releases/latest).
Drag **TabLibrary** into **Applications**, then open it. The app starts the local
service and opens the dashboard.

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

Or download the universal CLI archive and `SHA256SUMS` from the
[latest GitHub release](https://github.com/nuewlabs/tablibrary/releases/latest).
Verify the archive checksum before extracting the `tablibrary` binary to a
directory on your `PATH`.

## Windows

TabLibrary runs on 64-bit Windows 10 and 11. It needs no administrator rights.

**With winget**, once the package is listed:

```powershell
winget install NuewLabs.TabLibrary
```

Open a new terminal, then start the service and the dashboard:

```powershell
tablibrary service install
tablibrary open
```

**From the ZIP file**, download `tablibrary-<version>-windows-x64.zip` and
`SHA256SUMS` from the
[latest GitHub release](https://github.com/nuewlabs/tablibrary/releases/latest).
In the download folder, print the checksum and compare it with the line in
`SHA256SUMS`. Stop if they differ.

```powershell
Get-FileHash tablibrary-*-windows-x64.zip
```

Extract it to a permanent folder and start it from there:

```powershell
$dir = "$env:LOCALAPPDATA\Programs\TabLibrary"
Expand-Archive tablibrary-*-windows-x64.zip -DestinationPath $dir
& "$dir\tablibrary.exe" service install
& "$dir\tablibrary.exe" open
```

To type `tablibrary` without its full path, add that folder to your user
`Path` in **Edit environment variables for your account**, then open a new
terminal.

The Windows program is not code-signed yet, so Windows may show a warning the
first time it runs. Continue only if the checksum matched. Do not run it from a
temporary folder, because Microsoft Defender can block an unsigned program that
starts at sign-in from there.

The service is a Task Scheduler task named `TabLibrary` that starts when you
sign in. The library is stored in `%LOCALAPPDATA%\TabLibrary\`.

## Install the browser extension

Install TabLibrary using a method above, then add the extension from the
[Chrome Web Store](https://chromewebstore.google.com/detail/tablibrary/ppmheabhkegcboehdbhmcdcjbinklkfo)
in Chrome, Edge, Brave, or Arc. Click the TabLibrary extension icon and choose
**Save pages**. Repeat this in each browser profile you want to connect.

### Without the Chrome Web Store

Use the CLI to load the extension yourself:

```sh
tablibrary extension install --browser chrome
```

Use `edge`, `brave`, or `arc` instead of `chrome` for those browsers. The
command opens the browser's extensions page, copies the extension folder path,
and prints the steps to load it in Developer mode. Switch to the profile you
want to connect, enable Developer mode, choose **Load unpacked**, and select
the copied folder.

## Connect an AI assistant

Open **Commands** in TabLibrary and choose **Connect an AI app…**. Pick your
app, copy the setup, and paste it where the steps say. The screen shows when
the app has connected. For scripts, `tablibrary mcp --print-config` prints the
same setup.

By default, the assistant can search and suggest categories and tags for your
review. Direct writes require the explicit `--allow-writes` option.

See the [AI and MCP guide]({{ '/guide/' | relative_url }}) for client setup and
the copy-and-paste workflow.

## Build from source

Build from a checkout with Rust 1.89 or later, on macOS or Windows:

```sh
git clone https://github.com/nuewlabs/tablibrary.git
cd tablibrary
cargo install --path apps/tablibrary --locked
tablibrary service install
tablibrary open
```

On Windows, Rust also needs the Visual Studio C++ build tools, which
[rustup](https://rustup.rs) offers to install.

Linux is not supported yet.

## Update

On macOS, run `brew upgrade`, or replace the app in **Applications** and open it.

On Windows, stop the service first, because Windows cannot replace a program
that is running:

```powershell
tablibrary service stop
winget upgrade NuewLabs.TabLibrary
tablibrary service install
tablibrary extension update
```

If you used the ZIP file, extract the new one over the old folder with
`Expand-Archive -Force` in place of the `winget` line.

The browser updates an extension from the Chrome Web Store by itself. If you
loaded it with the CLI, click **Reload** on its card in the browser after
`extension update`.

`service stop` also closes the vault helper your browser runs, so the browser can
stay open. If it says the program is still in use, close AI apps connected to
TabLibrary and run it again.

## Uninstall and local data

Run `tablibrary service uninstall` before you remove the program. On Windows,
then run `winget uninstall NuewLabs.TabLibrary` or delete the folder you
extracted.

Uninstalling the service or removing the app does not delete your library and
vault. To remove your data after uninstalling, delete:

- macOS: `~/Library/Application Support/TabLibrary/` and
  `~/Library/Logs/TabLibrary/`
- Windows: `%LOCALAPPDATA%\TabLibrary\`
