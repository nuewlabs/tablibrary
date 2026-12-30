# Profile Opening & Action Menu UX

- **ID:** `and.261202.profile-opening-ux`
- **Status:** Implemented
- **Date:** 2026-12-02
- **Scope:** `apps/tablibrary`

## 1. Context & Problem

TabLibrary tracks pages saved across multiple browser profiles and Edge
workspaces, but opening pages into the right profile has three gaps:

1. **Library-only defaults:** only a library can store an `openTarget`. Pages
   and categories inside a mixed library cannot keep their own default profile
   or override a library default back to the system browser.
2. **Duplicate row and card controls:** page rows and category headers render a
   floating hover icon bar on desktop and a separate `⋯` button on touch and
   narrow viewports. Showing both patterns creates visual friction, and the
   hover bar includes an extra "Open in browser" button even though clicking a
   page title already opens the page.
3. **Single-target bulk opening and silent fallbacks:** opening a category or
   search result assumes one target profile instead of respecting per-page
   saved profiles, and unavailable profiles have no dedicated prompt before
   opening.

## 2. Goals & Non-Goals

### Goals
- Support saved opening defaults at all three levels — library, category, and
  page — with clear inheritance and minimal visual noise.
- Provide fast one-time profile overrides for a single page, a category, a
  library, or search results without changing saved settings.
- Keep default-profile editing inside each level's Edit dialog so there is one
  place to manage saved settings.
- Use a single always-visible vertical `⋮` menu trigger across page rows,
  category headers, and displayed-pages actions that opens on click and
  supports keyboard access.
- Fall back gracefully down `Page → Category → Library → System default` when a
  saved profile is unavailable, avoiding blocking modals during opening.

### Non-Goals
- Opening pages or action menus on hover.
- Changing SQLite table schemas or requiring a database migration.

## 3. Accepted Design

### 3.1 Three-level profile inheritance

Every page resolves its opening target from most specific to broadest:

`Page setting → Category setting → Library setting → System default`

| Level | Stored field | Possible values |
| :--- | :--- | :--- |
| **Library** | `workspace.openTarget` | Omitted (`System default`) or `{ browserId, profileId?, workspaceId? }` |
| **Category** | `workspace.categoryOpenTargets[name]` | Omitted (`Inherit`), `"system"`, or `{ browserId, profileId?, workspaceId? }` |
| **Page** | `tab.openTarget` | Omitted (`Inherit`), `"system"`, or `{ browserId, profileId?, workspaceId? }` |

- All fields live in the existing `workspaces.extra` and `pages.extra` JSON
  columns, so exports, snapshots, and restores preserve them without a schema
  migration.
- **Category mutations:**
  - Renaming or moving a category carries its `categoryOpenTargets` entry.
  - Merging into an existing category preserves the destination category's
    setting; individual pages keep their own overrides.
  - Deleting a category removes its `categoryOpenTargets` entry.
  - Merging libraries copies non-conflicting category overrides into the
    destination library.

### 3.2 Exception-only badges

- **Library header:** when viewing a single library (and browser profiles or a
  library target exist), the status bar shows a clickable `Default: <profile>`
  badge representing the library baseline.
- **Category headers & page rows:** show a profile badge only when the category
  or page defines its own setting (not when inheriting). On page rows, the
  override badge sits at the right end of the URL line beside the page details
  button and saved age, so long URLs never clip it.
- Clicking any profile badge opens that level's Edit dialog and focuses its
  **Opens in** control.

### 3.3 Page-row actions and click-open menus

- **Page title click:** clicking a page title opens it in its resolved saved
  profile. Cmd/Ctrl-click retains the browser's background-tab behavior.
- **Page pane:** clicking outside the title and other controls on a page row
  opens its page pane. Each row also has a visible **Page** button. The pane
  closes only on its Close button or `Esc`; clicking outside it keeps it open.
- **Keyboard actions:** **Enter** opens the selected page, **Cmd/Ctrl+I** opens
  its pane, **Cmd/Ctrl+K** opens its action menu, and **Cmd/Ctrl+Enter** opens
  the page in a background tab when the extension is connected. Cmd is used on
  macOS and Ctrl on Windows/Linux. On macOS, Ctrl-click remains the browser's
  secondary-click gesture.
- **Action menus:** page rows and category headers always display `⋯` (muted at
  rest, full contrast on hover, focus, or when open). Click `⋯` to open the
  menu and move focus into it; click it again or press `Esc` to close it. Menus
  do not open on hover.
- **Shortcut hints:** the row menu trigger shows **Cmd/Ctrl+K** in its tooltip;
  the **Page** action shows **Cmd/Ctrl+I** in the menu.
- **Responsive menu layout:**
  - Actions render as compact horizontal icon-only tiles with instant tooltips
    (`data-tip`) when space allows, and stack vertically with text labels via a
    CSS container query (`@container`) when the menu is narrow.
  - **Page menu:** **`👤 ▾`** (opens the one-time profile dropdown), **Page**,
    **Copy**, **Remove**, plus a footer line showing where clicking the title
    opens the page.
  - **Category menu:** **`↗ ▾`** (opens the profile dropdown with new-window
    grouping), **Filter**, **Edit**, **Order**, plus a footer showing the
    resolved profile (or dot-coded per-profile chips when pages in the category
    resolve to multiple profiles).
  - **In-place profile picker:** displays a remembered **Open in a new window**
    (or **Group tabs in a new window** with the Chrome extension) checkbox for
    multi-page opens, a **Saved profiles** option summarizing resolved
    destinations, `System default`, browsers with two-line profile entries (name
    on line 1, lighter email on line 2), indented Edge workspaces, a `✓ Saved`
    pill on the active default, and a Back button (`Esc` or `Backspace`).
    Picking a profile opens immediately without changing saved settings.
    **Manage browser profiles** stays in the search command palette (`>`) and
    permission notices rather than repeating across every dropdown and dialog.
- **Consistent multi-page `↗ ▾` dropdown button:**
  - Category menus and the status bar for displayed/search results share the
    same single icon button **`↗ ▾`**: clicking it always opens the profile
    dropdown where you can toggle new-window grouping and pick **Saved
    profiles** or any specific profile to open immediately.

### 3.4 Editing saved defaults

- **Edit Library**, **Edit Category**, and **Edit Page** each include an
  **Opens in** selector.
- **Edit Page** and **Edit Category** display a live `Library › Category › Page`
  inheritance chain that highlights the active winning level (or amber warning
  for an unavailable profile) as the user changes library, category, or target.
- Saving an Edit Page form while an unavailable profile remains selected shows
  an inline error and prompts choosing an available profile or `Inherit`.

### 3.5 Unavailable profiles & multi-profile bulk opening

- **Graceful fallback on open:** when opening a single page or a multi-page
  batch, `resolveEffectiveOpenTarget` walks `Page → Category → Library → System
  default` and opens in the first available target without blocking on a modal.
  Unavailable overrides remain marked `(not found)` on badges and in Edit
  dialogs so they can be updated anytime.
- **Zero-modal bulk opening:** clicking **`↗ ▾`** always opens the profile
  dropdown with the remembered new-window/grouping checkbox; picking **Saved
  profiles** or any specific profile immediately opens the pages. Each distinct
  profile opens via its own `/api/open` request, and the 50-page cap surfaces
  directly in the toast when reached.

## 4. Consequences & Risks

- **No schema migration:** storing `categoryOpenTargets` and `tab.openTarget`
  in `extra` JSON columns keeps existing databases, exports, and snapshots
  backward compatible.
- **Keyboard access:** **Enter** opens the selected page, **Cmd/Ctrl+I** opens
  its pane, **Cmd/Ctrl+K** opens its action menu, and **Cmd/Ctrl+Enter** opens a
  background tab when the extension is connected. The visible **Page** and `⋯`
  buttons remain reachable by keyboard across desktop and touch viewports.
- **Discovery dependency:** availability checks only flag a profile as
  unavailable after `/api/browsers` has successfully loaded, preventing false
  warnings while browser discovery is in flight or unavailable.
