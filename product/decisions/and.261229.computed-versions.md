# Computed Versions

- **ID:** `and.261229.computed-versions`
- **Status:** Implemented
- **Date:** 2026-12-29, release rule updated 2026-12-30, release tags updated
  2027-01-02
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

1. Builds between releases stay on the last release's minor, and each raises
   the patch.
2. A release raises the minor once, however many features it holds.
3. A release without a feature raises only the patch.
4. A major release is manual and prompted.

A build is a commit, whatever it changes, so rebuilding a commit gives the same
version. Two constraints shape how
the number is stored: the `main` ruleset accepts changes only through pull
requests, so a workflow cannot push a bump commit, and builds use `--locked`.

## 2. Decision

The version is computed from git history when the app is built or packaged.
No commit stores it.

### 2.1 Rules

Pull requests merge by squash, so each merge is one commit on `main` titled by
its pull request.

**App**, after release 0.3.1:

| Commit | Version |
| :--- | :--- |
| A build with `N` commits since the release | 0.3.(1 + N) |
| The release, when a `feat: …` or `feat(scope): …` merged | 0.4.0 |
| The release, when none did | The same as its build |

Tagging a commit gives it the tag's version, so the release build of the commit
that tested as 0.3.32 reports 0.4.0. The release workflow builds before the real
tag exists, so it adds the tag to its own clone and never pushes it. Publishing
the release creates the tag on GitHub, at the same commit.

**Extension:** it has no release tags to count from, so each merge applies in
order: a `feat` title raises the minor and resets the patch, and any other
title raises the patch.

| Component | Base version | Major release |
| :--- | :--- | :--- |
| App | Highest `v*` tag reachable from the commit | The owner types the version when starting the release workflow |
| Extension | `version` in `manifest.json`, from the commit that set it | `ops/release/extension-major.sh` edits `manifest.json` for a pull request |

Both kinds of major release continue only after the person types the new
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
- The release workflow refuses a typed version that is neither the computed
  version of the next release nor the next major version.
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
| Push the tag first, then build | A failed build uses up the version, because a pushed `v*` tag cannot be moved or deleted. |

## 4. Consequences

- A commit has the same version on every machine, except that tagging it as a
  release changes it.
- Uncommitted changes do not change the version, so commit before installing a
  build whose version has to be new.
- A build from a topic branch counts that branch's own commits, so two branches
  can share a version, and merging by squash can lower the count.
- A patch release skips values, because the commits before it also count.
- A wrong change type cannot be corrected after merge, because history on
  `main` is fixed. Check the title before merging.
- Workflows that build the app or package a release fetch full history.
