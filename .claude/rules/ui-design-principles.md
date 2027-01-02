---
paths:
  - "apps/tablibrary/*.html"
  - "apps/tablibrary/*.css"
  - "apps/tablibrary/*.js"
  - "apps/tablibrary/ui/*.js"
  - "apps/browser-extension/extension/*.html"
  - "apps/browser-extension/extension/*.css"
  - "apps/browser-extension/extension/*.js"
  - "apps/browser-extension/extension/popup/*.js"
---

# TabLibrary UI Design Principles

## 1. Minimalism & Surface Allocation

- **Minimalist header and results context bar:** The header holds the brand on
  the left, the unified search/library/command box in the center, and the
  single vault lock toggle on the right. Directly above the results sits a
  compact library selection bar showing the selected library chip(s) with the
  library context menu (`⋮`) immediately to the right. A selected library's
  chip and browser-profile control open library editing without duplicating an
  Edit action in the results toolbar.
- **Search popup owns search, library switching, and commands:** The search
  popup includes mode tabs with shortcut tooltips for **Search & Filters**
  (`⌘/` / `Ctrl+/` — quick filters with counts for Open, Has login, Notes, Secure
  notes, Pinned, Needs review, and Duplicates, plus categories and operators),
  **Libraries** (`⌘;` / `Ctrl+;` — single/multi-library selection and library
  management commands), and **Commands** (`⌘>` / `Ctrl+>` — global actions with
  keyboard shortcuts; the **Vault** group lists everyday vault commands, and
  export, backup, and recovery ones appear once typed), with `Esc to close` in the tab bar and no redundant
  footer. The popup stays open after selecting filters or libraries so users
  can compose multiple changes, closes on `Esc` or clicking outside, and never
  auto-opens on page refresh, focus-in, or blur.

## 2. Icon-First Controls & Tooltips

- **Icons over text labels:** Controls use common, familiar icons whenever an
  unmistakable icon exists (`⋮` menu, pane inspector icon for Page details,
  key for logins, folded note for Markdown notes, padlock for secure notes,
  copy, trash, sort).
- **Labeled tooltips with shortcuts:** Every icon-only control carries a
  tooltip (`data-tip`) and accessible name (`aria-label`) naming the action,
  followed by its keyboard shortcut when one exists (for example, `Page details
  · ⌘I`, `Page actions · ⌘K`, `Vault unlock · ⌘⇧L`, `Vault lock · ⌘⇧L`), paired
  with `aria-keyshortcuts`.
- **Text labels where clarity demands them:** Primary dialog and form buttons
  (**Save**, **Cancel**, **Unlock**, **Remove**), menu list items, and tabs
  use text labels.

## 3. Iconography & Semantic Color Language

- **Unified 24×24 SVG grid:** Icons use a `24×24` viewBox with rounded stroke
  geometry (`stroke-width: 1.75`, `stroke-linecap: round`,
  `stroke-linejoin: round`).
- **Vertical three-dot menu trigger (`⋮`):** Extended and context menus across
  page rows, category cards, and libraries use a vertical three-dot SVG.
- **Canonical content glyphs and semantic tints:**
  - **Logins:** horizontal key (round bow left, horizontal shaft, downward
    teeth) in a soft violet tint; displays a tabular count when a page has more
    than one login.
  - **Notes:** folded note with short lines in a soft blue tint.
  - **Secure notes:** rounded padlock in a soft emerald tint.
  - **Page pane:** right-sidebar inspector icon.
- **Consistent order and pane tab icons:** Page content chips follow the Page
  Pane tab order (**Logins → Notes → Secure notes**), and each Page Pane tab
  displays the matching tinted icon beside its label (**Logins** key, **Notes**
  note, **Secure notes** padlock, **Page** pencil) to preserve the visual
  association when the pane opens and closes.

## 4. Two-Line Page Row Anatomy

- **Line 1 (title):** Live green dot when open in a browser tab, full-width
  clean title, and optional monospace ID token (`#4521`, `ENG-412`).
- **Line 2 (URL and chips):**
  - Two-tone URL (higher-contrast host, quieter path; path-only under domain
    groups) that truncates before sibling chips and displays the full URL in a
    wrapping tooltip on hover.
  - Content chips beside the URL in **Logins → Notes → Secure notes** order,
    followed by compact flags (`×N`, `stale`) and active search-hit tags.
  - Single-line page profile override pill only when the page overrides its
    inherited target.
- **Right-edge action cluster:** The **Page details** pane icon sits directly
  to the left of **`⋮`**, vertically centered across both lines and visually
  quiet until hover, selection, or focus.
- **Page Detail Pane owns secondary metadata and clean login cards:** Saved
  date/time, full URL, browser profile selection (`Browser profile` field on
  the Page tab), and editing controls live inside the Page Detail Pane. Its
  header URL is a link that opens the page exactly as its row title does, and
  plain text when a browser cannot open it from a web page. The
  header aligns the Expand/Compact and Close (`Close · Esc`) icon buttons side
  by side. In the Logins tab, subtle **Add login** and **Link login**
  template cards lead the list (the second only when the vault may hold a login
  to link); page-scoped login cards omit avatars and redundant page title/host text,
  display the username as plain text (with a second line only for a custom
  label, different host, or path scope, and an `SSO` pill for SSO entries), and
  place Copy username (`copy`), Copy password (`key`), Copy one-time code
  (`timer`, only when the login stores a setup key), Edit (`edit`), and Unlink
  from page (`unlink`) as
  right-aligned icon-only buttons with tooltips (without duplicating the page's
  browser profile strip or Vault lock control). API token and SSH key cards
  lead with their label and a kind pill, and offer Copy API token / Copy SSH
  key (`key`), Copy run command (`terminal`), Edit, and Unlink. A quiet passkey hint
  below the cards names a site on the bundled passkey list and links to its
  setup guide.
- **Linking logins and pages works from either side:** An unlocked Logins tab
  offers up to three saved logins for the page's exact HTTPS origin under
  **Saved for this site**, each with a **Link** button. Every row in the Logins
  view has a **Link to page…** icon (`link`), and its **Without a page** filter
  lists logins that match a saved page first. Both sides open one search picker that lists
  same-site matches first. Matching never spans related domains. Linking needs
  no confirmation; unlinking asks with **Confirm unlink** on the same button, as
  Delete does. Both offer **Undo** in the toast.
- **Login pane:** A login opens from the Logins view in a right-hand pane like a
  page's, with **Details** (its fields) and **Pages** (linked pages with unlink,
  then a search to link another). It loads secrets only for **Details**, asks
  before dropping unsaved changes, and empties its form on close and on lock.
  Where another pane or dialog is already open, the same form shows in a popup.
  Saving a login never changes its links.
- **Logins view:** **Pages | Logins** at the start of the library selection bar
  switches the main screen; it shows only when Local Vault is set up. Logins use
  the page row layout: name, then username and site (or **No website**), then
  an **N pages** chip that opens the login's **Pages** tab, then icon actions.
  A login without a page offers the saved page on its site in that place, linked
  in one click. Clicking a row opens the login pane, so rows have no edit icon.
  Filter chips replace the library controls, and
  the search box searches the view shown. Login searches never enter the address
  bar, and a locked vault shows only **Unlock**: no names, counts, or filters.
- **Clean site tiles:** Site tiles show cached favicons or theme-adapted letter
  tiles. Page-type icons (PR, document) appear on nested domain-group rows
  where the repeated site icon is omitted.

## 5. Context Menus & Interaction Model

- **Click-open menus:** Page, category, and library menus open on click or
  keyboard shortcut, never on hover.
- **Horizontal icon page menu (`⋮`):** Page context menus present a horizontal
  strip of icon-only actions with tooltips and a plain destination footer
  (`Opens in <profile> <browser>`). Each row action appears in one place—either
  directly on the row or inside `⋮`.
- **Keyboard and pointer bindings:**
  - Title click or `Enter`: open page (reusing an open tab when present).
  - `⌘`/`Ctrl`+click or `⌘`/`Ctrl`+`Enter`: open in a background tab.
  - Row click (outside links/controls), Page pane icon, or `⌘I` / `Ctrl+I`:
    open Page Pane.
  - `⋮` or `⌘K` / `Ctrl+K`: open page action menu.
  - `↑`/`↓`: move row selection; `Esc`: dismiss active popup, menu, or pane.
- **Page Pane dismissal:** The Page Pane closes only on its Close button or
  `Esc`; clicking outside it keeps it open.

## 6. Vault Unlock & Lock Strategy

- **Zero chrome when inactive:** Omit vault lock controls when Local Vault is
  uninitialized or an external password manager is active.
- **Just-in-time unlock:** Regular browsing and Markdown notes operate while
  locked. Accessing a Login or Secure Note chip or tab prompts unlock in place
  (Touch ID, Windows Hello, or passphrase).
- **Single top-right lock toggle (`⌘⇧L` / `Ctrl+Shift+L`):**
  - **Locked:** quiet monochrome closed-padlock icon with tooltip `Vault unlock
    · ⌘⇧L` for 1-click proactive unlock.
  - **Unlocked:** calm emerald open-padlock pill with a live dot and tooltip
    `Vault lock · ⌘⇧L`, providing ambient awareness and 1-click immediate
    locking without a confirmation dialog.
- **Redundant safety:** Mirror **Lock/Unlock Local Vault** in the commands
  popup (`>`) and auto-lock on idle timeout, system sleep, and screen lock.

## 7. Extension Popup

- **Self-contained page actions:** Logins, inline Markdown notes (**Save** /
  **Cancel**, editable while locked), and secure notes are created and edited
  inside the extension popup.
- **App handoff scope:** Unsaved pages use **Save page** to choose library and
  category in TabLibrary; saved pages offer **Open in TabLibrary** for
  full-width editing.

## 8. Themes, Hierarchy & Accessibility

- **Dark and Light parity:** Express surfaces, borders, semantic chip tints,
  tooltips, and letter-tile colors through CSS custom properties with a 3-tier
  surface scale (canvas, card, recessed) and subtle top-edge highlights in dark
  mode.
- **One palette:** Shared colors live only in `apps/tablibrary/design-tokens.css`,
  which the dashboard and extension popup both load first; `styles.css` and
  `popup.css` define only tokens specific to their surface.
- **Pinned prominence:** Users pin any category to the top of its library and
  customize pin order in **Order categories**. When **All libraries** is
  selected, pinned categories lead in ascending library-name order followed by
  each library's pin order, styled with a pin glyph and subtle accent border.
- **Shared categories:** Sharing controls appear only with two or more
  libraries. A shared category shows a small share glyph beside its title; its
  menu holds one sharing action, and **Shared categories…** in the Libraries tab
  and Commands opens the list. Renames state how many pages and libraries
  change before saving.
- **Organize:** One **Organize…** command opens every organizing flow. A run
  starts with few choices and good defaults, and its review groups changes
  (Names, New, Filing, Cleanup) with one checkbox per group that opens to its
  pages. The banner for a finished run shows in every view.
- **Ordering scope:** Clicking a category title filters to that category's page
  list. The category menu does not repeat the Filter action. The library-bar
  ordering icon enters temporary drag-and-arrow page ordering for that category,
  with Save/Cancel in the library bar. With multiple categories filtered, page
  sorting applies inside every visible category card. **Order categories**
  remains library-scoped and lives in the library-bar ordering menu when no
  category is filtered.
- **Typography and overflow:** Use native system sans/mono fonts,
  `tabular-nums` for counts and dates, and `min-width: 0` + ellipsis truncation
  so long titles, URLs, and profile names stay cleanly aligned.
- **Accessibility:** Provide visible `:focus-visible` states alongside
  `aria-label`, `aria-expanded`, `aria-selected`, and `aria-keyshortcuts`.
