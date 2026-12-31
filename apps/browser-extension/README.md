# TabLibrary Browser Extension

A lightweight Manifest V3 companion extension for Chromium browsers (Google
Chrome, Microsoft Edge, Brave, Arc, Vivaldi) supporting the local
[TabLibrary](../tablibrary/README.md) dashboard.

## Features

- **Current page:** The popup centers on the active tab. It shows the page's
  notes (with **Copy**, **Add a note**, and inline **Edit note**), its logins, and
  its secure note once Local Vault is enabled. Logins offer **Fill**, copy, and
  edit; **+** adds a login for the page. For a saved page, **Open in
  TabLibrary** opens its page pane on the Page tab, and **Open notes in
  TabLibrary** opens it on the Notes tab. Regular notes use a lightweight
  Markdown editor with **Save** and **Cancel**, work while the vault is locked,
  and remain unencrypted. Saves preserve library history; conflicts leave the
  draft in the popup without overwriting another edit.
- **Fill shortcut (`Alt+Shift+F` / `⌥⇧F`):** Fills the active HTTPS page when exactly
  one login is approved for its address. Otherwise, such as when the vault is
  locked or several logins match, it opens the popup so you can choose. It
  never submits the form. Point at **Fill** in the popup to see the key.
- **Lock button:** The popup's header shows an open green lock while the vault
  is unlocked and a closed one while it is locked. Click it to lock or unlock.
- **Open TabLibrary:** Focuses an existing local TabLibrary tab in the current
  browser profile (raising its window) or opens a new one.
- **Save page:** Opens TabLibrary's page dialog pre-filled with the
  active tab's title and URL (`?add=1&url=...&title=...`). A page already in
  the library opens as an update instead of a new copy.
- **Save pages (N):** Reads open tabs and tab groups across accessible
  windows in the current profile and launches TabLibrary with automatic
  extension connection (`?import=chrome&ext=<id>`). Already-saved pages are
  updated rather than copied. Browser, extension, and file pages, and
  TabLibrary itself, start unchecked in the picker.
- **Open category / workspace in browser:** Lets the TabLibrary dashboard open
  a saved category or workspace's HTTP(S) pages into a clean new window/tab
  group without web popup-blocker friction.
- **Export as JSON:** Under **Settings**, preserves offline Save-As export to `chrome-tabs.json`
  (Schema v1, retaining duplicate URLs, tab groups, and pinned/incognito state).
- **Custom port & shortcuts:** Defaults to `config.js` (`8765`), supports
  changing the target port under **Settings** in the popup, and binds
  `Alt+Shift+L` / `⌥⇧L` to open the popup and `Alt+Shift+F` / `⌥⇧F` to fill a login (plus
  customizable `open-library` and `save-current-tab` commands). Change or set
  any of them at `chrome://extensions/shortcuts`; a browser leaves a shortcut
  unset when another extension already uses the key.

## Install from the Chrome Web Store (Recommended)

Add TabLibrary from the
[Chrome Web Store](https://chromewebstore.google.com/detail/tablibrary/ppmheabhkegcboehdbhmcdcjbinklkfo)
in each browser profile you want to connect. The browser keeps it up to date. It
connects to port `8765`; if TabLibrary uses another one, change **Port** under
**Settings** in the popup.

## Install via `tablibrary` Binary

`tablibrary` embeds the extension bundle and stages it into a permanent OS
directory (`~/Library/Application Support/TabLibrary/extension/` on macOS,
`%LOCALAPPDATA%\TabLibrary\extension\` on Windows), so moving or cleaning the
git checkout never breaks loaded profiles:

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
   **Return**, and click **Open**. On Windows, press **Ctrl+L**, paste the
   path (**Ctrl+V**), press **Enter**, and click **Select Folder**.

For Local Vault, `tablibrary vault install-host --browser <browser>` registers
the native messaging host. On Windows it writes the manifest to
`%LOCALAPPDATA%\TabLibrary\NativeMessagingHosts\` and points the browser's
`HKEY_CURRENT_USER\Software\…\NativeMessagingHosts` key at it.

After upgrading `tablibrary`, run `tablibrary extension update` (also run
automatically during `tablibrary service install`) and click Reload on the
extension card. Both also refresh the native messaging host of each browser
already registered for this data folder; they never register a new browser.

## Privacy & Permissions

- **Zero default `host_permissions`:** Requests only `tabs`, `tabGroups`,
  `downloads`, `storage`, `favicon`, and `activeTab` (zero install warning) at
  install time.
- **Opt-in Local Vault (`optional_permissions`):** Choosing **Enable Local
  Vault** in the popup optionally requests `nativeMessaging` and
  `scripting` to communicate with the local `com.nuewlabs.tablibrary.vault`
  native broker, inspect the active HTTPS tab on click (detecting login forms
  and typed credentials to offer saving), and perform one-shot filling when you
  click **Fill** or press the fill shortcut. When quick unlock is on in TabLibrary, the popup offers
  **Unlock with Touch ID** (macOS) or **Unlock with Windows Hello** (Windows).
  Never submits forms on its own (agent sign-in below submits only after a
  presence approval) and never accepts vault messages
  from `externally_connectable`.
- **Opt-in Auto-detect login forms (`optional_host_permissions: ["https://*/*"]`):**
  Off by default. Turning on **Settings → Detect sign-ins**
  registers a local-only `content-monitor.js` script on HTTPS sites so sign-in
  submits badge the toolbar icon (`SAVE`) and offer to save credentials locally.
- **Agent sign-in:** When an MCP agent calls `sign_in_to_page`, the app opens
  the page with a `#tablibrary-sign-in=<id>` marker. The extension follows that
  tab, asks the native host (which shows the Touch ID / Windows Hello prompt),
  then fills and submits the form and reports only success or failure. Needs
  the `https://*/*` access from **Detect sign-ins**.
- **Site icons from the local cache:** Live snapshots include one icon per
  site, read from the browser's own favicon cache (`_favicon`). No site or icon
  service is contacted. Requires Chrome 104 or later.
- **Loopback only:** External messages (`TAB_LIBRARY_SNAPSHOT`,
  `TAB_LIBRARY_SITE_ICONS`, `TAB_LIBRARY_OPEN_URLS`, `TAB_LIBRARY_OPEN_SET`)
  are accepted strictly from
  `http://localhost:<port>` and `http://127.0.0.1:<port>` (`/` or `/index.html`).
- **Deterministic unpacked ID:** `manifest.json` includes a public `"key"` so
  unpacked installs get the same 32-character ID (`ppmheabhkegcboehdbhmcdcjbinklkfo`)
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

On Windows, replace `--allow-run=/bin/bash` with `--allow-run`; the mock server
needs `openssl` on `PATH` or from Git for Windows.
