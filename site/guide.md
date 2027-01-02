---
layout: default
title: User guide
description: Use libraries, search, notes, Local Vault, password import and health, AI organization, MCP, agent sign-in, and backups in TabLibrary.
permalink: /guide/
---

# User guide

This guide covers macOS and Windows. Sections marked **New in** a version need
that version or later.

Most tools open from the commands popup: press **Ctrl+>** (**⌘>** on macOS) and
type part of the name. Less common ones, such as export, appear only when you
type.

<nav class="page-jump" aria-labelledby="on-this-page">
  <p id="on-this-page">On this page</p>
  <ul>
    <li><a href="#libraries-and-page-organization">Libraries</a></li>
    <li><a href="#search">Search</a></li>
    <li><a href="#running-markdown-notes">Notes</a></li>
    <li><a href="#local-vault">Local Vault</a></li>
    <li><a href="#import-and-export-logins">Import logins</a></li>
    <li><a href="#password-health">Password health</a></li>
    <li><a href="#ai-organization-and-mcp">AI and MCP</a></li>
    <li><a href="#agent-sign-in">Agent sign-in</a></li>
    <li><a href="#snapshots-and-backups">Backups</a></li>
  </ul>
</nav>

## Libraries and page organization

Create separate libraries for personal browsing, projects, or clients. Pages
belong to one library and one category. Pin high-value pages by moving them to
**Pinned**; AI organization does not remove or recategorize pinned pages.

The browser extension saves one page or the open tabs and tab groups in the
current browser profile. Import JSON when the browser extension is unavailable.

### Shared categories

With two or more libraries, you can use the same category name for the same
kind of page everywhere. Open a category's menu and choose **Share across
libraries**. Any other category belongs to its own library.

Open **Shared categories…** from the Libraries tab of the search box to:

- add a category, with a short description and its other names, such as "Docs"
  for "Documentation";
- rename it in every library at once, keeping its pin, order, and browser
  profile in each library;
- stop sharing it. Its pages stay where they are.

When you rename a shared category from its own menu, choose **Everywhere** or
only the current library, where it becomes a local category. Typing one of its
other names suggests the shared name and never forces it. Every change can be
undone.

An archived library is not renamed. If you restore one, its categories keep
their old names; when the old name is listed as another name, the category menu
offers the shared name.

### Similar names

**Similar names…** in Commands finds categories that seem to mean the same
thing, such as "Docs" and "Documentation", in one library or across several. It
runs on your computer without AI. Check the ones to merge, choose the name to
keep, and apply; names used in two or more libraries become shared. Unchecked
names stay as they are and are not suggested again. The same list opens when
you share a category that other libraries call something else.

## Search

Search titles, domains, tags, categories, URL paths, and notes. Combine words
with operators:

| Operator   | Example                                       |
| ---------- | --------------------------------------------- |
| Tag        | `#runbook` or `tag:rust`                      |
| Site       | `site:github.com`                             |
| Category   | `cat:"Needs Review"`                          |
| Page state | `is:pinned`, `is:dupe`, `is:stale`, `is:note` |
| Exclusion  | `-site:google.com`, `-is:stale`               |
| Note text  | `note:failover`                               |

Use the keyboard to move through results, open a page, or clear the current
search.

## Running Markdown notes

Attach one running Markdown note to a saved page. Notes are plaintext in the
local SQLite library and in JSON exports. They are excluded from AI prompts and
MCP search results by default. Page notes remain available while Local Vault is
locked.

## Local Vault

Local Vault stores linked logins and secure notes in an encrypted
`tablibrary.vault` file, separate from the page library and its JSON exports.
Unlock with a master passphrase. An authenticator app code and quick unlock with
Touch ID, Apple Watch, or Windows Hello are optional. The extension asks for optional browser permissions
only when you enable Local Vault or its auto-detect setting.

Filling happens only when you ask, and does not submit the form. Review the
[privacy policy]({{ '/privacy/' | relative_url }}) for the extension's
permission and data boundaries.

The rest of this section is **New in 0.4.0**.

### Fill with the keyboard

Press **Alt+Shift+F** (**⌥⇧F** on macOS) on a sign-in page to fill its login. The popup shows
whether the vault is locked. To change the keys, open
`chrome://extensions/shortcuts` (`edge://extensions/shortcuts` in Edge).

### Import and export logins

**Import logins from CSV…** reads exports from KeePass, browsers, and other
password managers. [Import logins]({{ '/import-logins/' | relative_url }}) walks
through it, and explains what happens to logins without a website.

**Export logins to CSV…** writes an unencrypted file for another password
manager. Delete it when you finish.

### Find any login

**New in 0.5.0.** Click **Logins** above your pages to see every login in Local
Vault, and search by name, username, or site in the main search box. Filter to
logins **Without a page** to copy them, add a website, or link them. Click a
login to edit it under **Details** or manage its links under **Pages**. **Add
login** saves one that does not belong to a page. While the vault is locked, the
view shows nothing about your logins, and login searches stay out of your
browser history.

In 0.4.0, **Logins without a page…** in the commands popup lists the logins that
no saved page shows.

### Link logins to pages

**New in 0.5.0.** A linked login shows in the page's **Logins** tab. Link one
from either side:

- **From a page:** open its **Logins** tab. Saved logins for the same site appear
  under **Saved for this site**; click **Link**. For any other login, click
  **Link login** and search.
- **From a login:** open the **Logins** view and choose **Without a page**. Logins
  that match a saved page come first and name it; click the name to link it. For
  any other page, click the link icon (**Link to page…**).

**Undo** takes back a link. To remove one later, click **Unlink from page** on the
login's card, then **Confirm unlink**. The login stays in your vault. Linking
does not change which sites a login fills on.

### Password health

**Password health…** lists weak and reused passwords, and logins missing a one-time
code. **Change password** opens the site's own change-password page. The
report runs on your computer.

The breach check is separate and off by default. Turn it on in **Vault & Logins
settings** to compare your passwords with Have I Been Pwned. It sends only the
first 5 characters of each password's SHA-1 hash, and only when you click
**Check for breaches**.

### Recover passwords and deleted items

Edit a login to see its **Previous passwords**: the last five are kept,
encrypted. Deleted logins, notes, and secrets stay in **Recently deleted** for 30
days, where you can restore or erase them.

### Emergency kit

**Emergency kit** in **Vault & Logins settings** creates one HTML file with every
vault entry, encrypted with a kit passphrase. Someone you trust can open it in a
web browser, offline, without TabLibrary. Keep the file and its passphrase apart.

### API tokens and SSH keys

Keep API tokens and SSH keys in the vault with the page where you manage them.
`tablibrary run` gives one to a single command after you approve with Touch ID or
Windows Hello:

```sh
tablibrary run --env GITHUB_TOKEN="GitHub CI" -- gh repo list
```

## AI organization and MCP

**Connect an AI app…** in **Commands** gives you ready-made setup for Claude
Desktop, Claude Code, Cursor, Gemini CLI, Antigravity, and other MCP apps, and
shows which app connected last. You paste the setup yourself; TabLibrary does not
change another app's files.

To hide a library from connected AI apps, edit it and turn on **Keep this
library out of AI**. AI apps then cannot see it, add pages to it, or sign in to
its pages.

### Organize your libraries

Choose **Organize…** in **Commands** or **Libraries**. It starts with the
libraries you have selected, or all of them.

- **Review these now** shows similar category names and exact duplicates, which
  TabLibrary finds by itself.
- **Continue with AI** also asks an AI to choose categories and tags, for new
  pages (Inbox and Needs Review) or for everything.

Copy the request into your connected AI app, or choose **Use copy and paste
instead** to work with any AI chat. The AI gets about 100 pages at a time from
one library. You can close the window, restart, and come back: a run is kept
for 30 days, and one is open at a time.

**What gets shared with the AI** shows one of your pages as it is sent. Query
strings and fragments are always removed, and notes, logins, and secure notes
are never part of a run.

### Review the suggestions

A banner says when the answers are ready. The review has four groups:

- **Names** merges categories that mean the same.
- **New** lists categories you do not have yet. Create each one in its library
  or as a shared category, use an existing one instead, or skip it.
- **Filing** groups moves and tag changes by category.
- **Cleanup** removes exact duplicates. Removals the AI suggests start
  unchecked.

Open a group to uncheck single pages. Pages with no clear fit stay where they
are, and so do pages you edited in the meantime. Everything you apply is saved
together, with one **Undo**.

An AI app can also list libraries, search pages, and send a finished plan for
one library to the same review. Direct writes are off unless you explicitly
enable them; even then, new categories wait for your review.

### Agent sign-in

**New in 0.4.0.** An assistant can sign in to a saved page with its linked
login, without seeing the user name or password.

1. In the extension, turn on Local Vault, pair the browser, and turn on
   **Settings → Detect sign-ins**.
2. In **Vault & Logins settings**, check the libraries agents may use under
   **Agent sign-in**.
3. Ask your assistant to sign in to a saved page, and approve with Touch ID or
   Windows Hello.

Each approval covers one sign-in. **Agent sign-in log** lists what agents asked
for in the last 90 days, and never holds a password.

## Snapshots and backups

TabLibrary creates history snapshots before library changes. Use **Snapshots &
history** to create a named checkpoint, restore a prior library state, or export
a snapshot as JSON.

The SQLite library and encrypted Local Vault are separate files. Back them up
and restore them separately. From version 0.4.0, the service copies the
encrypted vault every day it changes, and keeps the newest 14 copies in the data
folder's `backups` folder. Those copies are on the same computer, so keep one
somewhere else too.

Use the CLI `tablibrary backup` command for the
library and `tablibrary vault backup <path>` for the vault. Test a restore
before deleting the original backup.
