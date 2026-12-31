# Shared Categories & Multi-Library Organizing

- **ID:** `and.261230.shared-categories`
- **Status:** Accepted
- **Date:** 2026-12-30
- **Scope:** `apps/tablibrary`
- **Builds on:**
  [AI-Assisted Workspace Organization](./and.261124.ai-workspace-organization.md),
  [Local MCP Server](./and.261124.mcp-server.md),
  [Single-Tier Workspaces](./and.261123.single-tier-workspaces.md)

## 1. Summary

Organizing with AI works well inside one library but produces different
category names in each. This record adds an app-wide list of **shared**
categories next to each library's own **local** ones. AI files pages into
approved names and can only propose new ones. One organize run covers many
libraries, over MCP or copy and paste, and ends in one review, one save, and
one Undo.

"Library" here is what the code calls a workspace.

## 2. Context & Problem

- **Libraries are organized blind to each other.** The dialog requires a
  single library, and its prompt lists only that library's categories. "Docs"
  in one library and "Documentation" in another is the expected result.
- **Consistency is requested, not enforced.** The prompt asks the AI to prefer
  existing names; validation accepts any name of 1 to 160 characters.
- **The two AI paths follow different rules.** The copy-and-paste prompt
  (`organizer.js`) groups by shared initiative first. The MCP guidelines
  (`src/organizer.rs`) do not mention initiatives and group by tool type.
- **It does not scale.** Libraries over 180 pages are split into 150-page
  batches that the person runs by hand, and reopening the dialog returns to
  the first. Review is one checkbox per page. Only the newest 20 staged plans
  are kept across all libraries, so staging 25 libraries loses five. The plan
  banner is hidden in **All libraries**.
- **Setup is technical.** Connecting an AI app means running a command and
  editing a configuration file. The dialog itself has four goals, six options,
  a granularity setting, and a batch picker.

## 3. Goals & Non-Goals

### Goals

- The same kind of page gets the same category name in every library.
- No category is created by AI without the person's approval.
- One library's local names never reach the AI as part of another library's
  batch.
- Organizing 100 libraries takes the same steps as organizing one.
- People with one library see no new concepts.

### Non-Goals

- Moving pages between libraries, or letting AI change titles, URLs, or notes.
- Nested categories.
- Provider API keys, embedded models, or outbound requests from TabLibrary.
- Launching an installed AI command-line tool, and filing by learned site
  patterns. Both can build on this design later.

## 4. Options Considered

| Option | Tradeoff | Verdict |
| :--- | :--- | :--- |
| **A. Better prompts only** | Small change, but names still depend on what each AI run chooses. | Rejected |
| **B. One strict list for every library** | Fully consistent, but client projects and personal topics need names of their own. | Rejected |
| **C. Send every library's categories with each prompt** | Improves reuse, but puts one client's project names in another client's prompt and grows with every library. | Rejected |
| **D. Shared list plus local categories** | Consistent where libraries overlap and private where they do not. Adds one concept to manage. | **Accepted** |

## 5. Category Model

### 5.1 Shared and local

A page keeps storing a plain category name. A category is shared when its name
is on the shared list and local otherwise, so existing pages need no
conversion.

Each shared category has:

| Field | Rule |
| :--- | :--- |
| Name | 1 to 160 characters, unique in the list ignoring case |
| What belongs here | Optional line of up to 160 characters, shown to people and AI |
| Other names | Optional, up to 10, such as "Docs" for "Documentation"; none may match another shared category's name or other names |

The list holds up to 40 categories, a limit that can be raised later without
converting data. `Inbox`, `Needs Review`, and `Pinned` are
reserved: they cannot be shared, merged, or used as other names.

### 5.2 Changing categories

| Action | Result |
| :--- | :--- |
| Share a local category | It joins the list; similar names in other libraries are offered as merges |
| Rename a shared category | The person chooses **Everywhere**, or **Only this library**, which makes it local there |
| Stop sharing | Pages stay in place and the category becomes local in each library |
| Type another name by hand | The shared name is suggested, never forced |
| Decline a merge | Remembered for that library and not suggested again |

Renaming **Everywhere** changes every active library, and the confirmation
states how many libraries and pages change. An archived library is a history
snapshot, which a rename never rewrites. The old name is instead kept as one of
the category's other names, when there is room, so restoring an archived library
offers the shared name for it.

### 5.3 Merging

Merges follow the rules of today's category dialog:

- **Browser profile:** the destination keeps its own setting, including
  **Inherit**. Pages with their own setting keep it.
- **Order:** the merged category takes the earlier of the two positions.
- **Pin:** the merged category is pinned if either was.

Review warns when a merge or move changes which browser profile pages open in,
because the wrong profile can mean the wrong client account.

### 5.4 Finding similar names without AI

The app compares names locally, ignoring case, spacing, punctuation, "&"
versus "and", and simple plurals. It also uses each shared category's other
names and a small bundled list of common synonyms, such as "Docs" and
"Documentation". Matches are suggestions until the person accepts them. A name
found in two or more libraries is suggested as shared.

## 6. Experience

### 6.1 Start

**Organize…** is available from the commands popup and the library menu, in
every view. It starts with the selected libraries, or all active ones.
Archived libraries are not offered.

```text
Organize
Libraries   [All active (6) ▾]
Pages       (•) New pages only · 87    ( ) Everything · 1,240
Note        [Optional: anything the AI should know]

✓ 9 similar names and 23 exact duplicates found without AI
What gets shared with the AI ▸
                      [Review these now]  [Continue with AI]
```

- **New pages only** covers `Inbox` and `Needs Review`, and is the default.
- **Review these now** goes straight to review with no AI involved.
- **What gets shared with the AI** previews a real page as it will be sent.
  Query strings and fragments are always removed.
- Goals, option checkboxes, granularity, and the batch picker are removed.

### 6.2 Run

The next screen gives one sentence to copy into the connected AI app, then
shows progress per library ("Client A · 100 of 240 pages"). The person can
close it and return. **Use copy and paste instead** is on the same screen: the
app gives each batch, takes the reply, and moves to the next.

With no connected app, the screen offers **Connect an AI app** and copy and
paste.

### 6.3 Review

Review shows decisions rather than rows. Each group expands to its pages, and
any page can be unchecked.

```text
Organize · 6 libraries · 412 pages

Names     Docs, Documentation → Documentation    4 libraries  [✓]
New       "Incident Response"  18 pages    [Local ▾]
Filing    Email                42 pages          3 libraries  [✓] ▸
Cleanup   23 exact duplicates                                 [✓] ▸
          4 pages suggested by AI                             [ ] ▸

                                         [Apply all]
```

1. **Names:** merges and the libraries they affect.
2. **New:** each proposed category becomes **Local** (the default),
   **Shared**, an existing category, or is skipped, which leaves its pages in
   place. Shared is suggested only when two or more libraries propose the same
   name.
3. **Filing:** moves and tag changes, grouped by destination.
4. **Cleanup:** exact duplicates within a library start checked. Removals
   suggested by AI start unchecked, because a wrong removal costs more than an
   extra click.

Pages the AI could not place are listed as **No clear fit** and stay where
they are. A page saved in more than one library is reported and never offered
for removal, since both copies may be intended.

A banner reports a finished run in every view, including **All libraries**.

### 6.4 Shared categories manager

**Shared categories…** in the search popup's **Libraries** tab lists each one
with its page and library counts, and adds, edits, renames, and stops sharing.
It appears once there are two libraries. The category menu offers **Share
across libraries**.

## 7. Organize Runs

### 7.1 Batches

1. The app saves a run with its libraries, pages, and note, and splits it into
   batches of about 100 pages. A batch never mixes libraries.
2. A library's first batch also carries its local category names, so the AI can
   point out ones that mean the same as a shared category.
3. Each batch carries the rules, the shared list, that library's local names,
   names already proposed for that library, and the sanitized pages under
   short IDs. It carries no other library's names.

### 7.2 Checking answers

| The AI returns | The app |
| :--- | :--- |
| A shared name, or one of the library's local names | Accepts it |
| A known other name, or a case, spacing, or plural variant | Corrects it to the approved name |
| Any other name | Holds it as a proposed category |
| An invalid item | Returns that item with the reason and keeps the rest |

A proposed category needs at least three pages; otherwise its pages are listed
under **No clear fit**. Pages in `Pinned` keep their category and are never
removed.

### 7.3 Applying

- The server applies names, then new categories, filing, and cleanup, in one
  transaction with one labeled snapshot and one **Undo**.
- Each proposal records the category and tags the AI saw. A page changed since
  then is skipped and reported.
- If the library changed in another way, the server applies the plan to the
  latest version.

### 7.4 Lifetime

One run is open at a time. It survives restarts and lasts until it is applied,
discarded, or 30 days old. Starting another offers to resume or discard it.

## 8. AI Integration

### 8.1 One set of rules

The rules, prompt text, batching, and checks live in the Rust server and serve
both MCP and copy and paste. The order is:

1. An identifiable project or initiative, as a local category.
2. The page's purpose, as a shared category.
3. A specialized platform, when neither fits.
4. Web searches go by topic, never by search engine.

### 8.2 MCP tools

| Tool | Purpose |
| :--- | :--- |
| `next_organize_batch` | Returns the open run's next batch. With no open run, starts one for the requested libraries and scope. |
| `submit_organize_batch` | Checks answers, returns invalid items and progress, and gives the review link when the run is complete. |

- `stage_organization_plan` keeps working as a run for one library, with the
  same checks.
- With `--allow-writes`, `apply_organization_plan` applies filing into approved
  names. New categories still wait for review.
- The `organize_workspace` prompt points to the new tools.

### 8.3 Connecting an app

**Connect an AI app** lists supported apps, gives the ready-made setup with
the correct program path to copy, and says where to paste it. TabLibrary does
not edit another app's files. The screen shows the last app that connected and
when, recorded only on this computer.

## 9. Privacy

- **Keep this library out of AI** is a setting on each library. The MCP server
  then omits it from lists, summaries, pages, search, and runs, and refuses to
  add pages or sign in there. Turning it on removes the library from an open
  run. Finding similar names and duplicates locally still works.
- Shared names and descriptions are sent with every batch. Sharing a category
  says so.
- Batches keep libraries apart, but one AI conversation can receive several
  libraries during a run. People who need strict separation run libraries
  separately or keep one out of AI. The start screen says this when more than
  one library is selected.
- An AI app connected over MCP can still read any library that is not kept out,
  as it can today.
- Page notes, logins, and secure notes are never part of a run.

## 10. Storage & Compatibility

- **Library document:** `sharedCategories` on the document, and declined merges
  and the AI setting on each workspace. Snapshots, Undo, and full exports
  include them. The document stays at `schemaVersion: 1`; the fields are
  optional and typed in `src/document.rs`.
- **Older releases** keep fields they do not know, but the database migration
  below means they refuse to open an upgraded database.
- **Database:** runs and their proposals use new tables outside the document,
  added by the next numbered migration. Pending staged plans carry over as
  runs waiting for review.
- **Single-library exports** carry category names only. On import, a name that
  matches the shared list is shared; any other is local.
- **Focus notes** saved in the browser are replaced by the run's note.

## 11. Delivery

| Step | Includes | Done when |
| :--- | :--- | :--- |
| 1. Shared categories | List, manager, sharing, and rename rules | Renaming everywhere keeps pins, order, and profile settings, and one Undo restores it |
| 2. Similar names | Local matching, suggestions, remembered declines | "Docs" and "Documentation" merge across libraries without AI |
| 3. Library exclusion | **Keep this library out of AI** | An excluded library appears in no MCP response, and agents cannot add pages or sign in there |
| 4. Runs and review | Run storage, new MCP tools, copy and paste, grouped review; the three-step dialog is removed | A 25-library run survives a restart, loses no proposal, and creates no unapproved category |
| 5. Setup | **Connect an AI app** | Setup needs no command line |

Each step ships on its own. Library exclusion comes before runs because
connected AI apps can already read every library.

Tests cover, beyond each row above:

- No batch contains another library's local names.
- MCP and copy and paste give the same result for the same answers.
- Pages edited during a run are skipped and reported.
- Existing pending plans survive the migration.

## 12. Consequences

- AI can no longer reorganize a library into an entirely new set of categories
  in one step. New names need approval, which is slower and is the point.
- The shared list needs occasional care. The 40-category limit and local
  suggestions keep that small.
- A shared name means the same thing everywhere. A library that needs a
  different meaning uses a different local name.
- When step 4 ships, this record supersedes the three-step workflow in
  [AI-Assisted Workspace Organization](./and.261124.ai-workspace-organization.md)
  and the staged-plan flow and categorization guidelines in
  [Local MCP Server](./and.261124.mcp-server.md).
- Each step updates `product.md`, the user guide, and the site as it ships.
  [PRIVACY.md](../../PRIVACY.md) is updated before library exclusion ships.
