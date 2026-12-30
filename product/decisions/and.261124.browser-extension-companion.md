# Browser Extension Companion Architecture

- **ID:** `and.261124.browser-extension-companion`
- **Status:** Implemented *(Chromium MV3 + Rust CLI staging; Firefox/Safari and store packaging deferred)*
- **Date:** 2026-11-24
- **Scope:** `apps/browser-extension`, `apps/tab-library`

## 1. Context & Problem

With Tab Library running as an always-on standalone Rust daemon
([and.261124.local-runtime-architecture.md](./and.261124.local-runtime-architecture.md))
with single-tier Workspaces
([and.261123.single-tier-workspaces.md](./and.261123.single-tier-workspaces.md)),
`apps/chrome-tab-exporter` has five structural gaps:

1. **Wrong primary action:** Clicking the toolbar button triggers a Save-As JSON
   download rather than opening Tab Library, saving the current tab, or pulling
   open tabs into a workspace.
2. **Manual per-profile setup:** Every browser profile requires opening
   `chrome://extensions`, copying a 32-character extension ID, and pasting it
   into the dashboard.
3. **Repo-coupled install path:** `install.sh` points Chrome at the git
   checkout (`apps/chrome-tab-exporter/extension/`), so moving or cleaning the
   repo breaks loaded profiles.
4. **Hardcoded port `8765`:** If port `8765` is occupied on a machine, `config.json`
   / `--port` can move the server, but the extension only answers port `8765`.
5. **Read-only & Chrome-named:** Named `"Chrome Tabs to JSON"` with no toolbar
   icon and no way to open a saved category or workspace set back into the
   browser without web popup-blocker friction.

## 2. Goals & Non-Goals

### Goals
- Rename `apps/chrome-tab-exporter` to `apps/browser-extension` with a clean
  browser-agnostic structure supporting Chromium browsers now (Chrome, Edge,
  Brave, Arc, Vivaldi) and a clean path to Safari and Firefox later.
- Replace direct toolbar download with a compact **Companion Popup**:
  **Open Tab Library**, **Import open tabs…**, **Save current tab…**, and
  **Export JSON snapshot**, plus keyboard shortcuts via MV3 `"commands"`.
- Support **custom local ports** cleanly across both staged configuration and
  in-extension settings.
- Keep **zero `host_permissions`** (strictest privacy posture).
- Eliminate manual ID entry via **both** a deterministic unpacked `"key"` in
  `manifest.json` **and** `?import=chrome&ext=<id>` URL handoff.
- Support **Open category / workspace tabs in browser** (`TAB_LIBRARY_OPEN_SET`)
  from the Tab Library dashboard.
- Embed the extension inside the `tab-library` Rust binary (`tab-library extension
  install|update|path`) and retire `install.sh`.

### Non-Goals
- Silent force-installation or modifying browser policies / MDM settings.
- Native Messaging host registration (`NativeMessagingHosts`) when loopback HTTP +
  `externally_connectable` already works cleanly.
- Background writes to SQLite from the extension without user confirmation in
  Tab Library.
- Two-way live synchronization of open/closed browser tabs.

## 3. Accepted Design

### 3.1 Repository Structure & Multi-Browser Layout
Rename `apps/chrome-tab-exporter` → `apps/browser-extension`:

```text
apps/browser-extension/
├── extension/              # Chromium MV3 bundle (Chrome, Edge, Brave, Arc, Vivaldi)
│   ├── manifest.json       # MV3 manifest + deterministic public "key"
│   ├── config.js           # Default port (stamped by `tab-library extension`)
│   ├── background.js       # Service worker entry: starts the background service
│   ├── background-service.js # Snapshot, open-set, JSON export, commands
│   ├── vault-bridge.js     # Native vault host bridge and login capture
│   ├── autofill.js         # Origin policy and page-injected fill/detect
│   ├── popup.html / .css / .js
│   └── icons/              # 16, 32, 48, 128 PNG icons matching Tab Library
├── tests/                  # Deno unit tests for background & protocol
└── README.md
```

`startBackground({ chrome, fetch })` and `createVaultBridge({ chrome })` take
the browser APIs as arguments, so tests run each against its own in-memory
fake. Keeping pure protocol helpers and popup/background logic modular leaves
a clean path for future `firefox/` (Gecko MV3 `manifest.json`) and `safari/`
(macOS Safari Web Extension wrapper) targets sharing the same Schema v1 JSON
and message contract.

### 3.2 Custom Port Support
- `manifest.json` keeps `"externally_connectable": { "matches": ["http://localhost/*", "http://127.0.0.1/*"] }`.
- `extension/config.js` exports `DEFAULT_PORT = 8765`, which `tab-library
  extension install|update` stamps automatically from `--port` or `config.json`.
- A lightweight **Port** disclosure inside the popup footer lets users override
  the port in `chrome.storage.local` (requires `"storage"` permission).
- `background-service.js` validates `onMessageExternal` senders strictly against
  `http://localhost:<port>` and `http://127.0.0.1:<port>` (`/` or `/index.html`)
  using the effective configured port.

### 3.3 Permissions & Security Posture
- **Permissions:** `["tabs", "tabGroups", "downloads", "storage"]` with **zero
  `host_permissions`**.
- All library writes still happen strictly inside the Tab Library dashboard with
  its session `X-Library-Token`.
- `TAB_LIBRARY_OPEN_SET` validates sender origin/path, filters URLs strictly to
  `http:` / `https:`, caps batch size (max 50 tabs per request), and requires an
  explicit user click in Tab Library (with an in-UI confirmation prompt above 15
  tabs).

### 3.4 Toolbar Popup UX & Auto-Connect Flow
Clicking the toolbar icon opens a compact light/dark-adaptive popup:

1. **Open Tab Library** *(primary)* — Focuses an existing `http://localhost:<port>`
   tab in the current browser profile (and raises its window) or opens a new tab.
2. **Import open tabs…** — Opens/focuses
   `http://localhost:<port>/?import=chrome&ext=<chrome.runtime.id>`.
   - `app.js` validates `ext` (`^[a-p]{32}$`), requests `TAB_LIBRARY_SNAPSHOT`,
     persists the extension ID in that profile's `localStorage`, strips
     `import`/`ext` query params via `history.replaceState`, and opens the
     import picker immediately.
3. **Save current tab…** — Reads the active tab's title/URL and opens/focuses
   `http://localhost:<port>/?add=1&url=<encoded>&title=<encoded>`, pre-filling
   the Add Page dialog in the active workspace (and stripping query params once
   consumed).
4. **Export JSON snapshot** *(secondary)* — Triggers the existing `chrome-tabs.json`
   Save-As download for offline backups.
5. **Port setting** *(collapsible footer)* — Shows/edits target port (default
   from `config.js`, override stored in `chrome.storage.local`).
6. **Keyboard shortcuts (`manifest.json` `"commands"`):**
   - `_execute_action` (suggested `Alt+Shift+L`): opens the companion popup.
   - `fill-login` (suggested `Alt+Shift+F`): fills the active HTTPS page when
     exactly one login is an exact match for it. Every other case (locked
     vault, several matches, a same-site or linked login, no login form) opens
     the popup, so the shortcut never picks between logins, approves a new
     address, or submits. Browsers without `action.openPopup` get a `!` badge.
   - `open-library` and `save-current-tab` (unbound by default, customizable at
     `chrome://extensions/shortcuts`): handled in `background-service.js` via
     `chrome.commands.onCommand` to jump directly to Tab Library or pre-fill
     the Add Page dialog for the active tab.

### 3.5 Open Category / Workspace Tabs in Browser (`TAB_LIBRARY_OPEN_SET`)
- Tab Library exposes **Open in browser** on category cards, filtered category
  views, and workspace actions (for HTTP(S) pages).
- Sends `{ type: "TAB_LIBRARY_OPEN_SET", title, urls, newWindow, group }` via
  `chrome.runtime.sendMessage(extId, ...)`.
- `background-service.js` opens the validated `http:`/`https:` URLs cleanly via
  `chrome.tabs.create` / `chrome.windows.create` and—when `group: true` and
  `chrome.tabs.group` is supported—groups them into a named tab group without
  browser popup-blocker interference.

### 3.6 Deterministic Extension ID (`"key"` in `manifest.json`)
- Generate and embed an RSA-2048 SPKI public `"key"` in `manifest.json` so
  unpacked installations produce the **exact same 32-character extension ID**
  across every browser profile and machine.
- The dashboard (`ui/opening.js`) uses this deterministic ID as its default fallback when `localStorage`
  has no saved extension ID yet, while still honoring `?ext=` and manual edits.
- *(Note: `"key"` must be omitted if ever publishing to the Chrome Web Store,
  which assigns its own key upon upload.)*

### 3.7 Binary Embedding & Retiring `install.sh`
- Embed the Chromium `extension/` bundle inside the Rust `tab-library` binary.
- Extract/update files into an OS-standard permanent directory:
  `~/Library/Application Support/TabLibrary/extension/` (respecting
  `TAB_LIBRARY_HOME`).
- Add `tab-library extension` CLI subcommands:
  - `tab-library extension install [--browser chrome|edge|brave|arc] [--port PORT]`
    — Extracts/updates files, stamps `config.js`, copies the extension folder
    path to the clipboard (`pbcopy` on macOS), opens `chrome://extensions` (or
    the chosen browser's extensions page), and prints the 3-step Load Unpacked
    instructions.
  - `tab-library extension update [--port PORT]` — Refreshes staged files
    and the native messaging manifests of browsers already connected to this
    data folder's vault (also invoked automatically by
    `tab-library service install`).
  - `tab-library extension path` — Prints the staged extension folder path.
- Retire and remove `apps/chrome-tab-exporter/install.sh` and its wrapper test
  `install_test.js`.

## 4. Long-Term Multi-Browser Roadmap

- **Now (this sprint):** Chromium MV3 (`Chrome`, `Edge`, `Brave`, `Arc`,
  `Vivaldi`) via `apps/browser-extension/extension/`.
- **Future passes:**
  - **Firefox:** Gecko MV3 adapter (`manifest.firefox.json` / `browser.*` APIs)
    sharing the same popup, Schema v1 format, and protocol.
  - **Safari:** macOS Safari Web Extension wrapper (`xcrun safari-web-extension-converter`
    Xcode project) reusing the same web extension core.
  - **Store distribution:** Chrome Web Store & Microsoft Edge Add-ons listings
    (stripping the dev `"key"` from the store package) for zero-Developer-mode
    updates.

## 5. Consequences & Risks

- **Reload after binary updates:** Unpacked extensions do not auto-reload when
  files on disk update; users click Reload in `chrome://extensions` after a
  major extension upgrade until store distribution is added.
- **Public `"key"` maintenance:** Keep the matching private key out of the git
  repo; only the public SPKI key lives in `manifest.json`.
- **Popup-first action:** Users expecting a one-click JSON download from the
  toolbar now click the popup's **Export JSON snapshot** button (2 clicks
  instead of 1), trading one click on rare offline exports for everyday
  open/import/save speed.
