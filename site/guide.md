---
layout: default
title: User guide
description: Use workspaces, search, notes, Local Vault, AI organization, MCP, and backups in TabLibrary.
permalink: /guide/
---

# User guide

## Workspaces and page organization

Create separate workspaces for personal browsing, projects, or clients. Pages
belong to one workspace and one category. Pin high-value pages by moving them to
**Pinned**; AI organization does not remove or recategorize pinned pages.

The browser extension saves one page or the open tabs and tab groups in the
current browser profile. Import JSON when the browser extension is unavailable.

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
Unlock with a master passphrase; optional TOTP and macOS Touch ID/Apple Watch
quick unlock are available. The extension asks for optional browser permissions
only when you enable Local Vault or its auto-detect setting.

Credential filling is user-directed and does not submit forms. Review the
[privacy policy]({{ '/privacy/' | relative_url }}) for the extension's
permission and data boundaries.

## AI organization and MCP

The copy-and-paste wizard works with any AI chat. It removes URL query strings
and fragments from prompts by default, then asks for a structured plan. Review
each proposed update and duplicate removal before applying it.

An MCP client can list workspaces, search pages, and stage organization plans
for review in the dashboard. MCP writes create snapshots; direct writes are off
unless you explicitly enable them.

## Snapshots and backups

TabLibrary creates history snapshots before library changes. Use **Snapshots &
history** to create a named checkpoint, restore a prior library state, or export
a snapshot as JSON.

The SQLite library and encrypted Local Vault are separate files. Back them up
and restore them separately. Use the CLI `tablibrary backup` command for the
library and `tablibrary vault backup <path>` for the vault. Test a restore
before deleting the original backup.
