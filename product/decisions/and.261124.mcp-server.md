# Local MCP Server (`tab-library mcp`) & Categorization Prompt Rules

- **ID:** `and.261124.mcp-server`
- **Status:** Implemented
- **Date:** 2026-11-24
- **Scope:** `apps/tab-library`
- **Superseded in part:** The staged-plan flow and the categorization guidelines are replaced by `and.261230.shared-categories`.

## 1. Context & Problem

Sprint 1 ([and.261124.ai-workspace-organization.md](./and.261124.ai-workspace-organization.md)) delivered guided copy/paste AI workspace organization plus Snapshots & History management. While copy/paste works universally in any web AI chat, users with MCP-capable desktop/IDE agents (**Antigravity**, **Claude Desktop**, **Gemini CLI**, **Claude Code**, **Cursor**) can eliminate manual copy/paste and paginate cleanly across large workspaces by connecting those agents directly to Tab Library via a local Model Context Protocol (MCP) server.

At the same time, real-world usage highlighted three prompt-quality improvements needed across both Copy/Paste and MCP organization flows:
1. **Functional type grouping:** Equivalent webmail/communications/productivity services (e.g., Gmail + Outlook, Zoom + Meet) should collapse into shared functional categories (`Email`, `Meetings`) instead of vendor-named categories.
2. **Single-domain platform clusters:** Multiple pages from a specialized tool/platform (e.g., Jira, Confluence, GitHub, Linear) should be recognized as a cluster and grouped together coherently rather than scattered.
3. **Search-engine exception:** Search URLs (Google, Bing, DuckDuckGo, Perplexity, etc.) must **not** be grouped into a generic `"Google"` category merely because they share a domain; they should be categorized by topic (or grouped under `"Saved Searches"` only if the user explicitly opts in).

## 2. Goals & Non-Goals

### Goals
- Add a zero-dependency local **`stdio` JSON-RPC 2.0 MCP server** (`tab-library mcp`) inside the standalone Rust binary.
- Preserve Tab Library's **"review before accepting"** posture by defaulting MCP writes to **Staged Review** (`stage_organization_plan` → deep-link to dashboard Step 3 diff checklist), while allowing explicit `--allow-writes` (`apply_organization_plan`, `add_page`) protected by automatic labeled snapshots.
- Expose live personal retrieval tools (`list_workspaces`, `get_workspace_summary`, `get_workspace_pages`, `search_pages`) and an `organize_workspace` MCP prompt.
- Strip URL query parameters & fragments by default in MCP tool outputs (`stripQuery: true`).
- Share consistent deterministic exact-URL deduplication, domain-cluster detection, and functional/platform/search categorization rules across both `organizer.js` (Copy/Paste) and `src/organizer.rs` (MCP).
- Provide `tab-library mcp --print-config` to generate client setup JSON.

### Non-Goals
- Opening an unauthenticated HTTP `/mcp` network endpoint by default (`stdio` under the OS user provides process isolation without extra ports).
- Letting MCP clients mutate `url`, `title`, `pinned`, `groupId`, `workspaceId`, or `libraryId` during organization.
- Auto-launching Chromium or modifying live browser tabs from MCP.

## 3. Accepted Design

### 3.1 Transport & Concurrency (`tab-library mcp`)
- **Transport:** Line-delimited JSON-RPC 2.0 over `stdin`/`stdout` (diagnostics on `stderr` only). Zero new Rust crates required (`serde_json`, `rusqlite`, `url`, `uuid` are already in `Cargo.toml`).
- **Database concurrency:** Opens the same OS-standard SQLite database (`~/Library/Application Support/TabLibrary/tab-library.db`) in WAL mode (`busy_timeout = 5000`, `0600` permissions). Existing SQLite triggers increment `meta.revision` on every write so an open web dashboard detects concurrent edits cleanly.

### 3.2 Two-Mode Write Safety & Staged Plans
- **SQLite `staged_plans` table** (no foreign key onto `workspaces(id)` because full-library transactional writes replace `workspaces` rows):
  `id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, created_at TEXT NOT NULL, summary TEXT NOT NULL, plan_json TEXT NOT NULL CHECK (json_valid(plan_json))`
- **HTTP API endpoints** on `127.0.0.1` (`server.rs`):
  - `GET /api/staged-plans` *(optional `?workspace=<id>`)*
  - `GET /api/staged-plans/{id}`
  - `DELETE /api/staged-plans/{id}` *(requires `X-Library-Token`)*
- **Staged Review flow (default `tab-library mcp`):**
  1. Agent calls `stage_organization_plan(workspaceId, summary?, updates?, removals?, includeExactDuplicates?)`.
  2. Tab Library validates every `libraryId` / `duplicateOf` inside the workspace, merges deterministic exact duplicates when requested, stores the draft (capped to newest 20 drafts), and returns `{ planId, reviewUrl: "http://localhost:<port>/?workspace=<id>&reviewPlan=<planId>", ... }`.
  3. Opening the dashboard (or clicking the **pending staged plan banner**) opens Step 3 (**Review & Apply**) with checkboxes and one-click **Undo**.
- **Direct Write mode (`tab-library mcp --allow-writes`):**
  - Additionally registers `apply_organization_plan` (atomic save with `"Before MCP organize · <Workspace>"` snapshot) and `add_page` (labeled `"Before MCP add page"` snapshot).

### 3.3 MCP Tools & Prompt Surface

| Primitive | Name | Description |
| :--- | :--- | :--- |
| Tool | `list_workspaces` | Active and archived workspaces with page/review/pinned counts. |
| Tool | `get_workspace_summary` | Existing categories, top tags, uncategorized count, exact duplicates, and non-search domain clusters (`>= 3` pages). |
| Tool | `get_workspace_pages` | Paginated (`offset`, `limit`) sanitized pages (`stripQuery=true` default), optionally scoped to triage (`Needs Review` / `Inbox`) or a category, excluding deterministic exact duplicates by default. |
| Tool | `search_pages` | Ranked search across titles, hosts, tags, categories, and paths (`stripQuery=true` default). |
| Tool | `stage_organization_plan` | Validates Patch Plan, saves staged review draft, returns `reviewUrl`. |
| Tool *(opt-in)* | `apply_organization_plan` | Validates and applies Patch Plan atomically with a labeled snapshot. |
| Tool *(opt-in)* | `add_page` | Adds an HTTP(S) page to a workspace with a labeled snapshot, using the same rules as `POST /api/ws/<handle>/pages` (`src/pages.rs`): title defaults to the URL, category to `Inbox` (or `Pinned` with `pinned: true`). Notes cannot be written through MCP. |
| Prompt | `organize_workspace` | Guides the agent through summary → paginated inspection → categorization rules → `stage_organization_plan` / `apply_organization_plan`. |

### 3.4 Categorization Guidelines (Copy/Paste + MCP)
1. **Functional type grouping:** Group equivalent vendor services by role (e.g., Gmail, Outlook, Fastmail → `Email`; Zoom, Teams, Google Meet → `Meetings`; Slack, Discord → `Messaging`).
2. **Single-domain platform clustering:** Detect non-search domains appearing `>= 3` times (e.g., Jira, Confluence, GitHub) and surface them so the AI keeps platform pages grouped coherently instead of fragmenting them.
3. **Search engine exception:** Exclude known search engines (`google.com`, `google.*` on `/search`, `bing.com`, `duckduckgo.com`, `perplexity.ai`, `kagi.com`, `ecosia.org`, `search.brave.com`, `search.yahoo.com`) from domain clustering and never generate a `"Google"` category for search tabs. Kept searches are categorized by topic by default, or into `"Saved Searches"` when `groupWebSearches` is enabled.
4. **Category hygiene, orthogonal tags, browser intent & junk handling:** Avoid 1-page orphans and vague catch-alls (`Misc`/`Other`/`General`), assign non-redundant tags (`docs`, `runbook`, `dashboard`, `ticket`, `tool`), include original Chrome `tab_groups` title (`group`) and `pinned` flags, and flag broken SSO/login/redirect/404 tabs in `removals` (`duplicateOf: null`) while tagging merely old pages `stale`.
