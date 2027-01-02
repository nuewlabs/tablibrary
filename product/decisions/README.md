# Design & Architecture Decision Records

This directory captures point-in-time architectural decisions and UX/system
design records (`ADR + Design`) for TabLibrary. Living product documentation
lives in [product.md](../product.md).

## Naming Convention

Files follow `<prefix>.<YYMMDD>.<slug>.md`:

- **`prefix`**: `and` (ADR + Design record)
- **`YYMMDD`**: creation date as a chronological version stamp (e.g., `261124`)
- **`slug`**: short kebab-case topic

## Status Lifecycle

`Proposed` → `Accepted` → `Implemented` *(or `Superseded`)*

## Index

| Record | Title | Status | Date |
| :--- | :--- | :--- | :--- |
| [and.261123.single-tier-workspaces.md](./and.261123.single-tier-workspaces.md) | Single-Tier Workspaces | Implemented | 2026-11-23 |
| [and.261124.local-runtime-architecture.md](./and.261124.local-runtime-architecture.md) | Local Runtime Strategy & Standalone Architecture | Implemented | 2026-11-24 |
| [and.261124.browser-extension-companion.md](./and.261124.browser-extension-companion.md) | Browser Extension Companion Architecture | Implemented | 2026-11-24 |
| [and.261124.ai-workspace-organization.md](./and.261124.ai-workspace-organization.md) | AI-Assisted Workspace Organization & Snapshots/History | Implemented *(Phase 1)* | 2026-11-24 |
| [and.261124.mcp-server.md](./and.261124.mcp-server.md) | Local MCP Server (`tab-library mcp`) & Categorization Prompt Rules | Implemented | 2026-11-24 |
| [and.261126.scannable-page-rows.md](./and.261126.scannable-page-rows.md) | Scannable Page Rows | Implemented | 2026-11-26 |
| [and.261127.release-distribution.md](./and.261127.release-distribution.md) | Release Distribution & Install Paths | Accepted | 2026-11-27 |
| [and.261127.browsing-memory-positioning.md](./and.261127.browsing-memory-positioning.md) | Positioning, Licensing & Platform Trajectory | Accepted | 2026-11-27 |
| [and.261202.profile-opening-ux.md](./and.261202.profile-opening-ux.md) | Profile Opening & Action Menu UX | Implemented | 2026-12-02 |
| [and.261206.page-notes-and-credentials.md](./and.261206.page-notes-and-credentials.md) | Page Notes & Linked Login Credentials | Implemented | 2026-12-06 |
| [and.261209.inline-page-ordering.md](./and.261209.inline-page-ordering.md) | Inline Category Page Ordering | Implemented | 2026-12-09 |
| [and.261216.windows-platform-support.md](./and.261216.windows-platform-support.md) | Windows Platform Support | Implemented | 2026-12-16 |
| [and.261229.computed-versions.md](./and.261229.computed-versions.md) | Computed Versions | Implemented | 2026-12-29 |
| [and.261229.credential-roadmap.md](./and.261229.credential-roadmap.md) | Credential Roadmap: Password-Manager Parity on Local Terms | Accepted | 2026-12-29 |
| [and.261230.vault-backups.md](./and.261230.vault-backups.md) | Automatic Vault Backups | Implemented | 2026-12-30 |
| [and.261230.windows-distribution.md](./and.261230.windows-distribution.md) | Windows Distribution | Accepted | 2026-12-30 |
| [and.261230.vault-recovery.md](./and.261230.vault-recovery.md) | Vault Recovery: Previous Passwords & Deleted Entries | Implemented | 2026-12-30 |
| [and.261230.shared-categories.md](./and.261230.shared-categories.md) | Shared Categories & Multi-Library Organizing | Accepted | 2026-12-30 |
| [and.270101.logins-view.md](./and.270101.logins-view.md) | Logins View on the Main Screen | Implemented | 2027-01-01 |
