# TabLibrary Agent Memory

TabLibrary is a local-first macOS and Windows app (`apps/tablibrary`) and
Chromium companion extension (`apps/browser-extension`) for organizing saved
pages, Markdown notes, linked logins, and encrypted secure notes.

## Memory Discipline

- `.claude/` stores durable principles, invariants, and accepted outcomes only.
- Write current-state rules and outcomes directly. Omit exploration paths,
  rejected alternatives, change narration, and references to superseded UI or
  code. Git history and `product/decisions/` hold chronology and rationale.
- Update `.claude/` rules when a principle or product outcome changes; replace
  obsolete statements in place.

## Repository Map

- `apps/tablibrary/` — Standalone Rust server (`src/`), embedded vanilla
  HTML/CSS/JS dashboard (`index.html`, `styles.css`, `app.js`), and Deno/Chromium
  tests (`tests/`).
- `apps/browser-extension/` — Manifest V3 extension (`extension/`) and Deno
  tests (`tests/`).
- `product/product.md` — Living product overview and principles.
- `product/decisions/` — Architecture and UX decision records (`and.*.md`).
- `.claude/rules/` — Scoped rules auto-loaded by path.

## Architecture & Security Invariants

- **Local-only privacy:** All data stays on `127.0.0.1` in owner-only (`0600`
  on Unix; the per-user `%LOCALAPPDATA%` ACL on Windows) SQLite
  (`tablibrary.db`) and encrypted vault (`tablibrary.vault`). Use zero
  remote fonts, telemetry, CDNs, or external favicon requests.
- **Platform boundaries:** OS-specific code stays behind `cfg` in `service`
  (launchd / Task Scheduler), `presence` (Touch ID / Windows Hello),
  `keychain` (Keychain / Credential Manager), `browsers`, `broker`,
  `extension`, and `win`. UI names the approval method per platform
  (`PRESENCE_NAME`).
- **Zero frontend build tooling:** Dashboard and extension UI use vanilla HTML,
  CSS, and ES modules with no bundler or npm dependencies.
- **Embedded static assets:** The Rust binary embeds dashboard assets at compile
  time. Rebuild the release binary before running Chromium dashboard E2E tests.
- **Safe writes:** Library writes validate inputs, enforce optimistic
  concurrency (`version` / conflict checks), and preserve history snapshots.
- **Vault boundaries:** Regular Markdown notes are unencrypted and editable
  while the vault is locked. Logins and secure notes stay encrypted in
  `tablibrary.vault` and require explicit unlock (Touch ID, Windows Hello, or
  passphrase).

## Scoped Rules

- [UI Design Principles](./rules/ui-design-principles.md)
- [UI Review Checklist](./rules/ui-review-checklist.md)

Keep `product/decisions/` and `README.md` aligned when documented behavior
changes.

## Verification Commands

- `cargo test --locked --manifest-path apps/tablibrary/Cargo.toml`
- `cargo clippy --locked --manifest-path apps/tablibrary/Cargo.toml --all-targets -- -D warnings`
- `cargo fmt --manifest-path apps/tablibrary/Cargo.toml --check`
- `cargo build --locked --release --manifest-path apps/tablibrary/Cargo.toml`
- `deno lint apps/tablibrary apps/browser-extension`
- `deno test --allow-read --allow-write --allow-run=/bin/bash --allow-env apps/browser-extension/tests`
- `deno test --allow-read --allow-write --allow-net=127.0.0.1 --allow-run=/bin/bash --allow-env apps/tablibrary/tests`
  (set `TABLIBRARY_CHROMIUM` to Chrome for Testing for staged-extension popup
  E2E runs)
- On Windows, replace `--allow-run=/bin/bash` with `--allow-run` in both Deno
  test commands.
