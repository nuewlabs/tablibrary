# Logins View on the Main Screen

- **ID:** `and.270101.logins-view`
- **Status:** Implemented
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
| **D. A view on the main screen** | Room for the list, one search box, and it replaces a dialog. Adds a switch to the main screen. | **Accepted** |

## 5. Design

### 5.1 Layout

```text
[ Search 128 logins…                                       ]  [lock]
( Pages | Logins )   [All 128] [Without a page 12] [API tokens & keys 4]
                                                           [Add login]
  Acme work                                     [copy] [key] [link]
  ada@acme.example · app.acme.example   [2 pages]
  Spare                                         [copy] [key] [link]
  grace · app.acme.example   [link: Acme board]
  Wi-Fi office                                  [copy] [key] [link]
  guest · No website   No page
```

- **Pages | Logins** sits at the start of the results bar. It appears only when
  Local Vault is set up and no external password manager is active, so people
  without a vault see no change.
- Libraries hold pages, not logins, so the library chips, browser profile, and
  page actions are hidden in this view. They return unchanged with **Pages**.
- Rows are sorted by name. With **Without a page** on, logins that match a saved
  page come first.
- **Secure notes without a page** appears as a filter when there are any. A note
  there can be read, edited, or linked to a page that has no secure note yet.
- **Add login** saves a login without a page.
- The list draws 200 rows at a time, with **Show more** below them.

### 5.2 Rows

- Line 1 is the login's name, with a pill for SSO, API tokens, and SSH keys.
  Line 2 is the username and site, or **No website**. The name leads because one
  email address is often the username on many sites. A page's own list leads with
  the username, since the page already names the site.
- **2 pages** opens the login pane (5.3) on its **Pages** tab.
- A login without a page names the saved page on its site in place of **No
  page**, and one click links it, with **Undo**. Several matches read **3
  matching pages** and open the **Pages** tab. A match needs the exact HTTPS origin.
- Actions are the copy buttons on a page's login cards, plus **Link to page…**.
- Clicking a row, or `Enter` on it, opens the login pane, so there is no edit
  icon.

### 5.3 Login pane

A login opens in a pane on the right, as a page does, with two tabs:

- **Details** holds the login's fields, with **Save changes**, **Cancel**, and
  **Delete**.
- **Pages** lists the linked pages, each with an unlink button that asks to
  confirm, above a search box that links another. Choosing a linked page opens
  its page pane in place of this one. The link icon on a row opens this tab with
  the search box focused.

The header's address opens the site in the browser profile of a page the login
is linked to. Closing with unsaved changes asks to **Save** or **Discard**;
**Cancel** discards. Links apply at once and offer **Undo**.

The pane loads the login's secrets only when **Details** is shown, and empties
the form when it closes or the vault locks.

**Add login**, **Password health**, and editing from a page's pane keep the
popup, because a second pane would cover the first. Both use one form.

### 5.4 Search

- The search box searches the current view, and its placeholder names it.
- Every word must match the username, label, or a site address.
- Page operators such as `cat:` do not apply. The popup's **Search & Filters**
  tab offers this view's filters in their place. **Libraries** and **Commands**
  stay.
- Switching views clears the search.

### 5.5 Privacy and locking

- While locked, the view shows only **Unlock**. Names, sites, counts, and
  filters stay hidden, including the logins that page cards may show while
  locked.
- Locking, including the idle timeout, clears the list, the search text, and an
  open login at once.
- **A login search never enters the address bar.** Page searches are written to
  `?q=`, where browser history keeps them. A username must not be.
- The list comes from the existing entries endpoint, which never returns
  passwords or secret text.

### 5.6 Address and entry points

| From | Opens |
| :--- | :--- |
| `/logins` | The view, showing **All** |
| `/logins/without-page` | The view, with **Without a page** on |
| **View … without a page** after an import | The same filter |
| **All logins** in Commands | The view, showing **All** |

**Logins without a page** is no longer a command or a row in Vault settings,
because the filter is one click away in the view. Typing it in Commands finds
**All logins**.

Both addresses are added to the dashboard routes the server answers. Nothing
else changes in the server, and nothing changes in storage.

### 5.7 Names

The **Logins** quick filter for pages becomes **Has login**, so that **Logins**
means one thing. `is:login` keeps working.

## 6. What This Replaces

- The **Logins without a page** dialog and its module.
- **Linked pages** in the login editor.

The link picker, **Undo**, and **Confirm unlink** are kept and reused. The link
picker's popup stays for **Link login** in a page's pane.

## 7. Checks

- While locked, no login name, site, or count is in the page's HTML.
- A login search appears in neither the address bar nor browser history.
- The list and search stay responsive with 2,000 logins.
- Dark, light, and narrow layouts, and keyboard-only use.

## 8. Left Out for Now

- **A keyboard shortcut.** Commands opens the view. Add a shortcut if it is used
  often.
