# Contributing to TabLibrary

## Before you start

- **Sign the CLA.** Every contribution is accepted under the
  [Contributor License Agreement](CLA.md). You accept it once, by commenting on
  your first pull request. If you contribute on behalf of an employer,
  your employer signs the [entity agreement](CLA-ENTITY.md) first. See
  [LICENSING.md](LICENSING.md) for why.
- **Mark AI-generated code.** Say in the pull request which parts an AI tool
  generated; you are responsible for reviewing them.
- **Decisions first.** Record a change to architecture, data, privacy, or UX
  in [product/decisions/](product/decisions/README.md) before building it.
  Open an issue first for anything larger than a fix.
- **Send code only through pull requests.** Code in an issue or discussion
  from someone who has not accepted the CLA cannot be used.
- **Follow the [Code of Conduct](CODE_OF_CONDUCT.md).** Its community leaders
  are the NuewLabs maintainers.
- **Report security issues privately** as described in
  [SECURITY.md](SECURITY.md).

## Repository layout

```text
apps/
├── tablibrary/         # Rust service and CLI, SQLite storage, web dashboard
└── browser-extension/  # Chromium MV3 companion extension
ops/                    # Delivery and day-two scripts
product/
├── product.md          # Product principles, features, and roadmap
└── decisions/          # ADR + Design records
```

The dashboard is vanilla HTML, CSS, and JavaScript, embedded in the Rust
binary. The binary also embeds the extension and stages it with
`tablibrary extension install`.

## Develop

Requires a [Rust toolchain](https://rustup.rs) (1.89+) and
[Deno](https://deno.com) for the JavaScript tests. [mise](https://mise.jdx.dev)
installs the pinned license tools (`cargo-deny`, `cargo-about`) with
`mise install`.

Dev mode serves the dashboard files from disk on port `8766` with its own
database in `.dev/`, so your live library stays untouched:

```sh
cargo run --locked --manifest-path apps/tablibrary/Cargo.toml -- serve --dev
```

## Check your change

CI runs these checks on your pull request. Run the ones for the code you
changed to find problems sooner.

The Deno suites run the release binary, so build it first. Set
`TABLIBRARY_CHROMIUM` to the Chrome for Testing executable for the staged
extension test. The browser suites require Chromium and use temporary data
directories and browser profiles. The vault end-to-end tests use the real OS
session, so run them with the desktop unlocked; the Rust tests use a
`ControlledSessionMonitor` and pass either way.

```sh
deno lint apps/tablibrary apps/browser-extension ops/github
git ls-files -z '*.js' '*.mjs' | xargs -0 deno fmt --check
cargo fmt --manifest-path apps/tablibrary/Cargo.toml --check
cargo clippy --locked --manifest-path apps/tablibrary/Cargo.toml --all-targets -- -D warnings
cargo build --locked --release --manifest-path apps/tablibrary/Cargo.toml
cargo test --locked --manifest-path apps/tablibrary/Cargo.toml
deno test --allow-read --allow-write --allow-net=127.0.0.1 --allow-run=/bin/bash --allow-env apps/tablibrary/tests
deno test --allow-read --allow-write --allow-run=/bin/bash --allow-env apps/browser-extension/tests
deno test --allow-read ops/github/tests
deno lint ops/release
deno test --allow-read --allow-write --allow-run=/bin/bash,/usr/bin/unzip --allow-env ops/release/release_test.js
(cd apps/tablibrary && cargo deny --locked check advisories licenses bans sources)
ops/checks/name-check.sh
ops/checks/license-headers.sh
```

On Windows, run the Deno suites with `--allow-run` instead of
`--allow-run=/bin/bash`; they start binaries directly there. Chromium tests find
Chrome or Edge automatically, and the mock login server uses `openssl` from
`PATH` or Git for Windows. The staged-extension test is skipped on Windows
because browsers find native hosts only through the real per-user registry.

Packaging changes also require the unsigned macOS rehearsal in the
[release runbook](ops/runbook/release.md). Rehearsal artifacts are not public
downloads.

A new dependency must use a license on the allow list in
`apps/tablibrary/deny.toml`; adding a license to that list needs a decision
record.

## Open a pull request

- **Branch from `main`** in your fork. `main` accepts changes only through
  pull requests.
- **CI runs the checks above**, checks that every target compiles on Rust
  1.89, and builds the locked release on stable. All required jobs must pass,
  and maintainers cannot skip them. A change runs only the tests it can affect,
  and a skipped job counts as passing: docs, the site, and `ops/` skip the app
  tests, and only macOS code, dependencies, and the extension need macOS.
  `ops/github/changed-jobs.mjs` decides. Merging does not run the tests again.
- **The CLA check** asks each commit author who has not yet accepted the CLA
  to reply with the sentence it gives. It also asks the person who opened the
  pull request. Commits must use an email linked to your GitHub account.
- **A maintainer reviews** every pull request. A new push after approval
  needs a fresh approval, and every review thread must be resolved.
- **Pull requests merge by squash.** The pull request title becomes the
  commit title on `main`, so write it as one imperative line that starts with
  a change type, such as `feat: add CSV export` or
  `fix(vault): keep the lock timer`.
- **The change type sets the next release.** One or more `feat` changes raise
  the minor version once. With only `fix`, `build`, `chore`, `ci`, `docs`,
  `perf`, `refactor`, `revert`, and `test` changes, the release is a patch.
  Until then, every commit raises the patch of the last release. The PR title check fails without one of these types.
  Do not edit version numbers; maintainers start major releases from the
  [release runbook](ops/runbook/release.md#versions).

## Rules

- **Privacy is a hard rule.** No outbound network requests, remote assets, or
  telemetry. The server binds to `127.0.0.1` only. The opt-in breach check
  is the one exception; a new request needs a decision record, an off-by-default
  setting that names it, and a `PRIVACY.md` update first.
- **Never commit personal data.** Databases and tab exports hold private URLs
  and are gitignored. Use synthetic data in tests and screenshots.
- **Keep the contracts stable.** Schema v1 JSON, the SQLite schema, the HTTP
  API, the MCP tools, and the extension messages are shared by the
  dashboard, CLI, extension, and MCP server.
- **Change the SQLite schema only through a migration.** Append the next
  numbered `Migration` in `apps/tablibrary/src/storage/migrations.rs` and
  bump `SCHEMA_VERSION`; never edit a released migration. Older builds refuse
  databases with a newer schema.
- **Start every source file with the license header,** in the file's comment
  style, after any `#!` or `<!doctype html>` line:

  ```text
  SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
  SPDX-License-Identifier: AGPL-3.0-only
  ```
- **Test behavior.** Name each test after the behavior it proves.
- **Keep tests away from your library.** Tests that run the binary set both
  `HOME` and `TABLIBRARY_HOME` to a temporary folder.
- **Separate commits.** Keep refactors and behavior changes in separate
  commits.
