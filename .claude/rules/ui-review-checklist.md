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

# UI Change Review Checklist

- **Surface discipline:** Header stays minimal (brand, unified
  library/search/command box, vault lock toggle); selected library chip(s) sit
  at the top of the results with contextual controls; the search popup holds
  **Search & Filters**, **Libraries**, and **Commands** tabs, stays open after
  selection until `Esc` or click-outside, and never auto-opens on refresh,
  focus-in, or blur.
- **Icons and tooltips:** Controls use familiar `24×24`-grid icons over text
  where clear. Every icon-only control has a labeled tooltip (`data-tip`),
  shortcut hint when applicable, `aria-label`, and `aria-keyshortcuts`.
- **Menus:** Extended and context menus use vertical `⋮`, open only on click or
  shortcut, never duplicate actions already directly on the row, and show a
  plain `Opens in <profile> <browser>` footer.
- **Page rows:** Two lines (full-width title on Line 1; two-tone truncating URL
  with full-URL tooltip + chips on Line 2), chips ordered **Logins → Notes →
  Secure notes**, secondary metadata in the Page Detail Pane, and Page Pane
  icon directly left of `⋮`.
- **Vault UX:** Regular notes work while locked; secrets unlock just-in-time on
  access; top-right toggle uses simple `Vault unlock` / `Vault lock` tooltips
  with `⌘⇧L` and locks in one click.
- **Themes and overflow:** Verify Dark and Light themes at desktop and narrow
  widths; long titles, URLs, and profile pills stay single-line and never clip
  sibling controls.
- **Local-only and release build:** Zero external requests or build tools;
  rebuild the Rust release binary before Chromium E2E runs.
