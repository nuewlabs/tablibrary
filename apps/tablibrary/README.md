# TabLibrary

A local, editable dashboard for your saved Chrome tabs, stored in a private
SQLite database (`0600`, WAL mode). Ships as a standalone Rust binary with
embedded web assets and zero external runtime dependencies, alongside a Deno
development server.

> **New:** Looking for a walkthrough of AI organization, MCP setup, and snapshots? See the [User Guide](./USER_GUIDE.md).

## Run (Standalone Rust Service — Recommended on macOS)

Build the standalone binary (requires Rust / Cargo):

```sh
cargo build --release --manifest-path apps/tablibrary/Cargo.toml
```

### Live background service (`127.0.0.1:8765`)

Live data is stored outside the git repo in the OS-standard directory:
`~/Library/Application Support/TabLibrary/` (`tablibrary.db`, `backups/`,
`config.json`, `runtime.json`) and logs in `~/Library/Logs/TabLibrary/server.log`
(overrideable via `TABLIBRARY_HOME` or `--db`).

If you have an existing repo-root `tablibrary.db`, migrate it once and install
the `launchd` user service:

```sh
./apps/tablibrary/target/release/tablibrary migrate-db
./apps/tablibrary/target/release/tablibrary service install
./apps/tablibrary/target/release/tablibrary service status
```

Other CLI commands:

```sh
tablibrary open [--workspace <id>] [--query <text>]
tablibrary service start | stop | restart | status | logs | uninstall
tablibrary backup [--retain 14]
tablibrary history | restore <id>
tablibrary seed <path> | import <path>
tablibrary mcp [--allow-writes] [--print-config]
tablibrary vault status | init | install-host | backup <path> | restore <path> | pairings | revoke-pairing <id>
```

### Dev mode (`127.0.0.1:8766`, isolated DB)

Run against `.dev/tablibrary.db` and serve `index.html` / `app.js` /
`styles.css` directly from disk without touching your live database:

```sh
cargo run --manifest-path apps/tablibrary/Cargo.toml -- serve --dev
```

Or use the Deno helper in the foreground (defaults to repo-root `tablibrary.db`):

```sh
./apps/tablibrary/start.sh
./apps/tablibrary/start.sh --db /path/to/other.db --port 8766
./apps/tablibrary/start.sh --seed /path/to/export.json
./apps/tablibrary/start.sh --import /path/to/export.json
./apps/tablibrary/start.sh --history | --restore 12
```

A new database starts empty. Fill it from the browser extension, **Import
JSON**, or `--seed PATH` / `--import PATH`.

The live Chrome connection uses port **8765**. Other ports can still import
JSON.

## Explore, PWA & Launcher Deep Links

The page is a search box plus your categories as cards; everything else stays
hidden until you ask for it.

- **Search:** the library opens without focusing the search box or showing
  suggestions. Click the search box or press **⌘/** (**Ctrl+/** on Windows/Linux)
  to search. Every word must match a title, domain, tag, category, or URL; title
  matches rank first. Use ↑/↓ to move, **Enter** to open the highlighted page in
  a new tab, and **Esc** to clear the search, then the filter.
- **Structured query operators:** filter directly in the search box, via
  `GET /api/ws/<handle>/pages?q=...`, or via MCP `search_pages`:
  - `#tag` / `tag:` / `t:` / `tags:` (e.g. `#chat`, `t:aws`, `tag: aws, azure`,
    repeat clause for AND; typing `#` or `tag:` autocompletes in the UI; pure
    numbers like `#123` search as plain text)
  - `site:` / `host:` (hostname or subdomain, e.g. `site:github.com`)
  - `cat:` / `category:` (e.g. `cat:"Needs Review"` or `cat:email`)
  - `is:pinned`, `is:review`, `is:dupe` (`is:duplicate` / `is:duplicates`),
    `is:stale`, `is:note`
  - `note:` / `notes:` (explicitly search inside page notes without affecting
    default title/domain search ranking; omitted from MCP `search_pages`)
  - Prefix any operator or word with `-` to exclude (e.g. `-site:google.com`,
    `-tag:stale`, `-cat:"Needs Review"`, `-is:note`, `-"release candidate"`)
- **Categories and quick filters:** click into the empty search box to see every
  category, plus **Pinned**, **Needs review**, **Duplicates**, and **Has note**,
  as chips. Picking one shows a chip inside the search box; click its × or
  press Esc to return to all pages. Each card on the home view shows five pages
  and a **Show all** link.
- **Scannable rows:** each row shows the site's icon (captured from the
  browser's local favicon cache on import; a colored letter otherwise), a
  page-type badge, a clean title with its ID (`#4521`, `PROJ-1182`), a green
  dot when the page is open in a browser tab, `×N` and `stale` badges, colored
  tags while searching, and how long ago it was saved. Cards group 3 or more
  pages from one domain under a collapsible header, the Pages view lines up
  domains in a fixed column, and **Ordering → Rows** switches between
  Comfortable and Compact.
- **Pinned category:** pin a page by choosing the **Pinned** category, which the
  category picker always lists first. The Pinned card leads the board in every
  sort order and appears once it holds a page. Pinned Chrome tabs import into
  it, and AI organization never removes or recategorizes its pages. The
  category can move to another library but can't be renamed.
- **Workspaces** (top-right switcher): separate Personal and work/client
  libraries inside one database. Each workspace has an editable **handle**
  giving it memorable RESTful URLs (`/ws/<handle>`, `/ws/<handle>/pinned`,
  `/ws/<handle>/review`, `/ws/<handle>/duplicates`,
  `/ws/<handle>/category/<name>`, `/ws/<handle>/organize`,
  `/ws/<handle>/plans/<planId>`, plus `/ws/all` and `/history`). Create,
  rename, change handle/color, archive, or delete workspaces, or switch to
  **All workspaces**. Each Chrome profile remembers its last selected workspace
  in `localStorage` and can bookmark `/ws/<handle>` (legacy `/?workspace=<id>`
  links also redirect seamlessly). Searching inside one workspace surfaces
  matches found in other active workspaces so nothing gets lost.
- **REST API endpoints** (`http://127.0.0.1:8765`): `/api/ws`,
  `/api/ws/<handle>`, `/api/ws/<handle>/pages` (`GET` with `?category=`,
  `?tag=`, `?pinned=`, `?q=`; `POST` to add a single page with optional
  `notesMarkdown`),
  `/api/ws/<handle>/pages/<pageId>` (`GET`, `PATCH` with `title`/`url`/`category`/`tags`/`addTags`/`removeTags`/`workspaceId`/`notesMarkdown`/`recordSnapshot`
  and optional `If-Match` / `version` check, `DELETE`),
  `/api/ws/<handle>/export`, `/api/ws/<handle>/plans`, `/api/icons` (`GET`;
  token-protected `PUT` merging `{ "icons": { "<host>": "data:image/…" } }`),
  `/api/ws/<handle>/plans/<planId>`, `/api/history`, `/api/library`, and
  `/api/health`.
- **Launcher & PWA:** bookmark or trigger `http://localhost:8765/ws/<handle>?q=<query>`
  from Raycast/Alfred/Shortcuts, or install TabLibrary as a per-profile app
  window in Chrome/Edge via its web app manifest (`/manifest.webmanifest`).
- **Running Markdown notes:** open a page's note from the subtle **Note** row
  badge or its **⋯ → Notes** action (or attach an optional note while saving in
  **Add/Edit page**). Existing notes open in sanitized **Read** view (raw HTML
  and remote images blocked, validated `http:`/`https:` links only) with
  clickable `- [ ]` checkboxes, copyable fenced code blocks, and an automatic
  **Outline** for 3+ headings; empty notes open straight to **Edit**. Switch
  between **Read**, **Edit**, and **Split** (`⌘E` / `Ctrl+E`), widen the drawer,
  insert dated entries (`⌘⇧D` / `Ctrl+Shift+D`), paste URLs onto selected text,
  or export with **Copy MD** / **Export .md**. Edits autosave with
  session-coalesced history snapshots and optimistic conflict detection. Notes
  are unencrypted (included in library JSON exports; excluded from MCP and AI
  prompts by default; max 256 KiB UTF-8 per page).
- **Linked logins & Sensitive section:** open **Logins** from the page **⋯**
  menu, a row's generic **Login** badge, or the **Logins** tab inside Page
  Details. Choose between **Built-in Local Vault** (Argon2id + AES-256-GCM
  encrypted in `tablibrary.vault`, `0600`, unlocked only through the native
  messaging broker `tablibrary vault-host`, never exposed over `127.0.0.1`
  HTTP) or **Existing Manager** (KeePassXC, 1Password, Bitwarden, or custom —
  local HTTPS login associations stored outside `tablibrary.db` with
  profile-safe login opening and manager handoff). Freeform secrets live in
  the separate **Sensitive section** card rather than inside `notesMarkdown`.
- **Page & category actions:** clicking a page title opens it in its resolved
  browser profile (inheriting `Page → Category → Library → System default`).
  Every page row and category header displays **⋯**; resting a mouse on **⋯**
  opens its action menu without taking focus, and clicking **⋯** pins it open.
  Page actions offer **`👤 ▾`** (one-time profile picker), **Notes**,
  **Logins**, **Copy**, **Edit**, and **Remove**; category actions offer
  **`↗ ▾`** (profile dropdown with new-window grouping), **Filter**, **Edit**,
  and **Order**. Override badges appear only where a category or page sets its
  own profile, and each level's **Edit** dialog controls its saved default.
  Chrome-only, file, and `about:` URLs are copied instead of opened, because
  ordinary web pages cannot open those schemes.
- **Rename category:** filter to a category and use the link next to the page
  count. Using an existing name merges the two categories within the active
  workspace.
- **Organize workspace with AI…** (in the workspace menu or **TabLibrary ▾**):
  detects exact/canonical URL duplicates deterministically up front and guides a
  privacy-first 3-step cleanup workflow (Goal Presets, query-stripped prompts for
  any LLM such as ChatGPT, Claude, Gemini, or local Ollama, functional type
  grouping such as Gmail/Outlook → `Email`, single-domain cluster detection such
  as Jira while excluding Google/search domains unless **Saved Searches** is
  opted in, forgiving JSON validation with fix prompts, granular diff review, and
  one-click **Undo**).
- **MCP Server (`tablibrary mcp`)**: connects Antigravity, Claude Desktop,
  Gemini CLI, Claude Code, or Cursor directly to your local SQLite library over
  `stdio`. Run `./apps/tablibrary/target/release/tablibrary mcp --print-config`
  to generate the MCP config snippet. By default, agents use read/search tools
  and **`stage_organization_plan`**, which surfaces a staged review banner &
  `?reviewPlan=<id>` checklist in the dashboard before anything changes; pass
  `--allow-writes` to additionally enable direct snapshot-protected mutations
  (`apply_organization_plan`, `add_page`).
- **Snapshots & history…** (under **TabLibrary ▾**): inspect saved library
  snapshots, save labeled manual checkpoints, download any snapshot as Schema v1
  JSON, restore earlier states reversibly, or delete old entries.
- **App menu** (click **TabLibrary ▾**): add a page, save open pages or
  import a JSON file into the chosen workspace, library stats, save/service status,
  **Organize workspace with AI…**, **Snapshots & history…**,
  **Export workspace JSON** / **Export all workspaces JSON**, and the Chrome
  connection.
- Removing a saved entry never closes a Chrome tab or removes its duplicates.

## Storage

Each save is a single SQLite transaction in WAL mode. Data lives in normal
tables (`workspaces`, `pages`, `page_tags`, `tab_groups`, `meta`), so you can
query it safely with `sqlite3` even while the background service is running:

```sh
sqlite3 "$HOME/Library/Application Support/TabLibrary/tablibrary.db" "SELECT workspace_id, category, count(*) FROM pages GROUP BY 1, 2 ORDER BY 3 DESC"
```

- **History & snapshots:** before every save, the previous library is kept in
  the `history` table with optional labels (last 100 versions). Manage
  snapshots in the **Snapshots & history…** UI (`/api/history`,
  `/api/history/:id/export`, `/api/history/:id/restore`) or via CLI `history`
  and `restore <id>`.
- **Backups:** pre-migration snapshots and rotated backups (`backup`) are stored
  under `backups/` in your data directory.
- **Conflicts:** any write, including one made with an external SQLite tool,
  bumps a revision. A stale browser tab gets a conflict instead of overwriting
  changes; reload before retrying.
- **Portability:** **Export JSON** in the dashboard produces the same format the
  extension exports, which `import` and **Import JSON** accept.
- The database file is created with owner-only (`0600`) permissions. Original
  Chrome metadata and group records are preserved; each page has a stable
  `libraryId`.

## Add pages from open Chrome/Edge windows

1. Install (or update) the
   [TabLibrary browser extension](../browser-extension/README.md) into each
   browser profile:
   ```sh
   tablibrary extension install --browser chrome   # or edge | brave | arc
   ```
2. Click the **TabLibrary** extension toolbar icon (`Alt+Shift+L`) and choose
   **Save open pages…**—this automatically connects that browser profile's
   extension ID and opens the import picker. (Or open **TabLibrary ▾ → Connect
   Chrome…** to connect manually.)
3. Select pages from all accessible windows. A page open in several tabs is
   listed once. Pages already saved in the target workspace (matched by URL,
   ignoring tracking parameters and trailing slashes) start unchecked;
   checking one updates its title instead of adding a copy.
4. Choose a target workspace and default category for uncategorized pages and
   save. Existing categories and tags from JSON imports are retained.

You can also use **Save this page…** from the extension popup (a page already
in the library opens as an update), or open a saved category, library, or search
result back into the browser using the **`↗ ▾`** dropdown button in the status
bar or any category's **⋯** menu—toggling new-window grouping and choosing
**Saved profiles** or any specific profile right inside the dropdown.

The connection ID is remembered in each browser profile's local storage; tab
data is not. Incognito is excluded unless the extension is explicitly allowed in
incognito.

Imported Chrome group IDs are remapped to negative library IDs to avoid
collisions across browser sessions; `sourceGroupId` retains the original
imported ID. The library's edits do not change actual Chrome tab groups.

If an organization blocks unpacked extensions, or the browser is unsupported,
use **Import JSON** with an export instead. No browser policy is bypassed.

## Privacy

The server binds only to `127.0.0.1`. Requests verify the local host/origin and
require a session token for writes. Do not expose this server through a proxy,
tunnel, or network interface: it is a personal local tool, not a multi-user app.
The extension only answers this dashboard on `localhost` / `127.0.0.1` at its
configured port (default `8765`). Titles and full URLs can contain private
information; treat the database and JSON exports accordingly. The app renders
URLs as text and only makes HTTP(S) pages clickable.

## Tests

```sh
cargo test --manifest-path apps/tablibrary/Cargo.toml
deno test --allow-read --allow-write --allow-net=127.0.0.1 --allow-run=/bin/bash --allow-env apps/tablibrary/tests
deno test --allow-read --allow-write --allow-run=/bin/bash --allow-env apps/browser-extension/tests
```
