# TabLibrary — Product Overview

## 1. Overview & Problem Statement

Browser sessions accumulate dozens or hundreds of open tabs across windows and
tab groups—mixing active tasks, reference documentation, runbooks, and research.
Leaving tabs open consumes browser memory and hides information inside volatile
window state, while existing alternatives fail to solve the underlying workflow:

- **Native browser bookmark and tab managers:** Every browser implements its
  own siloed, inconsistent model for bookmarks, tab groups, workspaces, and
  session sync. Moving between browsers or profiles fragments saved links,
  locks organization into vendor-specific trees, and still lacks fast
  cross-cutting search, structured tagging, deduplication, and version safety.
- **General-purpose cloud workspaces and note-taking databases:** These tools
  treat links as isolated records rather than live browser sessions—forcing
  tedious one-by-one clipping with no awareness of multi-window tab groups or
  duplicates, adding network and UI latency that discourages frequent retrieval,
  and requiring sensitive internal or personal URLs to be uploaded to
  third-party cloud services.

**TabLibrary** is private browsing memory for people and their AI agents. It
turns sprawling browser sessions into a curated, searchable, versioned SQLite
library that runs entirely on the user's machine. People reach it through the
dashboard and the browser extension; AI agents reach it through a local MCP
server. Positioning, licensing, and the platform trajectory are set in
[and.261127.browsing-memory-positioning.md](./decisions/and.261127.browsing-memory-positioning.md).

## 2. Product Principles

- **Privacy-first & local-only:** Tab titles and URLs frequently contain private
  links, internal hostnames, and query parameters. All data stays on `127.0.0.1`
  in a local SQLite database with owner-only (`0600`) file permissions. No cloud
  service, telemetry, remote fonts, or external favicon requests are used. The
  one outbound request, an opt-in breach check the person runs, sends only a
  5-character password-hash prefix.
- **Zero external runtime dependencies:** Compiles to a standalone Rust
  executable (`tablibrary`) embedding SQLite and static web assets, with a
  vanilla HTML/CSS/JS frontend and Manifest V3 Chrome extension—no package
  manager install or external runtime/database server required.
- **Portable, open JSON schema:** Every export and snapshot uses Schema v1 JSON
  (`schemaVersion: 1`, `groups`, `tabs`), ensuring full portability between the
  browser extension, seed files, CLI tools, and the web dashboard.
- **Familiar icons, labeled tooltips:** Controls in the app and extension use
  a common, familiar icon instead of a text label where one exists. Each
  icon-only control's tooltip and accessible name state what it is, followed by
  its keyboard shortcut when it has one (`Page details · ⌘I`). See
  [Scannable Page Rows §3.6](./decisions/and.261126.scannable-page-rows.md).
- **Non-destructive, versioned curation:** Removing or reorganizing entries in
  the library never closes live Chrome tabs, and every save snapshots the prior
  state into a 100-entry `history` table with optimistic conflict detection.

## 3. Anchor Features

TabLibrary is anchored around five capabilities designed specifically for
capturing, organizing, and retrieving browser sessions:

1. **Bulk Session Offload & Deduplication:** Captures dozens or hundreds of open
   tabs across windows and tab groups in a single pass rather than one-by-one
   clipping. Preserves group context and pinned state, detects already-saved
   URLs and duplicates, and supports non-destructive triage (`Needs Review`,
   `Duplicates`) without closing live tabs.
2. **Browser-Agnostic Unified Library:** Decouples saved links from any single
   browser's proprietary bookmark tree, tab-group model, or session store. All
   captures normalize into an open Schema v1 JSON contract and a single SQLite
   library, preventing fragmentation across browsers and profiles.
3. **Instant, Keyboard-First Retrieval:** Designed as a low-latency local
   launcher rather than a heavy document workspace. Auto-focused search,
   title-ranked full-text filtering across titles, domains, tags, categories,
   and URLs, `tag:` autocomplete with `AND`/`OR` logic, quick-filter chips
   (`Pinned`, `Needs Review`, `Duplicates`), and full keyboard navigation
   (`↑`/`↓`, `Enter`, `Esc`) remove the retrieval friction that causes tab
   hoarding.
4. **Private Local Boundaries for Sensitive Context:** Open tabs routinely
   expose internal hostnames, runbooks, ticket titles, query strings, and local
   (`localhost`, `file:`, `chrome:`) URLs unsuitable for third-party cloud sync.
   Binding strictly to `127.0.0.1` with owner-only (`0600`) storage and no
   outbound requests beyond an opt-in breach check makes the library safe for both work and personal browsing.
5. **Queryable, Versioned Data Ownership:** Stores data in standard normalized
   SQLite tables (`workspaces`, `pages`, `page_tags`, `tab_groups`, `meta`,
   `history`) with automatic 100-version snapshots (`--history` / `--restore`),
   optimistic conflict detection, and lossless JSON import/export—working
   offline and remaining directly queryable by CLI tools and local scripts with
   zero vendor lock-in.

## 4. Architecture & Repository Structure

```text
.
├── apps/
│   ├── browser-extension/     # Chromium MV3 companion extension
│   └── tablibrary/            # Standalone Rust server/CLI, SQLite store, & web UI
├── product/
│   ├── decisions/             # Architecture & design records (and.YYMMDD.slug.md)
│   └── product.md             # Product specification and roadmap
└── README.md                  # Product overview, install, and contributing
```

### `apps/browser-extension`
A lightweight Manifest V3 companion extension (Chrome, Edge, Brave, Arc, Vivaldi)
embedded in and staged by `tablibrary extension install`:
- **Companion popup (`Alt+Shift+L` / `⌥⇧L`) & commands:** **Open TabLibrary**,
  **Save page** (`?add=1`), **Save pages (N)** (with automatic
  `?import=chrome&ext=<id>` handshake), and offline **Export as JSON** under
  **Settings** (`chrome-tabs.json`). Saving a page that is already in the library
  updates it instead of adding a copy, plus customizable port settings and `open-library` /
  `save-current-tab` commands. The fill shortcut (`Alt+Shift+F` / `⌥⇧F`) fills the page
  when exactly one login is approved for its address, and opens the popup
  otherwise. The popup's header shows whether the vault is locked and locks or
  unlocks it.
- **Two-way loopback bridge (zero `host_permissions`):** Answers
  `TAB_LIBRARY_SNAPSHOT` and `TAB_LIBRARY_OPEN_SET` (opening saved categories or
  workspaces into a new Chrome window/tab group) strictly from the local Tab
  Library dashboard on its configured loopback port (default `8765`).

### `apps/tablibrary`
A standalone Rust background service, CLI, and local web dashboard:
- **Always-on local runtime & Live/Dev isolation:** Runs as a per-user
  background service on `127.0.0.1:8765` (a `launchd` agent on macOS, a
  sign-in Task Scheduler task on Windows) backed by OS-standard paths
  (`~/Library/Application Support/TabLibrary/` or `%LOCALAPPDATA%\TabLibrary\`,
  WAL mode, owner-only access, rotated + pre-migration backups), while `--dev`
  runs isolated on
  `127.0.0.1:8766` serving disk assets. Exposes `GET /api/health`, a web app
  manifest (`manifest.webmanifest`) for per-profile PWA installation, and
  `http://localhost:8765/ws/<handle>?q=<query>` deep links for OS launchers.
- **Single-tier Workspaces:** Organize curated pages into distinct workspaces
  (e.g., *Personal*, *Client A*, *Client B*) inspired by Chrome Profiles and
  Edge Workspaces. Each workspace has a switcher entry, editable URL handle
  (`/ws/<handle>`), optional color, and archive/delete lifecycle, while Chrome profiles
  remember their own active workspace in isolated browser `localStorage`.
- **Search & quick filtering:** Instant search across titles, domains, tags,
  categories, and URLs; `tag:` filter syntax with autocomplete and `AND`/`OR`
  clauses; category cards; **Pinned**, **Needs Review**, and **Duplicates**
  quick filters; and a cross-workspace search hint with an **All workspaces**
  view so saved pages are never lost across contexts.
- **Logins view:** every login in Local Vault on the main screen, searched with
  the same box and filtered to those without a page; nothing shows while the
  vault is locked. See [Logins View](./decisions/and.270101.logins-view.md).
- **Scannable page rows:** locally cached site icons, page-type badges, clean
  titles with identifier tokens, an open-in-browser dot, duplicate and stale
  badges, a subtle note badge when a page has notes, steady tag colors, saved
  age, domain groups inside cards, and a compact layout let a person find a
  page at a glance
  ([and.261126.scannable-page-rows.md](./decisions/and.261126.scannable-page-rows.md)).
- **Running Markdown notes:** each saved page can keep one running Markdown
  note (`notesMarkdown` / `noteUpdatedAt` in `pages.extra`, up to 256 KiB
  UTF-8). The slide-over Notes drawer opens existing notes in sanitized
  **Read** view (empty notes open straight to **Edit**), supports `Read | Edit
  | Split` modes (`Cmd/Ctrl+E`), expandable width, clickable `- [ ]` task
  checkboxes, copyable fenced code blocks, a heading outline, lightweight
  formatting shortcuts, debounced autosave with session-coalesced history
  snapshots, **Copy MD** / **Export `.md`**, an optional capture-time note in
  **Add/Edit page**, and `is:note` / `note:<term>` search filters without
  altering default search ranking. Notes are plaintext in library exports and
  excluded from MCP and AI prompts by default
  ([and.261206.page-notes-and-credentials.md](./decisions/and.261206.page-notes-and-credentials.md)).
- **Library curation & AI-assisted organization:** Keyboard navigation (`/` search,
  `↑`/`↓` select, `Enter` open, `Esc` clear), inline add/edit/remove, move
  across categories and workspaces, rename or merge categories, live Chrome tab
  import into a chosen workspace, single-workspace or full-library JSON export,
  and **Organize…**: similar names and exact duplicates found without AI, plus
  resumable AI runs over one or more libraries through MCP or copy and paste.
  Batches never mix libraries, every answer is checked against approved names,
  and one grouped review (Names, New, Filing, Cleanup) applies in a single save
  with one **Undo**.
- **Shared categories:** With two or more libraries, a category name can be
  shared so every library uses it the same way; any other category is local to
  its library. A shared category has an optional description and up to 10 other
  names. It can be renamed in every library at once or only in one (where it
  becomes local), and renaming keeps each library's pins, order, and browser
  profile settings. Other names suggest the shared name and never force it.
  Single-library exports and archives leave the shared list out.
- **Connect an AI app:** Ready-made setup per app with the right program path
  to copy, and the last connection recorded only on this computer. Another
  app's files are never edited.
- **Library exclusion:** **Keep this library out of AI** hides a library from
  every MCP response and refuses agent page additions and sign-ins there.
- **Similar names:** Matches category names locally, without AI, by spelling
  variants, other names, and a small list of synonyms, and offers to merge or
  share them. A declined suggestion is remembered for that library.
- **Local MCP Server (`tablibrary mcp`):** `stdio` Model Context Protocol
  server allowing Antigravity, Claude Desktop, Gemini CLI, and Cursor to list
  workspaces, search pages with stripped query params, organize in batches
  (`next_organize_batch`, `submit_organize_batch`), or send a one-library plan
  (`stage_organization_plan`); all of it ends in the dashboard review.
  `--allow-writes` adds snapshot-protected direct writes into existing
  categories. In libraries the user
  turns on, `sign_in_to_page` signs in with a page's linked login after a
  Touch ID / Windows Hello approval; the extension fills and submits the form,
  and the agent never sees the secret.
- **Storage, snapshots & conflict safety:** Normalized SQLite tables
  (`workspaces`, `pages`, `page_tags`, `tab_groups`, `meta`, `history`), automatic
  migration for pre-workspace databases into `"Default"`, **Snapshots &
  history…** UI and `/api/history` API (labeled checkpoints, restore, JSON
  export, and deletion), revision triggers that detect external SQLite edits,
  and `backup` / `history` / `restore` / `migrate-db` CLI commands.

## 5. Data Model & First Run

Databases and JSON tab exports contain personal browsing data. `.gitignore`
excludes them, and none ship with the repository.

On startup, `apps/tablibrary` initializes the library:
- **Existing database:** opens it directly.
- **New database:** starts an empty library (`groups: []`, `tabs: []`). Users
  populate it with **Save open pages…**, **Import JSON file…**, **Add a
  page…**, or the CLI (`tablibrary seed <path>` or `tablibrary import
  <path>`).

## 6. Privacy & Security Posture

- Server binds exclusively to `127.0.0.1`.
- Requests enforce `Host` and `Origin` loopback checks and require a per-session
  `X-Library-Token` header for `PUT /api/library`.
- Strict `Content-Security-Policy`, `Cache-Control: no-store`,
  `Referrer-Policy: no-referrer`, and `X-Content-Type-Options: nosniff` headers.
- URL scheme allowlist restricts stored URLs to `http:`, `https:`, `chrome:`,
  `about:`, and `file:`, and only `http:` / `https:` links are directly opened
  in the browser UI.
- The app reads browser profile names and the email each profile is signed in
  with from the browsers' own `Local State` files, and keeps them in
  `config.json` so links open in the right profile. They never leave the
  machine.
- The extension has no host permissions and no content scripts; it reads tab
  titles, URLs, tab groups, and cached site icons only.
- MCP tools strip URL query strings and fragments by default; a client can
  request full URLs.
- The public promises live in [PRIVACY.md](../PRIVACY.md); a feature that
  sends data off the machine updates that policy before it ships.

## 7. Licensing

- Code is `AGPL-3.0-only`, copyright NuewLabs, Inc. and contributors;
  commercial licenses cover closed distribution of combined works. See
  [LICENSING.md](../LICENSING.md).
- Contributions come in under the individual or entity CLA, which license
  them to NuewLabs, Inc. only.
- The TabLibrary and NuewLabs names and the icon are protected by trademark
  law; see [TRADEMARKS.md](../TRADEMARKS.md).
- Every dependency license is on the `cargo deny` allow list, and each release
  ships `THIRD-PARTY-NOTICES.md`.

## 8. Future Directions

- **Credential roadmap (Accepted):** The Local Vault (logins, single sign-on
  logins, secure notes, generator, per-login one-time codes, opt-in fill,
  Touch ID / Windows Hello unlock, encrypted backup, CSV import matched to
  saved pages, approved CSV export, an offline password health report that opens
  a site's change-password page, and
  automatic clipboard clearing) and links to existing password managers ship
  today; see
  [Page Notes & Linked Login Credentials](./decisions/and.261206.page-notes-and-credentials.md).
  Agents sign in to saved pages through MCP (`sign_in_to_page`) after a
  Touch ID / Windows Hello approval, without ever receiving the secret, and a
  local log keeps what they asked for and how it ended for 90 days.
  API tokens and SSH keys live with their pages, and `tablibrary run` hands
  them to one command after the same approval. An emergency kit gives a
  trusted person every entry in one encrypted HTML file that opens offline
  with its own passphrase, with a printable recovery sheet. Pages and logins
  on sites that accept passkeys say so, from a list bundled with each release.
  Each login keeps its last five passwords, and deleted vault entries can be
  restored for 30 days; see
  [Vault Recovery](./decisions/and.261230.vault-recovery.md). The service keeps
  daily rotating encrypted vault copies; see
  [Automatic Vault Backups](./decisions/and.261230.vault-backups.md).
  Moving between computers is a documented backup handoff, not sync. An
  opt-in breach check asks Have I Been Pwned about each password by a
  5-character hash prefix when the person runs it; see
  [Breach Check](./decisions/and.261229.breach-check.md).
  Credentials stay outside
  `notesMarkdown`, library exports, snapshots, and MCP responses; see
  [Credential Roadmap](./decisions/and.261229.credential-roadmap.md).
- **Direct LLM provider integrations (Phase 2):** Optional direct API & local
  CLI/Ollama connectors plugging into the existing `schemaVersion: 1` Patch Plan
  contract on top of Phase 1's copy/paste workflow.
- **Multi-browser & multi-profile support:** Track source profiles cleanly,
  support multiple named libraries, and extend capture exporters to additional
  browsers using the same open Schema v1 JSON format.
- **Deployment & packaging:** a signed Mac app with Chrome Web Store and Edge
  Add-ons listings, a prebuilt Windows archive and winget
  package, then Linux, then Firefox and Safari
  extensions—see
  [and.261127.release-distribution.md](./decisions/and.261127.release-distribution.md)
  and
  [and.261127.browsing-memory-positioning.md](./decisions/and.261127.browsing-memory-positioning.md).
