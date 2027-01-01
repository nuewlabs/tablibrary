# Logins View on the Main Screen

- **ID:** `and.270101.logins-view`
- **Status:** Proposed
- **Date:** 2027-01-01
- **Scope:** `apps/tablibrary`
- **Builds on:**
  [Page Notes & Linked Login Credentials](./and.261206.page-notes-and-credentials.md),
  [Credential Roadmap](./and.261229.credential-roadmap.md)

## 1. Summary

Add a **Logins** view to the main screen, beside the pages. It lists every
login in Local Vault and is searched with the same search box. It replaces the
**Logins without a page** dialog, which becomes one of its filters.

## 2. Context & Problem

- **There is no list of all logins.** A linked login shows only in its page's
  **Logins** tab, so finding it means knowing which page it is on. **Logins
  without a page** shows the rest. Together they cover everything, but no
  single place does.
- **Search finds pages, not logins.** The **Logins** quick filter and
  `is:login` list pages that have a login. Searching for a username finds
  nothing.
- **Imports made the gap larger.** CSV import can add hundreds of logins at
  once, many on no saved page.
- **An earlier answer was removed.** A **Local Vault** dialog listed all logins
  and secure notes. It was removed in #12 because a separate dialog duplicated
  and cluttered the main screen. That was before CSV import existed.
- **Secure notes can be lost from view.** Removing a page keeps its secure note
  in the vault, but no screen shows a secure note without a page.

## 3. Goals & Non-Goals

### Goals

- Find any login by name, username, or site, linked or not.
- One list of logins, with one set of actions.
- Learn nothing new: the same search box, keys, and row layout as pages.
- Show nothing about logins while the vault is locked.

### Non-Goals

- Mixing logins into page search results.
- Searching passwords, one-time code keys, or secure note text.
- Folders, tags, or libraries for logins.
- Merging **Password health** into this view. Its findings could become filters
  later.
- Changes to the extension popup, which stays focused on the current page.

## 4. Options Considered

| Option | Tradeoff | Verdict |
| :--- | :--- | :--- |
| **A. Keep the dialog, list all logins in it** | Smallest change, but brings back the dialog removed in #12, with its own search box over the main one. | Rejected |
| **B. Show logins in page search results** | One search for everything, but results change with the lock, and usernames appear while someone looks for a page, such as when sharing a screen. | Rejected |
| **C. A Logins tab in the search popup** | Reuses the popup, but it is for choosing filters and commands, and is too small for a working list with row actions. | Rejected |
| **D. A view on the main screen** | Room for the list, one search box, and it replaces a dialog. Adds a switch to the main screen. | **Proposed** |

## 5. Design

### 5.1 Layout

```text
[ Search 128 logins…                                       ]  [lock]
( Pages | Logins )   [All 128] [Without a page 12] [API tokens & keys 4]

  ada@acme.example        Acme work · app.acme.example     2 pages
                                         [copy] [key] [edit] [link]
  guest                   Wi-Fi office · No website        No page
                                         [copy] [key] [edit] [link]
```

- **Pages | Logins** sits at the start of the results bar. It appears only when
  Local Vault is set up and no external password manager is active, so people
  without a vault see no change.
- Libraries hold pages, not logins, so the library chips, browser profile, and
  page actions are hidden in this view. They return unchanged with **Pages**.
- Rows are sorted by name. With **Without a page** on, logins that match a saved
  page come first, as in the dialog today.

### 5.2 Rows

- Line 1 is the username, or the label when there is none, with a pill for SSO,
  API tokens, and SSH keys. Line 2 is the label and site, or **No website**.
- **2 pages** opens a menu of the linked pages. Choosing one opens its page pane
  on the **Logins** tab. Each has an unlink button that asks to confirm.
- Actions are the ones on today's cards, plus **Link to page…**.
- Clicking a row, or `Enter` on it, opens **Edit login**.
- **Linked pages** leaves the login editor, which then holds only the login's
  own fields.

### 5.3 Search

- The search box searches the current view, and its placeholder names it.
- Every word must match the username, label, or a site address.
- Page operators such as `cat:` do not apply. The popup's **Search & Filters**
  tab offers this view's filters in their place. **Libraries** and **Commands**
  stay.
- Switching views clears the search.

### 5.4 Privacy and locking

- While locked, the view shows only **Unlock**. Names, sites, counts, and
  filters stay hidden, including the logins that page cards may show while
  locked.
- Locking, including the idle timeout, clears the list and the search text at
  once.
- **A login search never enters the address bar.** Page searches are written to
  `?q=`, where browser history keeps them. A username must not be.
- The list comes from the existing entries endpoint, which never returns
  passwords or secret text.

### 5.5 Address and entry points

| From | Opens |
| :--- | :--- |
| `/logins` | The view, showing **All** |
| `/logins/without-page` | The view, with **Without a page** on |
| **Logins without a page…** in Commands and Vault settings | The same filter |
| **View … without a page** after an import | The same filter |
| **All logins…** in Commands (new) | The view |

Both addresses are added to the dashboard routes the server answers. Nothing
else changes in the server, and nothing changes in storage.

### 5.6 Names

The **Logins** quick filter for pages becomes **Has login**, so that **Logins**
means one thing. `is:login` keeps working.

## 6. What This Replaces

- The **Logins without a page** dialog and its module.
- **Linked pages** in the login editor.

The link picker, **Undo**, and **Confirm unlink** are kept and reused.

## 7. Delivery

1. The view, its filters, search, locking, and addresses. Entry points move to
   it and the dialog is removed.
2. The linked pages menu on rows. **Linked pages** leaves the editor in the same
   change, so links can always be seen somewhere.

### Checks

- While locked, no login name, site, or count is in the page's HTML.
- A login search appears in neither the address bar nor browser history.
- The list and search stay responsive with 2,000 logins.
- Dark, light, and narrow layouts, and keyboard-only use.

## 8. Open Questions

1. **Secure notes without a page.** Should this view list them, so that removing
   a page cannot hide one for good? *Recommended: yes, as a **Secure notes
   without a page** filter shown only when there are any.* Notes that have a
   page stay in its **Secure notes** tab.
2. **Adding a login here.** A login can only be added from a page today.
   *Recommended: yes, **Add login** in this view, saved without a page.*
3. **Keyboard shortcut.** *Recommended: none at first. Add one if the view is
   used often.*
