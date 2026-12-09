# Scannable Page Rows

- **ID:** `and.261126.scannable-page-rows`
- **Status:** Implemented
- **Date:** 2026-11-26
- **Scope:** `apps/tab-library`, `apps/browser-extension`
- **Design mock:** [Tab Library scanning mock](https://claude.ai/artifact/RE635fpc89vytfPL5yHsh2)

## 1. Context & Problem

Every page row shows a colored letter tile, the page title exactly as the
browser saved it, and the domain and path. Finding one page in a card or a
result list means reading every title:

1. **No visual anchor per site:** the letter tile repeats for every site
   starting with the same letter, and its color carries no meaning.
2. **No visual anchor per kind of page:** a pull request, a ticket, a
   spreadsheet, and a dashboard look identical.
3. **Noisy titles:** saved titles end in site suffixes (`· GitHub`,
   `- Google Docs`, `- Jira`) and bury identifiers (`#4521`, `PROJ-1182`) in
   the middle of the text.
4. **Repetition:** a card holding several pages from one site repeats the same
   domain on every row.
5. **Hidden state:** duplicates, stale pages, how long ago a page was saved,
   and whether it is already open in the browser are invisible in the row.

## 2. Goals & Non-Goals

### Goals
- Let a person find a page by glancing at shapes, colors, and short
  identifiers instead of reading every title.
- Keep the local-only privacy promise: no request to any site or icon service.
- Show a signal only when the page has it; rows without a signal look calm.

### Non-Goals
- Page screenshots or preview images. They need each page fetched or captured,
  and pages behind a sign-in would show a sign-in screen.
- Changing stored titles. Title cleanup is display-only.
- Backfilling saved dates for pages saved before this change.

## 3. Accepted Design

### 3.1 Row signals

| Signal | Rule |
| :--- | :--- |
| **Site icon** | The site's icon in a neutral tile. Without a stored icon, the colored letter tile stays. |
| **Page type** | A small badge on the icon tile for pull requests, issues, tickets, docs, sheets, dashboards, searches, PDFs, and videos. Unknown kinds get no badge. |
| **Clean title** | Site suffixes are removed and a recognized identifier moves into a monospace token (`#4521`, `PROJ-1182`). The full saved title shows on hover. |
| **Open now** | A green dot before the title when the page is open in a browser tab. |
| **Badges** | `×N` when the same URL is saved N times in view; `stale` when the page carries the `stale` tag. |
| **Tag colors** | Each tag keeps one color everywhere. Tags show while searching, as before. |
| **Saved age** | A short age at the right end of the URL line (`4h`, `2d`, `3w`, `4mo`, `1y`); `—` for pages saved before this change. The full date shows on hover. |
| **Page content** | Glyph-only chips after the URL: a note glyph, a key glyph (with a count above one login), and a lock glyph for a secure note. Each opens the matching page pane tab. |

### 3.2 Card and list layout

- **Domain groups:** inside a category card, 3 or more shown pages from one
  domain collapse under a single header with the site icon, the domain, the
  page count, and a collapse toggle. Grouped rows drop the repeated icon and
  domain and show the page-type icon instead.
- **Two-line rows:** the first line holds the title alone so it uses the full
  width. The second line shows the two-tone URL without its scheme or `www.`,
  then tinted content chips ordered **Logins → Notes → Secure notes**, category,
  badges, tags, and any page profile override pill. The page-pane inspector icon
  and vertical `⋮` page menu sit together at the row's right edge. Saved date
  appears in the Page Detail Pane header. The URL truncates before the chips,
  and hovering it shows the full URL.
- **Grouped rows:** rows under a domain group show only the URL path.
- **Density:** the Ordering menu offers **Comfortable** (default) and
  **Compact** rows. The choice is remembered per browser.

### 3.3 Site icons stay local

- The browser extension reads each tab's icon from the browser's own favicon
  cache (`favicon` permission, `_favicon` API), never from the network.
- The live tab snapshot carries one icon per domain (`siteIcons`, a map from
  hostname to a `data:image/…;base64` URI of at most 16 KB).
- Icons live in a `site_icons` table keyed by hostname, outside the library
  document, its revisions, and its snapshots.
- The dashboard loads icons with `GET /api/icons` and saves new ones with
  `PUT /api/icons` (token-protected, merge by hostname, at most 500 icons per
  request).
- Each time the dashboard loads, it asks the extension
  (`TAB_LIBRARY_SITE_ICONS`, at most 500 page URLs) for the cached icons of
  saved sites that have none yet, so existing pages get icons without being
  imported again.
- A site the browser has no cached icon for keeps the letter tile.

### 3.4 Open now

- The extension answers `TAB_LIBRARY_OPEN_URLS` with the `http:`/`https:` URLs
  of every open tab, under the same sender checks as the existing messages.
- The dashboard asks on load and whenever its window regains focus, and
  matches pages by canonical URL.
- Without the extension, the dot never shows.

### 3.5 Saved date

- New pages record `savedAt` (ISO 8601 UTC) when added in the dashboard,
  imported, added through `POST /api/ws/<handle>/pages`, or added through MCP.
- `savedAt` is an ordinary page field: it travels with exports, snapshots, and
  restores.

### 3.6 Icon buttons and tooltips

- Buttons use a common, familiar icon instead of a text label whenever such an
  icon exists (page-pane icon for details, `⋮` for more actions, key for logins,
  note for notes, lock for secure content).
- Every icon-only control has a tooltip and an accessible name that say what
  it is in words. When the control has a keyboard shortcut, the tooltip adds it
  after a middle dot (`Page details · ⌘I`, `Page actions · ⌘K`, `Vault unlock ·
  ⌘⇧L`, `Vault lock · ⌘⇧L`).
- Text labels stay for primary actions in dialogs and forms (**Save**,
  **Cancel**) and wherever no familiar icon exists.

## 4. Consequences & Risks

- **Extension update required:** the `favicon` permission and the
  `TAB_LIBRARY_OPEN_URLS` message ship in extension 2.1.0, which needs Chrome
  104 or later and a reload in the browser's extensions page.
- **Default-icon filtering:** the browser returns a generic globe for sites it
  has no icon for; the extension compares against that globe and skips it.
- **Title rules are heuristics:** an unfamiliar site keeps its title unchanged
  unless its last title segment names the site's own domain.
- **Legacy dates:** existing libraries show `—` for every page until pages are
  re-imported or added.
