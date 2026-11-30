# Single-Tier Workspaces

- **ID:** `and.261123.single-tier-workspaces`
- **Status:** Implemented
- **Date:** 2026-11-23
- **Scope:** `apps/tab-library`

## 1. Context & Problem

Users working across multiple Chrome profiles—such as a **Personal** profile and
several separate **Work / Client** profiles—need their saved tabs separated by
context. Without workspaces, all imports and saved links land in a single flat
grid of category cards:

- Work/client categories crowd out personal links (and vice versa).
- Cross-profile imports collide in the same URL pool and risk stale-tab save
  conflicts.
- Temporary or finished client engagements cannot be archived out of the active
  view without deleting history or splitting into separate databases.

## 2. Goals & Non-Goals

### Goals
- Separate Personal and multiple client/work libraries cleanly inside one SQLite
  database.
- Keep the default experience effortless when only one workspace exists.
- Allow each Chrome profile to remember its own active workspace.
- Never silently lose or hide saved links across workspaces during search.

### Non-Goals
- Enforcing a mandatory nested `Profile → Workspace → Category → Page` tree.
- Two-way live synchronization of open/closed browser tabs (Edge Workspaces
  sync model).
- Multi-user access control or cross-machine cloud sync.

## 3. Options Considered

| Option | Model | Tradeoff | Verdict |
| :--- | :--- | :--- | :--- |
| **A. Flat library + tags** | Single pool; use `tag:client-a` or category prefixes | Zero schema work, but cards/categories still mix and Chrome profiles have no isolated landing view. | Rejected |
| **B. Two-tier `Profile → Workspace`** | Separate Profile and Workspace entities above Category | Mirrors Chrome + Edge literally, but adds taxonomy overhead and forces 2 levels of navigation before seeing pages. | Rejected |
| **C. Single-tier `Workspace`** | `Workspace → Category → Page` | Covers both identity (*Personal*, *Client A*) and focus contexts in one clean layer; hard filesystem isolation remains available via `--db`. | **Accepted & Implemented** |

## 4. Implemented Design

- **SQLite schema & automatic migration:**
  - Added `workspaces` table (`id`, `position`, `name`, `color`, `archived`,
    `extra`) and `pages.workspace_id` (`REFERENCES workspaces(id)` with index
    `pages_workspace`).
  - Pre-workspace databases automatically migrate in-place on `Library.open()`
    into a `"Default"` workspace (`id: "default"`), and `restore()` normalizes
    legacy history snapshots transparently.
- **Validation invariants:**
  - 1 to 100 workspaces; unique IDs and case-insensitive unique names; optional
    integer hue (`0–359`); at least one active (non-archived) workspace at all
    times; every page references an existing workspace.
- **Topbar switcher & per-profile affinity:**
  - Top-right switcher lists active workspaces, **All workspaces**, and
    **Archived** workspaces.
  - Active workspace persists per Chrome profile in `localStorage`
    (`tab-library-workspace`) and syncs with `/?workspace=<id>` URL deep links.
- **Cross-workspace search & curation:**
  - Searching inside one workspace surfaces a *"Also in other workspaces"* bar
    with match counts and one-click switching (preserving the search query).
  - Add/Edit, Move, and Import dialogs support targeting any active workspace;
    Import deduplicates against the selected target workspace while noting URLs
    present in other workspaces (`In <Workspace>`).
  - Exports support both single-workspace JSON (`<id>-tabs.json`) and full
    multi-workspace JSON (`tab-library-all-workspaces.json`).

## 5. Guardrails & Tradeoffs

- **Zero overhead for 1 workspace:** Workspace selectors in Add, Move, and Import
  dialogs stay hidden until a second workspace exists.
- **No hidden search misses:** Cross-workspace matches and **All workspaces**
  view prevent accidental duplicate saving or "lost link" confusion.
- **Hard policy isolation:** Users needing strict physical separation between
  organizations can still launch a separate database via `--db`.

## 6. Verification & Outcome

Implemented in `apps/tab-library` (commit `4fb13bf`), verified with Deno tests
covering legacy SQLite migration, legacy history restore, multi-workspace
persistence, and validation constraints.
