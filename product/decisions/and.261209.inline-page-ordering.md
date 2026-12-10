# Inline Category Page Ordering

- **ID:** `and.261209.inline-page-ordering`
- **Status:** Implemented
- **Date:** 2026-12-09
- **Scope:** `apps/tablibrary`

## 1. Context & Problem

Category cards and the library results bar exposed overlapping ordering
controls. A category-level Order action opened a separate ordering surface even
though the dashboard already provides a filtered page list, while pinned
categories received a stronger title background than unpinned categories.
The results toolbar also repeated clear-filter and library-edit actions already
available at the search field and selected-library controls.

## 2. Goals & Non-Goals

### Goals

- Order pages inside the existing category-filtered page list.
- Keep category ordering scoped to the library results bar.
- Make temporary ordering explicit with Save/Cancel actions.
- Keep one edit, filter-clear, and page-order entry point per surface.
- Preserve a category's pinned state with a pin glyph and border only.

### Non-Goals

- Changing category ordering persistence.
- Adding a separate page-order field to the storage schema.

## 3. Accepted Design

- Clicking a category title filters to that category's pages. The category menu
  does not repeat the Filter action.
- When exactly one category is filtered and its pages come from one library,
  the library-bar ordering icon enters page ordering.
- With multiple categories filtered, the library-bar ordering menu sorts pages
  inside each category card without changing category order.
- Page ordering uses the existing two-line page rows with drag handles and
  up/down buttons. It hides row action menus while active.
- The library bar shows Save order and Cancel while ordering. Save rewrites
  the selected category's page segment in the library document; Cancel
  discards the temporary order.
- The previous Categories or Pages view is restored after Save or Cancel.
- Filtering changes, library changes, or removal of the active category end
  ordering and restore the prior view.
- The search field's clear control removes active filters. The results toolbar
  does not repeat that action or the selected-library Edit action.

## 4. Consequences & Risks

- Page order remains backward compatible because it uses the existing page
  array position and requires no schema migration.
- Saving page order is optimistic-concurrency checked by the standard
  versioned library write.
- A single-category view is required before page ordering, so ordering remains
  unambiguous across libraries.
