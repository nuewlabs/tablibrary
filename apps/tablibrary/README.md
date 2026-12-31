# TabLibrary

A local, editable dashboard for your saved Chrome tabs, stored in a private
SQLite database (`0600`, WAL mode). Ships as a standalone Rust binary with
embedded web assets and zero external runtime dependencies, alongside a Deno
development server.

> **New:** Looking for a walkthrough of AI organization, MCP setup, and snapshots? See the [User Guide](./USER_GUIDE.md).

## Run (Standalone Rust Service — Recommended on macOS and Windows)

Build the standalone binary (requires Rust / Cargo):

```sh
cargo build --locked --release --manifest-path apps/tablibrary/Cargo.toml
```

### Live background service (`127.0.0.1:8765`)

Live data is stored outside the git repo in the OS-standard directory
(`tablibrary.db`, `backups/`, `config.json`, `runtime.json`), overrideable via
`TABLIBRARY_HOME` or `--db`:

| | Data | Log | Service |
| :--- | :--- | :--- | :--- |
| macOS | `~/Library/Application Support/TabLibrary/` | `~/Library/Logs/TabLibrary/server.log` | `launchd` agent (`~/Library/LaunchAgents/com.nuewlabs.tablibrary.plist`) |
| Windows | `%LOCALAPPDATA%\TabLibrary\` | `%LOCALAPPDATA%\TabLibrary\server.log` | Task Scheduler task `TabLibrary` (runs at sign-in, no console window, restarts after a crash) |

Neither service needs administrator rights. If you have an existing repo-root
`tablibrary.db`, migrate it once and install the user service:

```sh
./apps/tablibrary/target/release/tablibrary migrate-db
./apps/tablibrary/target/release/tablibrary service install
./apps/tablibrary/target/release/tablibrary service status
```

The service runs whichever binary installed it, so install it from a stable
location such as `cargo install`'s `~/.cargo/bin` rather than a build or
temporary folder. On Windows, Microsoft Defender can flag an unsigned binary
in a temporary folder that registers a sign-in task.

- **Stopping:** `service stop`, `restart`, and `uninstall` ask the server to
  shut down cleanly: it finishes open requests, closes the database, and
  removes `runtime.json`. macOS sends `SIGTERM` (`launchd` force-quits after
  20 seconds); Windows sets a per-process stop event and ends the task only if
  the server has not exited after 15 seconds.
- **Logs:** the server writes its own log and rotates it at 5 MiB, keeping
  `server.log.1` through `server.log.3`. `service logs` shows the last 80
  lines across the current and previous file.
- **Upgrading:** run `service stop`, install the new binary, then
  `service install` and `extension update`. Windows cannot replace a running
  `tablibrary.exe`, so there `service stop` and `uninstall` also close the
  `vault-host` helpers that browsers started from the same file, and name any
  other process still using it, such as an AI app's `mcp` connection.

Other CLI commands:

```sh
tablibrary open [--workspace <id>] [--query <text>]
tablibrary service start | stop | restart | status | logs | uninstall
tablibrary backup [--retain 14]
tablibrary history | restore <id>
tablibrary seed <path> | import <path>
tablibrary mcp [--allow-writes] [--print-config]
tablibrary vault status | init | install-host | backup <path> | restore <path> [--replace] [--entries-only] | pairings | revoke-pairing <id>
tablibrary run [--env NAME=<entry>]... [--file NAME=<entry>]... -- <command>
```

`run` passes API tokens and SSH keys from the vault to one command after a
Touch ID or Windows Hello approval; see the
[User Guide](USER_GUIDE.md#api-tokens-and-ssh-keys-tablibrary-run).

### Dev mode (`127.0.0.1:8766`, isolated DB)

`--dev` is shorthand for development defaults: data in `./.dev`, port 8766,
and `index.html` / `app.js` / `ui/*.js` / `styles.css` served directly from
this checkout, never touching your live database. Explicit `--data-dir`,
`--port`, and `--assets-dir` options override each default:

```sh
cargo run --manifest-path apps/tablibrary/Cargo.toml -- serve --dev
cargo run --manifest-path apps/tablibrary/Cargo.toml -- serve --dev --db /path/to/other.db --port 8767
cargo run --manifest-path apps/tablibrary/Cargo.toml -- serve --dev --seed /path/to/export.json
cargo run --manifest-path apps/tablibrary/Cargo.toml -- serve --data-dir /tmp/tl --assets-dir apps/tablibrary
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
  matches rank first. Use ↑/↓ to move, **Enter** to open the highlighted page,
  **⌘Enter** (**Ctrl+Enter**) to open it in a background tab when the extension
  is connected, **⌘I** (**Ctrl+I**) to open its page pane, or **⌘K** (**Ctrl+K**)
  to open its action menu. Use **Esc** to clear the search, then the filter.
- **Structured query operators:** filter directly in the search box, via
  `GET /api/ws/<handle>/pages?q=...`, or via MCP `search_pages`:
  - `#tag` / `tag:` / `t:` / `tags:` (e.g. `#chat`, `t:aws`, `tag: aws, azure`,
    repeat clause for AND; typing `#` or `tag:` autocompletes in the UI; pure
    numbers like `#123` search as plain text)
  - `site:` / `host:` (hostname or subdomain, e.g. `site:github.com`)
  - `cat:` / `category:` (e.g. `cat:"Needs Review"` or `cat:email`)
  - `is:pinned`, `is:review`, `is:dupe` (`is:duplicate` / `is:duplicates`),
    `is:stale`, `is:note`
  - `note:` / `notes:` (search plaintext page notes without affecting default
    title/domain search ranking; matching rows show a highlighted excerpt that
    opens the note. Encrypted secure notes are never searched. Omitted from
    MCP `search_pages`)
  - Prefix any operator or word with `-` to exclude (e.g. `-site:google.com`,
    `-tag:stale`, `-cat:"Needs Review"`, `-is:note`, `-"release candidate"`)
- **Categories and quick filters:** click into the empty search box to see every
  category, plus **Pinned**, **Needs review**, **Duplicates**, and **Has note**,
  as chips. Picking one shows a chip inside the search box; click its × or
  press Esc to return to all pages. Each card on the home view shows five pages
  and a **Show all** link.
- **Scannable rows:** each row has two lines. The first holds a clean title
  with its ID (`#4521`, `PROJ-1182`) across the full width, after a green dot
  when the page is open in a browser tab. The second shows the two-tone URL
  (full URL on hover), then tinted semantic chips ordered **Logins → Notes →
  Secure notes** (key with a count above one, note, padlock), the category,
  `×N` and `stale` badges, colored tags while searching, and any page profile
  override pill. The right edge holds the page-pane inspector icon directly to
  the left of the vertical **⋮** menu. Saved date appears in the Page Detail
  Pane header. The site's icon (captured from the browser's local favicon cache
  on import; a colored letter otherwise) carries a page-type badge. Cards group
  3 or more pages from one domain under a collapsible header, grouped rows show
  only the URL path, and **Ordering → Rows** switches between Comfortable and
  Compact.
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
  `title` (defaults to the URL), `category` (defaults to `Inbox`), `tags`,
  and `notesMarkdown`),
  `/api/ws/<handle>/pages/<pageId>` (`GET`, `PATCH` with `title`/`url`/`category`/`tags`/`addTags`/`removeTags`/`workspaceId`/`notesMarkdown`/`recordSnapshot`
  and optional `If-Match` / `version` check, `DELETE`),
  `/api/ws/<handle>/export`, `/api/ws/<handle>/plans`, `/api/icons` (`GET`;
  token-protected `PUT` merging `{ "icons": { "<host>": "data:image/…" } }`),
  `/api/ws/<handle>/plans/<planId>`, `/api/history`, `/api/library`, and
  `/api/health`.
- **Launcher & PWA:** bookmark or trigger `http://localhost:8765/ws/<handle>?q=<query>`
  from Raycast/Alfred/Shortcuts, or install TabLibrary as a per-profile app
  window in Chrome/Edge via its web app manifest (`/manifest.webmanifest`).
- **Running Markdown notes:** open a page's note from its note glyph on the
  row or from the page pane's **Notes** tab (or attach an optional note while saving in
  **Add/Edit page**). Existing notes open in sanitized **Read** view (raw HTML
  and remote images blocked, validated `http:`/`https:` links only) with
  clickable `- [ ]` checkboxes, copyable fenced code blocks, and an automatic
  **Outline** for 3+ headings; empty notes open straight to **Edit**. Switch
  between **Read**, **Edit**, and **Split** (`⌘E` / `Ctrl+E`), widen the drawer,
  insert dated entries (`⌘⇧D` / `Ctrl+Shift+D`), paste URLs onto selected text,
  or use the **Copy Markdown** and **Download as .md** icons. Edits autosave with
  session-coalesced history snapshots and optimistic conflict detection. Notes
  are unencrypted (included in library JSON exports; excluded from MCP and AI
  prompts by default; max 256 KiB UTF-8 per page).
  The extension can add or edit the same running note on a saved page without
  unlocking the vault. Its **Save** and **Cancel** editor preserves library
  history and leaves drafts intact when another edit conflicts.
- **Page pane tabs:** click the page-pane icon beside **⋮**, click anywhere
  else on a row, or press **⌘I** (**Ctrl+I**) on the selected row to open its
  pane with icon-labeled **Logins**, **Notes**, **Secure notes**, and **Page**
  (edit details) tabs matching the row's content glyphs. A row's login, note,
  or secure-note glyph opens the matching tab. The pane header shows when the
  page was saved.
- **Linked logins & Secure notes:** Choose between **Built-in Local Vault**
  (Argon2id and AES-256-GCM, stored in the owner-only `tablibrary.vault`) or
  **Existing Manager** (KeePassXC, 1Password, Bitwarden, or custom —
  local HTTPS login associations stored outside `tablibrary.db` with
  profile-safe login opening and manager handoff). Extension fill uses a
  paired native messaging broker and never submits the form. The dashboard
  manages vault entries through authenticated loopback requests with an
  in-memory unlock token. **Open login** can reuse an exact destination in
  the connected browser profile when no profile is explicitly selected.
  In the built-in vault, **Add login** and **Add secure note** remain available
  while the vault is locked. Choosing either opens the unlock or setup flow,
  then resumes the requested action for the current page. Freeform secrets
  live in the **Secure notes** tab: one encrypted Markdown note per page with
  the same
  **Read**, **Edit**, **Split**, and formatting tools as Notes, hidden until you
  choose to show it, and never stored in `notesMarkdown`, searched, or sent to
  MCP.
- **Vault unlock steps:** the master passphrase decrypts the vault. After
  **Authenticator app** setup (scan the QR code or enter the setup key), unlock
  also asks for the 6-digit code.
  - **Unlock with Touch ID or Apple Watch** (macOS) or **Unlock with Windows
    Hello** (Windows) in Vault settings lets an approval alone unlock the vault
    for 30 days after your last passphrase unlock. The unlock dialog asks for
    the approval first; **Use master passphrase** switches back.
  - During a passphrase unlock, the approval can also stand in for the code.
  - The extension popup offers the same quick unlock.
  - The OS cancels the approval when you press Cancel, when the prompt is
    dismissed, or when the sensor is unavailable, such as with the Mac lid
    closed. The setting stays on; try again, or use the master passphrase.
  - The quick-unlock key lives in the login Keychain on macOS and in Windows
    Credential Manager on Windows; turning the setting off deletes it.
  - The app and extension lock separately. Inactivity, sleep, a locked screen,
    and switching to another user session end the unlock. Automatic locking
    clears revealed secrets and any unsaved secure-note text.
- **Page & category actions:** clicking a page title switches to the page's
  tab when it is already open in the connected browser profile; otherwise it
  opens the page in its resolved browser profile (inheriting
  `Page → Category → Library → System default`).
  Clicking anywhere else on a page row opens its page pane. Every page row,
  category header, and displayed-pages menu uses **⋮**; click it to open the
  action menu, or select a page and press **⌘K** (**Ctrl+K**). Menus do not open on hover.
  Page actions offer **`👤 ▾`** (one-time profile picker),
  **Copy**, and **Remove** above an `Opens in <profile> <browser>` footer;
  category titles filter to that category; category actions offer **`↗ ▾`**
  (profile dropdown with new-window grouping), **Pin/Unpin**, and **Edit**.
  Override badges appear only where a category or page sets its own profile,
  and each level's **Edit** dialog controls its saved default. A top-right
  padlock toggles Local Vault
  (`Vault unlock` / `Vault lock · ⌘⇧L` / `Ctrl+Shift+L`).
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

On Windows, the database is `%LOCALAPPDATA%\TabLibrary\tablibrary.db`.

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
- The database file is created with owner-only (`0600`) permissions on macOS.
  On Windows it inherits the owner-only access of `%LOCALAPPDATA%`; keep a
  custom `TABLIBRARY_HOME` in a folder only you can read. Original
  Chrome metadata and group records are preserved; each page has a stable
  `libraryId`.

### Recover pages and vault entries

1. Run `tablibrary backup` and `tablibrary vault backup /path/to/vault.backup`.
   Keep both files. The SQLite backup contains pages and ordinary notes in
   plaintext; the vault backup contains encrypted credentials, secure notes,
   and the links between them and saved pages.
2. On the receiving computer, close the extension and stop the app service before
   restoring. Run `tablibrary migrate-db --from /path/to/library-backup.db`.
   If a database exists, review it before using `--force`.
3. Run `tablibrary vault restore /path/to/vault.backup` and enter the backup's
   master passphrase at the prompt. Use `--replace` only to replace a vault
   you have backed up separately. If the matching SQLite backup is missing,
   `--entries-only` restores secrets without page links.
4. Open TabLibrary, unlock the restored vault, and verify a login and a secure
   note on their saved pages. Quick unlock (Touch ID or Windows Hello) must be
   configured on the receiving computer. Pairings do not travel with the
   backup. Create a new pair of backups on the receiving computer; its vault
   links use the receiving library's identity.

Restore authenticates every encrypted entry, page link, and TOTP seed. The
master passphrase cannot verify the separate recovery-key envelope; keep the
recovery key offline and verify it separately. An incorrect key, damaged record,
or different library leaves an existing vault intact.

### Previous passwords and deleted items

Changing a login's password keeps the old one. Open the login's editor and
choose **Previous passwords** to show, copy, or use any of the last five.

A deleted login, secure note, API token, or SSH key can be restored for 30
days: choose **Undo** right after deleting it, or **Vault settings → Recently
deleted → View…** later. **Erase** there removes it from the vault. Both stay
encrypted in the vault, including in vault backups, which keep an erased item
until they rotate out.

### Automatic vault backups

While the service runs, it saves an encrypted copy of a changed vault every day
as `backups/vault-<date>.backup` in your data directory and keeps the newest 14
(`backupRetention` in `config.json`; `0` keeps all). **Vault settings →
Backups** shows the last one and has **Back up now**.

To go back to a copy, stop the service, back up the current vault with
`tablibrary vault backup <path>`, then run
`tablibrary vault restore --replace <copy>` with the master passphrase the copy
was made with. If pages linked in it have since been removed, add
`--entries-only` to restore without page links. Pair the extension and turn on
quick unlock again if needed.

These copies are on the same disk as the vault. Copy them to another drive to
survive a lost or broken computer.

### Emergency kit

**Vault settings → Emergency kit → Create…** saves
`tablibrary-emergency-kit-<date>.html` for a person you trust. It holds every
vault entry, encrypted with a kit passphrase of at least 12 characters that
differs from your master passphrase (PBKDF2-SHA256, 600,000 iterations, and
AES-256-GCM). Creating it needs Touch ID, Windows Hello, or your master
passphrase. The file opens offline in any current browser; entering the kit
passphrase shows each entry with Show and Copy buttons. **Print recovery
sheet** then prints the date, file name, data folder, and backup and restore
commands, with blank lines for writing where the kit is kept and the
passphrases by hand. Make a new kit after changing important entries; a kit
does not update itself.

### Use more than one computer

TabLibrary has no sync service: each computer keeps its own library and vault.
To move between computers, hand the library over with backups and use one
computer at a time.

Never keep the data folder in Dropbox, iCloud Drive, OneDrive, or Google
Drive, and never point two computers' `TABLIBRARY_HOME` at the same folder.
The background service keeps `tablibrary.db` and its write-ahead log open, so
a sync client can copy a half-written database, and two computers writing the
same files leave conflicted copies that lose changes. Browser profiles in
`config.json`, extension pairings, and Touch ID / Windows Hello unlock belong
to one computer and do not move.

1. On the computer you are leaving, run `tablibrary backup`, copy the file it
   reports into a folder you sync, and run
   `tablibrary vault backup <synced folder>/tablibrary.vault.backup`.
2. On the computer you are moving to, close the extension and run
   `tablibrary service stop`. Keep a copy of its vault with
   `tablibrary vault backup <path>`, because restoring replaces it.
3. Run `tablibrary migrate-db --from <synced folder>/<library backup>.db --force`;
   the database it replaces is saved under `backups/` first. Then run
   `tablibrary vault restore --replace <synced folder>/tablibrary.vault.backup`
   and enter the master passphrase of the computer you left.
4. Run `tablibrary service start`, unlock, and check a login on its page.
   Turn on Touch ID / Windows Hello unlock and pair the extension again if
   needed, then delete the handoff files you no longer need.

Changes made on the receiving computer since its last handoff are replaced.
The vault backup stays encrypted with the master passphrase. The library
backup holds pages and ordinary notes in plaintext, so your sync provider
can read it; move it another way if that matters.

## Add pages from open Chrome/Edge windows

1. Install (or update) the
   [TabLibrary browser extension](../browser-extension/README.md) into each
   browser profile:
   ```sh
   tablibrary extension install --browser chrome   # or edge | brave | arc
   ```
2. Click the **TabLibrary** extension toolbar icon (`Alt+Shift+L` / `⌥⇧L`) and choose
   **Save pages**—this automatically connects that browser profile's
   extension ID and opens the import picker. (Or open **TabLibrary ▾ → Connect
   Chrome…** to connect manually.)
3. Select pages from all accessible windows. A page open in several tabs is
   listed once. Pages already saved in the target workspace (matched by URL,
   ignoring tracking parameters and trailing slashes) start unchecked;
   checking one updates its title instead of adding a copy. Browser pages
   (`chrome://`, `about:`), extension pages, local files, and TabLibrary
   itself also start unchecked; check them to save them. **New** selects new
   web pages only.
4. Choose a target workspace and default category for uncategorized pages and
   save. Existing categories and tags from JSON imports are retained.

You can also use **Save page** from the extension popup (a page already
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

Passkey hints come from the Passkeys Directory list bundled in
`ui/passkey-sites.json` (CC BY 4.0), so looking up a page sends nothing. The
Logins tab names a site that accepts a passkey and links to its setup guide;
the health report marks logins on those sites with **Passkey available**.
Refresh the list before a release with
`deno run --allow-net=passkeys-api.2fa.directory --allow-write=apps/tablibrary/ui/passkey-sites.json ops/release/update-passkey-sites.js`.

In Password health, **Change password** on a breached, weak, or reused login
opens the site's standard change-password address
(`/.well-known/change-password`) in the browser profile of a linked page. The app
does not contact the site itself, so it cannot tell whether the site supports
that address: if the page is not found, use **Open the sign-in page** on the same
row. Save the new password with the extension or the edit button; the old one
stays in the login's previous passwords.

The breach check is the app's only request to another service, and it is off
until you turn on **Vault settings → Breach check**. Then **Check for
breaches** in Password health sends the first 5 characters of each login
password's SHA-1 hash to `api.pwnedpasswords.com` with response padding,
and compares the rest on this computer. Logins found in known breaches are
marked **Breached ×N** until you close the dialog or edit the login. See
[Breach Check](../../product/decisions/and.261229.breach-check.md).

## Tests

```sh
cargo test --locked --manifest-path apps/tablibrary/Cargo.toml
deno test --allow-read --allow-write --allow-net=127.0.0.1 --allow-run=/bin/bash --allow-env apps/tablibrary/tests
deno test --allow-read --allow-write --allow-run=/bin/bash --allow-env apps/browser-extension/tests
```

On Windows, use `--allow-run` instead of `--allow-run=/bin/bash`.
