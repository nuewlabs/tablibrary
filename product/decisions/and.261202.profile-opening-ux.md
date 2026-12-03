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
- Replace duplicate hover icon bars with a single always-visible `⋯` trigger
  that opens smoothly on mouse hover and pins on click.
- Never silently open a page in the wrong profile when its saved profile is
  unavailable.

### Non-Goals
- Opening pages on hover without a click.
- Adding a row-wide hover trigger for context menus (resting on a row while
  reading or clicking a title should stay quiet).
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
  override badge aligns in a right-hand cluster beside the saved age and `⋯` so
  long domains never clip it.
- Clicking any profile badge opens that level's Edit dialog and focuses its
  **Opens in** control.

### 3.3 Always-visible `⋯` and hover-to-open menus

- **Page title click:** clicking a page title opens it in its resolved saved
  profile.
- **Single trigger:** page rows and category headers always display `⋯` (muted
  at rest, full contrast on hover, focus, or when open). The desktop hover icon
  bars on rows and category cards are removed.
- **Mouse hover behavior:**
  - Resting a mouse pointer on `⋯` opens the menu after `150 ms` (`75 ms` when
    switching from another hover-opened menu) without moving keyboard focus.
  - Moving across the gap between `⋯` and the menu keeps the menu open via an
    invisible hover bridge.
  - Leaving both `⋯` and the menu closes it after `250 ms`. Scrolling closes a
    hover-opened menu immediately.
  - Clicking `⋯` pins the menu open and moves focus into it; clicking again or
    pressing `Esc` closes it.
  - Touch and keyboard users open the menu via tap or `Enter`/`Space`.
- **Responsive menu layout:**
  - Actions render as horizontal icon-plus-label tiles with instant tooltips
    (`data-tip`) when space allows, and stack vertically via a CSS container
    query (`@container`) when the menu is narrow.
  - **Page menu:** **Open in…** (profile icon), **Copy**, **Edit**, **Remove**,
    plus a footer line showing where clicking the title opens the page.
  - **Category menu:** split **Open all | ▾**, **Filter**, **Edit**, **Order**,
    plus a footer showing the resolved profile (or dot-coded per-profile chips
    when pages in the category resolve to multiple profiles).
  - **In-place profile picker (`Open once in`):** displays `System default`
    followed by browsers, two-line profile entries (name on line 1, lighter
    email on line 2), indented Edge workspaces, a `✓ Saved` marker on the
    page's current default, a Back button (`Esc` or `Backspace`), and a
    `Manage profiles…` link. Picking a profile opens once without changing
    saved settings.
- **Consistent multi-page `Open all | ▾`:**
  - Category menus, library actions, and the status bar for displayed/search
    results all offer the same split **Open all | ▾** pattern: the primary
    button opens pages in their saved profiles, and `▾` opens the one-time
    profile picker.

### 3.4 Editing saved defaults

- **Edit Library**, **Edit Category**, and **Edit Page** each include an
  **Opens in** selector with a `Manage profiles…` shortcut.
- **Edit Page** and **Edit Category** display a live `Library › Category › Page`
  inheritance chain that highlights the active winning level (or amber warning
  for an unavailable profile) as the user changes library, category, or target.
- Saving an Edit Page form while an unavailable profile remains selected shows
  an inline error and prompts choosing an available profile or `Inherit`.

### 3.5 Unavailable profiles & multi-profile bulk opening

- **Unavailable single page:** if a page's resolved profile is not among the
  currently discovered or configured browser profiles (once browser discovery
  has loaded), clicking it opens a prompt to choose a one-time profile or jump
  to **Edit page** to update its default. It never silently falls back to
  another profile.
- **Multi-profile bulk opening:** the bulk open dialog defaults to **Each
  page's saved profile**, previews the per-profile groups with page lists, and
  lets the user override all pages to one profile for that open only. If any
  group targets an unavailable profile, an inline selector inside that group
  must be resolved before **Open** is enabled. Each distinct profile opens via
  its own `/api/open` request.

## 4. Consequences & Risks

- **No schema migration:** storing `categoryOpenTargets` and `tab.openTarget`
  in `extra` JSON columns keeps existing databases, exports, and snapshots
  backward compatible.
- **Clean keyboard access:** because `⋯` is always visible in the DOM, keyboard
  navigation (`Enter` on the selected row still opens the page, and `⋯` is
  reachable and focusable) works consistently across desktop and touch
  viewports.
- **Discovery dependency:** availability checks only flag a profile as
  unavailable after `/api/browsers` has successfully loaded, preventing false
  warnings while browser discovery is in flight or unavailable.
