# TabLibrary Browser Extension

A lightweight Manifest V3 companion extension for Chromium browsers (Google
Chrome, Microsoft Edge, Brave, Arc, Vivaldi) supporting the local
[TabLibrary](../tablibrary/README.md) dashboard.

## Features

- **Open TabLibrary:** Focuses an existing local TabLibrary tab in the current
  browser profile (raising its window) or opens a new one.
- **Save this page…:** Opens TabLibrary's page dialog pre-filled with the
  active tab's title and URL (`?add=1&url=...&title=...`). A page already in
  the library opens as an update instead of a new copy.
- **Save open pages…:** Reads open tabs and tab groups across accessible
  windows in the current profile and launches TabLibrary with automatic
  extension connection (`?import=chrome&ext=<id>`). Already-saved pages are
  updated rather than copied.
- **Open category / workspace in browser:** Lets the TabLibrary dashboard open
  a saved category or workspace's HTTP(S) pages into a clean new window/tab
  group without web popup-blocker friction.
- **Export open pages as JSON…:** Preserves offline Save-As export to `chrome-tabs.json`
  (Schema v1, retaining duplicate URLs, tab groups, and pinned/incognito state).
- **Custom port & shortcuts:** Defaults to `config.js` (`8765`), supports
  changing the target port under **Settings** in the popup, and binds
  `Alt+Shift+L` to open the popup (plus customizable `open-library` and
  `save-current-tab` commands at `chrome://extensions/shortcuts`).

## Install via `tablibrary` Binary (Recommended)

`tablibrary` embeds the extension bundle and stages it into a permanent OS
directory (`~/Library/Application Support/TabLibrary/extension/` on macOS), so
moving or cleaning the git checkout never breaks loaded profiles:

```sh
./apps/tablibrary/target/release/tablibrary extension install --browser chrome
# Also supported: --browser edge | brave | arc, and --port <PORT>
```

The command extracts/updates the bundle, stamps `config.js` with your configured
port, copies the folder path to your clipboard, opens the browser's extensions
page, and prints the 3-step Load Unpacked guide:

1. Switch to the browser profile you want to connect.
2. Enable **Developer mode**, then click **Load unpacked**.
3. Press **Command-Shift-G**, paste the copied path (**Command-V**), press
   **Return**, and click **Open**.

After upgrading `tablibrary`, run `tablibrary extension update` (also run
automatically during `tablibrary service install`) and click Reload on the
extension card.

## Privacy & Permissions

- **Zero `host_permissions`:** Requests only `tabs`, `tabGroups`, `downloads`,
  `storage`, and `favicon` at install time.
- **Opt-in Local Vault (`optional_permissions`):** Choosing **Vault → Enable
  Local Vault** in the popup optionally requests `nativeMessaging`,
  `activeTab`, and `scripting` to communicate with the local
  `com.nuewlabs.tablibrary.vault` native broker and perform one-shot filling on
  the active HTTPS tab when you click **Fill**. Never requests `<all_urls>` or
  persistent website access, never auto-submits forms, and never accepts vault
  messages from `externally_connectable`.
- **Site icons from the local cache:** Live snapshots include one icon per
  site, read from the browser's own favicon cache (`_favicon`). No site or icon
  service is contacted. Requires Chrome 104 or later.
- **Loopback only:** External messages (`TAB_LIBRARY_SNAPSHOT`,
  `TAB_LIBRARY_SITE_ICONS`, `TAB_LIBRARY_OPEN_URLS`, `TAB_LIBRARY_OPEN_SET`)
  are accepted strictly from
  `http://localhost:<port>` and `http://127.0.0.1:<port>` (`/` or `/index.html`).
- **Deterministic unpacked ID:** `manifest.json` includes a public `"key"` so
  unpacked installs get the same 32-character ID (`knamkfagnbeolkffeiphkomdbkncoebe`)
  across profiles and machines. *(Omit `"key"` if packaging for store upload.)*
- To include incognito windows in snapshots, enable **Allow in incognito** in
  the extension's details.

## Tests

With Deno installed, run from the project root:

```sh
deno test --allow-read --allow-write --allow-run=/bin/bash --allow-env apps/browser-extension/tests
```

To test Local Vault autofill manually in Chrome against a local HTTPS mock login
server (standard, two-step, controlled, ambiguous 2-password, and HTTP
downgrade pages):

```sh
deno run --allow-read --allow-write --allow-net=127.0.0.1 --allow-run=/bin/bash \
  apps/tablibrary/tests/mock_login_server.js
```
