# Local Runtime Strategy & Standalone Architecture

- **ID:** `and.261124.local-runtime-architecture`
- **Status:** Implemented *(Phase 1 & Phase 2A; Extension auto-connect UX and Phase 3 cross-platform deferred)*
- **Date:** 2026-11-24
- **Scope:** `apps/tab-library`, `apps/chrome-tab-exporter`

## 1. Context & Problem

Today Tab Library runs via `./apps/tab-library/start.sh` in a foreground
terminal, writing `tab-library.db` into the git repository root. While ideal for
early prototyping, five daily-driver friction points emerge as usage expands
across a **Personal** workspace and multiple **Work / Client** Chrome profiles:

1. **Terminal-bound lifecycle:** Closing the terminal kills `localhost:8765`,
   breaking pinned tabs and saved workspace views across all browser profiles.
2. **Live data coupled to the git checkout:** Keeping `tab-library.db` inside the
   working tree mixes personal/client browsing data with code development,
   branch switching, and repo clones.
3. **No Live vs. Dev isolation:** Developing UI or schema changes on the same
   port (`8765`) and database puts live curated workspaces at risk.
4. **Runtime & setup friction:** Running requires an external Deno installation,
   and connecting each Chrome profile requires copying a 32-character extension
   ID manually.
5. **Missing launcher & recovery UX:** No `/api/health` endpoint, no PWA web
   manifest, no `?q=` query deep link for macOS launchers, and no automated
   file-level backup rotation.

## 2. Goals & Non-Goals

### Goals
- Run Tab Library as an **always-on, zero-terminal local background service** on
  macOS first, with clean abstractions for Linux and Windows once mature.
- Ship as a **standalone native Rust binary** with embedded web assets and
  SQLite—requiring no external Deno or Node runtime on the host.
- Store live database, config, and backups in the **OS-standard user data
  directory**, strictly decoupled from the git repository and dev environments.
- Preserve 100% SQLite schema, HTTP API, and Schema v1 JSON compatibility with
  the existing Deno implementation for lossless transition.
- Keep all browser profiles unified around one local database while letting links
  open inside the active profile's authenticated session.

### Non-Goals
- Multi-machine cloud sync or remote hosting outside `127.0.0.1`.
- Replacing browser tabs with a standalone Electron/Tauri WebView window (which
  breaks per-profile cookies/SSO and Chrome's `externally_connectable` bridge).
- Two-way live synchronization of open/closed browser tabs.

## 3. Options Considered

| Model | How It Runs | Alignment with `product.md` Anchor Features | Verdict |
| :--- | :--- | :--- | :--- |
| **A. Foreground Dev Script** | Terminal runs `start.sh` via Deno | Simple for development, but fragile for daily multi-profile use and requires external runtime. | **Removed** — `tablibrary serve --dev` covers development |
| **B. Extension-Only Storage** | IndexedDB / OPFS inside Chrome Side Panel or New Tab | **Fails** browser-agnostic & multi-profile unity (Chrome isolates storage per profile) and loses queryable local `sqlite3` DB. | **Rejected** |
| **C. Native Desktop App** *(Tauri / Electron / Swift)* | Standalone `.app` WebView window | **Breaks** per-profile SSO link opening (OS opens links in one default profile) and Chrome `externally_connectable` integration. | **Rejected** |
| **D. Standalone Rust Daemon + Browser/PWA UI** | Native binary managed by `launchd` on `127.0.0.1:8765` + Browser tab / per-profile PWA | **Hits all 5 Anchor Features:** always-on, tiny footprint, zero runtime deps, unified queryable SQLite DB across all browsers/profiles, links open in the active profile's session. | **Accepted** |

## 4. Accepted Architecture & UX

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ Browser Profiles (Chrome Personal, Chrome Client A, Edge, Safari, …)     │
│  • Pinned Tab or Per-Profile PWA  →  http://localhost:8765/?workspace=…  │
│  • localStorage stores profile's default workspace + extension ID        │
│  • Extension action → Open / Auto-connect & import / Export JSON         │
└───────────────────────────────────┬──────────────────────────────────────┘
                                    │ 127.0.0.1:8765 (Loopback HTTP + Token)
┌───────────────────────────────────▼──────────────────────────────────────┐
│ Standalone Rust Service (`tab-library`)                                  │
│  • Embedded static UI (`index.html`, `app.js`, `styles.css`, manifest)   │
│  • Embedded SQLite (`rusqlite` / bundled libsqlite3) in WAL mode         │
│  • macOS `launchd` user agent (`RunAtLoad`, `KeepAlive`), `/api/health`  │
└───────────────────────────────────┬──────────────────────────────────────┘
                                    │
┌───────────────────────────────────▼──────────────────────────────────────┐
│ OS-Standard User Data Directory (decoupled from git repo)                │
│  macOS: ~/Library/Application Support/TabLibrary/   (`TAB_LIBRARY_HOME`) │
│   ├── tab-library.db        (0600, SQLite WAL mode for safe CLI reads)   │
│   ├── config.json           (port, backup retention, preferences)        │
│   ├── runtime.json          (pid, port, version, startedAt)              │
│   └── backups/              (pre-migration & rotated snapshots)          │
│  Logs:  ~/Library/Logs/TabLibrary/server.log                             │
└──────────────────────────────────────────────────────────────────────────┘
```

### 4.1 Standalone Rust Binary & Parity Contract
- Build `tab-library` as a **standalone Rust executable** embedding the web UI
  assets and bundled SQLite (`rusqlite` with `bundled` feature) so end-user
  installs need zero external runtimes.
- Preserve exact parity with the current SQLite schema (`meta`, `workspaces`,
  `tab_groups`, `pages`, `page_tags`, `history`, revision triggers), HTTP API
  (`/api/library`, static assets, loopback `Host`/`Origin` + `X-Library-Token`
  guards, strict CSP), and Schema v1 JSON format.
- Add `GET /api/health` returning non-sensitive runtime status (`ok`, `version`,
  `uptimeSeconds`) for CLI single-instance checks and UI status indicators.

### 4.2 OS-Standard Storage & Live/Dev Isolation
- **macOS (Phase 1 primary target):**
  - Data dir: `~/Library/Application Support/TabLibrary/`
  - Logs dir: `~/Library/Logs/TabLibrary/server.log`
  - LaunchAgent plist: `~/Library/LaunchAgents/com.nuewlabs.tab-library.plist`
- **Future OS targets (Phase 3):**
  - Linux: `$XDG_DATA_HOME/tab-library/` + `systemd --user`
  - Windows: `%LOCALAPPDATA%\TabLibrary\` + Startup / background task
- **Overrides & Isolation:**
  - `TABLIBRARY_HOME`, `--data-dir DIR`, and `--db PATH` override default paths.
  - **Live mode:** `127.0.0.1:8765`, OS-standard data directory.
  - **Development (`--dev`):** a CLI shorthand for explicit values —
    `--data-dir ./.dev`, port `8766`, and dashboard files from the checkout —
    never touching live Personal/Client workspaces. The app has no separate
    dev code path.
- **Concurrency & Backup Safety:**
  - Enable `PRAGMA journal_mode = WAL;` so `sqlite3` CLI queries and local
    scripts can read safely while the background service is running.
  - Create automatic pre-migration backups before schema upgrades plus rotated
    local snapshots under `backups/`.

### 4.3 Unified Lifecycle CLI
Expose service management, opening, and database maintenance from the `tab-library`
binary:
- `tab-library serve [--db PATH] [--port PORT] [--data-dir DIR] [--assets-dir DIR] [--dev]`
- `tab-library service install | uninstall | start | stop | restart | status | logs`
- `tab-library open [--workspace <id>] [--query <text>]`
- `tab-library backup | history | restore <id> | seed <path> | import <path>`

### 4.4 Browser, PWA & Launcher UX
- **Zero-terminal daily flow:** macOS `launchd` starts `tab-library` at login so
  `http://localhost:8765` is always available across all Chrome profiles.
- **Per-profile PWA support:** Serve `manifest.webmanifest` and app icon so any
  Chrome/Edge profile can optionally install Tab Library as a dedicated
  chromeless app window while remaining inside that profile's session context.
- **Launcher deep links:** Support `?q=<query>` alongside `?workspace=<id>` so
  Raycast, Alfred, and macOS Shortcuts can jump directly to filtered results.
- **UI health & recovery:** Display service connection state inside the app menu
  and handle background service restarts gracefully without losing UI state.

### 4.5 Chrome Extension Auto-Connect UX *(Revisit Soon)*
- Replace manual copying of the 32-character extension ID with a frictionless
  auto-connect flow (likely a compact extension popup with **Open Tab Library**,
  **Import open tabs**, and **Export JSON** that opens
  `http://localhost:8765/?import=chrome&ext=<chrome.runtime.id>` so the dashboard
  auto-registers the extension ID for that Chrome profile).
- **Deferred to a dedicated follow-up design record:** Revisit soon to lock down
  the exact popup UI, cross-profile auto-connect security invariants (origin
  checks, validation of `ext` param), and multi-browser strategy.

## 5. Phased Rollout

1. **Phase 1 — Standalone Rust Core & macOS Service Foundation:**
   - Implement Rust `tab-library` binary with full schema, API, security, and
     Schema v1 JSON parity alongside embedded UI assets.
   - Store live DB in `~/Library/Application Support/TabLibrary/` (`0600`, WAL),
     add `GET /api/health`, `--dev` mode (port `8766`), pre-migration + rotated
     backups, and `tab-library service` (`launchd`) commands.
   - Provide a smooth one-time migration path for existing repo-root
     `tab-library.db` files.
2. **Phase 2 — Seamless Browser, Launcher & Extension UX:**
   - Add `manifest.webmanifest`, `?q=` search deep linking, and UI service
     health status / reconnect handling.
   - Revisit and design the Chrome extension auto-connect UX in a dedicated
     follow-up `and` record, then implement it.
3. **Phase 3 — Cross-Platform & Distribution:**
   - Add Linux (`systemd --user`, XDG) and Windows (`%LOCALAPPDATA%`) support.
   - Package releases (e.g., signed binaries / Homebrew formula).

## 6. Follow-Up Decisions to Revisit

- **Extension auto-connect UX & multi-browser plan:** Dedicated `and` record to
  revisit popup UX, security validation of `?ext=`, and non-Chrome exporters.
- **Repo-to-OS data migration UX:** Confirm whether `tab-library service install`
  automatically offers to move/copy an existing repo-root `tab-library.db` into
  `~/Library/Application Support/TabLibrary/`.
- **Backup retention defaults:** Exact snapshot cadence and retention count
  (e.g., daily / pre-import, keep last 14).

## 7. Consequences & Risks

- **Build toolchain addition:** Introducing Rust adds Cargo/rustc for building
  from source, traded deliberately for a fast, single-file binary with zero
  runtime dependencies for users.
- **Transition parity:** While transitioning from the Deno prototype to Rust,
  existing Deno integration tests and SQLite round-trip fixtures serve as the
  behavioral conformance baseline.
- **Security invariants unchanged:** Loopback-only binding (`127.0.0.1`),
  `Host`/`Origin` checks, per-session write tokens, strict CSP, and `0600` DB
  permissions remain mandatory in the Rust service.
