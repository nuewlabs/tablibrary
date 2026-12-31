# AI-Assisted Workspace Organization & Snapshots/History

- **ID:** `and.261124.ai-workspace-organization`
- **Status:** Implemented *(Phase 1: Guided Copy/Paste + Deterministic Deduplication + Snapshots/History; Phase 2 Direct Provider API deferred)*
- **Date:** 2026-11-24
- **Scope:** `apps/tab-library`
- **Superseded in part:** The organize workflow (goals, options, batches, and the three-step dialog) is replaced by `and.261230.shared-categories`.

## 1. Context & Problem

As workspaces accumulate dozens or hundreds of imported browser tabs, manual one-by-one categorization, tagging, and duplicate cleanup becomes tedious—especially for pages in `"Needs Review"` or `"Inbox"`. At the same time, Tab Library's core posture is strictly privacy-first and local-only:

- Users already have access to their preferred LLMs (ChatGPT, Claude, Gemini, Copilot, or local Ollama WebUI), without wanting Tab Library to store API keys or bundle an embedded model.
- Page URLs frequently contain sensitive tokens or query parameters (`?token=`, `?code=`, session IDs) that should not leave the user's machine unnecessarily.
- Bulk edits to categories, tags, and duplicate removals must be reviewable before committing and safely reversible afterward.

## 2. Goals & Non-Goals

### Goals
- **Guided Copy/Paste AI Organization (Phase 1):** Zero API keys, zero outbound network calls from Tab Library, works with any LLM the user already uses.
- **Zero Prompt-Engineering UX:** Goal presets, compact guardrails, sanitized payload preview, forgiving JSON extraction, and one-click recovery (`Copy fix prompt`) when an AI reply has formatting or schema errors.
- **Two-Tier Deduplication:** Deterministic exact/canonical URL deduplication up front alongside optional LLM semantic deduplication (with a shortcut to review exact duplicates without any AI).
- **Privacy by Default:** Strip URL query parameters and fragments from the generated AI prompt by default, sending compact integer indexes (`0..N-1`) instead of raw UUIDs.
- **Snapshots & History Lifecycle:** Add named/labeled snapshots (`history.label`), one-click Undo after bulk apply, and full UI/API management to save, restore, download JSON, and delete snapshots.
- **Clean Extension Point:** Isolate prompt generation, sanitization, and Patch Plan validation in a pure frontend module (`organizer.js`) so Phase 2 Direct Provider APIs (OpenAI, Anthropic, Ollama) can reuse the exact same contract.

### Non-Goals (Sprint 1)
- Direct HTTP calls from Tab Library to external LLM APIs or storing API keys (Phase 2).
- Local CLI pipe (`tab-library organize --cmd ...`) or MCP server integration (Phase 2 / Phase 3).
- Allowing AI output to modify page URLs, titles, pinned flags, Chrome group IDs, or workspace assignments.

## 3. Accepted Design

### 3.1 Patch Plan Contract (`schemaVersion: 1`)
Pages sent to the AI are identified by short integer array indexes (`0..N-1`) mapped client-side to their real `libraryId`s, preventing UUID hallucinations and reducing token usage.

The AI returns a single JSON object:

```json
{
  "schemaVersion": 1,
  "summary": "Short 1-sentence summary of changes",
  "updates": [
    { "id": 0, "category": "Documentation", "tags": ["rust", "sqlite"] }
  ],
  "removals": [
    { "id": 14, "duplicateOf": 0, "reason": "Same guide via tracking redirect" }
  ]
}
```

- Only `category` and `tags` may change on updated pages, and only explicitly listed `removals` may be deleted.
- Immutable fields (`libraryId`, `workspaceId`, `url`, `title`, `pinned`, `groupId`, and preserved `extra` properties) can never be altered by the Patch Plan.
- Validation enforces valid `id` and `duplicateOf` bounds, rejects self-referential or chained removals, enforces length limits (`category` ≤ 160 chars, up to 64 `tags` ≤ 128 chars each), and gives removals precedence if an ID appears in both arrays.

### 3.2 Privacy by Default
When generating the AI prompt, each page is sanitized to `{ id, title, host, path, category, tags }`:
- **Strip URL query params & fragments** is enabled by default (`stripQuery: true`), omitting `?query` and `#hash` from `path`. Users can toggle it off if query parameters distinguish pages they want organized.
- A live **1-page sanitized sample** in Step 1 lets users inspect the exact data shape before copying anything.

### 3.3 Two-Tier Deduplication
1. **Deterministic Exact-URL Deduplication (Local):** Before generating an AI prompt, `canonicalUrlKey(url)` normalizes host casing, `http:` vs `https:`, default ports, trailing slashes, and common tracking parameters (`utm_*`, `fbclid`, `gclid`, `dclid`, `gbraid`, `wbraid`, `msclkid`, `mc_cid`, `mc_eid`, `_hsenc`, `_hsmi`, `mkt_tok`, `yclid`). Duplicates are grouped and a best keeper is chosen deterministically (`pinned` > non-inbox category > tag count > title > `https:` > earliest index).
2. Already-flagged exact duplicates are excluded from the AI prompt to save tokens, and Step 1 provides a **`Review N exact duplicates now →`** shortcut to review and delete them immediately without an AI.
3. **AI Semantic Deduplication (Optional):** Enabled by default (`detectSemanticDuplicates: true`), allowing the AI to propose additional near-duplicates (same article/repo across URLs or mirrors) with `duplicateOf` and `reason`.

### 3.4 Zero Prompt-Engineering 3-Step Workflow
1. **Step 1 — Configure:**
   - **Goal Presets:** *Full Workspace Cleanup* (`cleanup`), *Quick Triage* (`triage` — `"Needs Review"` / `"Inbox"` only), *Deduplicate & Tag Only* (`dedupe-tag` — preserves existing categories), and *Re-group by Project / Topic* (`regroup`).
   - **Guardrails:** *Prefer existing categories* (weighted by current page counts), *Category granularity* (`Auto` / `Compact 4–7` / `Detailed 8–14`), *Concise lowercase orthogonal tags (1–3 per page, never repeating the category name)*, *AI semantic duplicates*, *Flag login, redirect & error pages* (`stale` tagging for read-later pages), *Strip URL query params*, *Group web searches under "Saved Searches"* (opt-in), plus a remembered per-workspace 1-line focus note and original Chrome `tabGroup` / `pinned` signals. Functional-type grouping (e.g., Gmail/Outlook → `Email`), non-search platform clusters (e.g., Jira), anti-fragmentation (`Misc`/`Other` prevention), and multi-batch consistency rules are embedded automatically (see [and.261124.mcp-server.md](./and.261124.mcp-server.md)).
   - **Batching:** Workspaces exceeding `180` unique pages offer automatic `150`-page batches so prompts fit comfortably in any chat window.
2. **Step 2 — Run in Your AI:**
   - Displays page count, pre-detected exact duplicates, and estimated token count.
   - Provides **`Copy AI Prompt`**, **`Download .txt`**, and collapsible **`Preview prompt`**.
   - Provides a paste textarea + **`Paste from clipboard`** with forgiving JSON extraction (stripping markdown fences and surrounding prose) and live validation. If invalid, shows the exact error plus **`Copy fix prompt`** so the user can ask their AI to repair its output in one click.
3. **Step 3 — Review & Apply:**
   - Unified checklist of **Proposed Removals** (badged `Exact` or `AI`, showing kept page and `reason`) and **Category & Tag Updates** (`Old → New`, `New` category pill, tag list), plus unchanged/omitted counts.
   - Granular checkboxes with `All`/`None` controls per section.
   - Atomic save via `PUT /api/library` with `snapshotLabel: "Before AI organize · <Workspace>"`, showing a post-apply toast with a one-click **`Undo`** action.

### 3.5 Snapshots & History Management
- **Schema Migration:** Add nullable `label TEXT` column to SQLite `history` table (`PRAGMA table_info(history)` → `ALTER TABLE history ADD COLUMN label TEXT`) in `storage.rs`.
- **API Endpoints** (loopback-protected; mutations require `X-Library-Token`):
  - `GET /api/history` — list snapshots (`id`, `revision`, `savedAt`, `pages`, `label`).
  - `POST /api/history` — create a named manual snapshot (`{ label }`).
  - `GET /api/history/{id}/export` — download snapshot as JSON (`tab-library-snapshot-<id>.json`).
  - `POST /api/history/{id}/restore` — restore snapshot atomically (recording a `"Before restoring snapshot #<id>"` snapshot first so restore itself is reversible).
  - `DELETE /api/history/{id}` — permanently delete a snapshot.
- **Dashboard UI:** **Snapshots & history…** dialog under `Tab Library ▾` with **Save snapshot now**, plus per-snapshot **Restore**, **Download**, and two-click **Delete** actions.
