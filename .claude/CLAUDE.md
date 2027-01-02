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
  HTML/CSS/JS dashboard (`index.html`, `styles.css`, the `app.js` entry point,
  and one ES module per feature in `ui/`), and Deno/Chromium tests (`tests/`).
- `apps/browser-extension/` — Manifest V3 extension (`extension/`) and Deno
  tests (`tests/`). The popup's `popup.js` entry wires one module per feature
  in `extension/popup/`; decisions live in DOM-free `popup/model.js`, tested
  directly. The server stages every file listed in `src/extension.rs`.
- `product/product.md` — Living product overview and principles.
- `product/decisions/` — Architecture and UX decision records (`and.*.md`).
- `.claude/rules/` — Scoped rules auto-loaded by path.

## Architecture & Security Invariants

- **Local-only privacy:** All data stays on `127.0.0.1` in owner-only (`0600`
  on Unix; the per-user `%LOCALAPPDATA%` ACL on Windows) SQLite
  (`tablibrary.db`) and encrypted vault (`tablibrary.vault`). Use zero
  remote fonts, telemetry, CDNs, or external favicon requests. The one
  outbound request is the opt-in, on-demand Have I Been Pwned breach check,
  which sends only 5-character SHA-1 prefixes (`and.261229.breach-check`).
- **Platform boundaries:** OS-specific code stays behind `cfg` in `service`
  (launchd / Task Scheduler), `presence` (Touch ID / Windows Hello),
  `keychain` (Keychain / Credential Manager), `browsers`, `broker`,
  `extension`, and `win`. UI names the approval method per platform
  (`PRESENCE_NAME`).
- **Zero frontend build tooling:** Dashboard and extension UI use vanilla HTML,
  CSS, and ES modules with no bundler or npm dependencies.
- **Embedded static assets:** The Rust binary embeds dashboard assets at compile
  time; each dashboard module is listed in `STATIC_ASSETS`
  (`src/server/mod.rs`), and a test fails when an imported module is not
  served. Rebuild the release binary before running Chromium dashboard E2E
  tests.
- **Dashboard modules:** Each `ui/` module owns one feature's state and
  declarations and wires its controls in an exported `init…()` function;
  `app.js` calls those in a fixed order, then runs startup.
- **Safe writes:** Library writes validate inputs, enforce optimistic
  concurrency (`version` / conflict checks), and preserve history snapshots.
- **Typed library document:** `src/document.rs` defines the document
  (`LibraryDocument`, `Workspace`, `TabGroup`, `Page`). Untrusted JSON enters
  only through `LibraryDocument::parse`, every save re-runs `validate()`, and
  each type's `extra` map carries fields the server does not model so
  documents round-trip without loss. Code reads and edits typed fields, never
  JSON paths.
- **Shared categories:** Pages store a plain category name; it is shared when
  the document's `sharedCategories` lists it and local to its library
  otherwise. The rules live in DOM-free `shared-categories.js` and
  `validate()` enforces the same limits. `src/categories.rs` decides which
  names mean the same and merges them with the same rules. Exports or archives
  of one library leave the list out.
- **Kept out of AI:** MCP tools read the library only through
  `LibraryDocument::visible_to_ai()`, so a library marked `keepOutOfAi` never
  appears in a response and agents cannot add pages or sign in there.
- **Organize runs:** `src/organize/` holds the one set of AI rules, the
  batches, and the checks on answers; MCP and copy and paste both call
  `organize::submit`. Runs live in their own tables, outside the library
  document. A batch never mixes libraries or names another library's
  categories, a page's first answer stands, and only the person approves new
  category names. The review is rebuilt from the latest library when shown and
  when applied, so pages edited since are skipped.
- **Versioned schema:** `PRAGMA user_version` records the SQLite schema;
  `storage/migrations.rs` applies each numbered migration once, and a database
  with a newer schema is refused rather than written.
- **Computed versions:** App and extension versions are computed from git
  history by `apps/tablibrary/build/version.rs`, which `build.rs` and
  `ops/release/version.sh` share. Between releases the app stays on the last
  release's minor and every commit raises the patch (`0.3.x`). The release
  itself raises the minor once if any `feat` merged (`0.4.0`), so every pull
  request title starts with a change type (`CONTRIBUTING.md`). Leave `Cargo.toml` at
  `0.0.0` and the `manifest.json` version alone; code reads
  `tablibrary::VERSION`. Only a person starts a major release: the app's by
  typing its version into the Release workflow, the extension's with
  `extension-major.sh`.
- **Releases are tested before they are tagged:** the Release workflow, started
  by hand on `main`, tests the packaged programs and leaves a draft. Publishing
  the draft creates the `v*` tag; nothing else pushes one.
- **Vault boundaries:** Regular Markdown notes are unencrypted and editable
  while the vault is locked. Logins and secure notes stay encrypted in
  `tablibrary.vault` and require explicit unlock (Touch ID, Windows Hello, or
  passphrase).
- **Login searches stay private:** In the Logins view the search box holds login
  names, so its text never goes into the URL or browser history, and locking
  clears it with the list (`and.270101.logins-view`).
- **Vault entry updates merge:** An upsert applies only the fields it sends
  over the stored entry; an omitted field keeps its value and `null` clears
  it. Editors send just the fields they show, never placeholders.
- **Vault changes are recoverable:** The server keeps a login's last five
  passwords inside its encrypted entry, and a deleted entry stays restorable
  for 30 days in the vault's separate `deleted` list
  (`and.261230.vault-recovery`). The service also keeps daily rotating
  encrypted copies under `backups/`; an unchanged vault only refreshes the
  newest copy's date (`and.261230.vault-backups`). Features that list, fill, check, or export
  entries read live entries only.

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
