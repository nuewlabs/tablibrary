# Computed Versions

- **ID:** `and.261229.computed-versions`
- **Status:** Implemented
- **Date:** 2026-12-29
- **Deciders:** Product owner
- **Scope:** `apps/tablibrary`, `apps/browser-extension`, `ops/release`,
  `.github/workflows`
- **Builds on:**
  [Release Distribution & Install Paths](./and.261127.release-distribution.md)

## 1. Context & Problem

The app version lived in `Cargo.toml` and the extension version in
`manifest.json`. Both were edited by hand, and nothing checked that a change
raised them, so builds of different code carried the same version.

The product owner set four rules:

1. Every build raises the patch.
2. Every fix raises the patch.
3. Every feature raises the minor.
4. A major release is manual and prompted.

A build is a merge to `main`, whatever it changes. Two constraints shape how
the number is stored: the `main` ruleset accepts changes only through pull
requests, so a workflow cannot push a bump commit, and builds use `--locked`.

## 2. Decision

The version is computed from git history when the app is built or packaged.
No commit stores it.

### 2.1 Rules

Pull requests merge by squash, so each merge is one commit on `main` titled by
its pull request. Starting from a base version, each merge applies in order:

| Title | Effect | Example from 1.4.2 |
| :--- | :--- | :--- |
| `feat: …` or `feat(scope): …` | Raises the minor and resets the patch | 1.5.0 |
| Any other title | Raises the patch | 1.4.3 |

A merge raises one number once: a feature is also a build, but it raises only
the minor.

| Component | Base version | Major release |
| :--- | :--- | :--- |
| App | Highest `v*` tag reachable from the commit | `ops/release/tag-release.sh --major` tags the commit |
| Extension | `version` in `manifest.json`, from the commit that set it | `ops/release/extension-major.sh` edits `manifest.json` for a pull request |

Both major-release scripts continue only after the person types the new
version. The extension's base is its manifest because app release tags do not
carry its version, and the stores never accept a lower one. It counts every
merge, including those that leave the extension unchanged.

### 2.2 Where it runs

- `apps/tablibrary/build/version.rs` holds the rules and uses only the standard
  library.
- `apps/tablibrary/build.rs` stamps the binary (`tablibrary::VERSION`) and the
  extension manifest embedded in it. On Windows it also writes the version to
  the executable's file details, which Explorer and `Get-Command` show.
  `Cargo.toml` stays at `0.0.0`, so Cargo's own output, such as
  `Installing tablibrary v0.0.0`, always shows the placeholder.
- `ops/release/version.sh` compiles the same file with `rustc` for the packaging
  scripts and workflows.

### 2.3 Enforcement

- The `PR title` workflow fails a pull request to `main` whose title has no
  change type, and the `main` ruleset requires it.
- The release workflow refuses a `v*` tag that is neither the computed version
  of its commit nor the next major version.
- A shallow clone, or one without release tags, cannot be counted. Release
  scripts then fail. A source build, such as one from a downloaded archive,
  warns and reports `0.0.0`.

## 3. Alternatives

| Option | Why not |
| :--- | :--- |
| A workflow commits each bump | Needs a bypass of the `main` ruleset and doubles the commits. |
| Each pull request edits the version | Open pull requests conflict with each other, and the number is easy to forget. |
| CI run number as the patch | Differs between reruns and cannot be reproduced locally. |
| Labels mark features | Labels are not in git history, so a local build could not read them. |

## 4. Consequences

- A commit has the same version on every machine, except that tagging it as a
  major release changes it.
- A build from a topic branch counts that branch's own commits, so its version
  is a preview, not a release number.
- Release numbers skip values, because merges between releases also count.
- A wrong change type cannot be corrected after merge, because history on
  `main` is fixed. Check the title before merging.
- Workflows that build the app or package a release fetch full history.
