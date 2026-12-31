# Windows Distribution

- **ID:** `and.261230.windows-distribution`
- **Status:** Accepted
- **Date:** 2026-12-30
- **Scope:** `ops/release`, `.github/workflows/release.yml`
- **Builds on:** [Windows Platform Support](./and.261216.windows-platform-support.md),
  [Release Distribution & Install Paths](./and.261127.release-distribution.md)

## 1. Summary

TabLibrary runs on Windows, but installing it needed a Rust toolchain. Each
release now also builds a Windows archive, and winget installs that archive.

## 2. Decision

- **Archive:** `tablibrary-<version>-windows-x64.zip` holds `tablibrary.exe`, the
  license, and the third-party notices. `ops/release/dist-windows.sh` builds and
  checks it, on a hosted runner or a developer's PC.
- **Static C runtime:** the program runs on a PC that has never had the Visual
  C++ redistributable.
- **One release:** the draft release needs both the macOS and the Windows build,
  and one `SHA256SUMS` lists every file. Both have provenance attestations.
- **winget:** `NuewLabs.TabLibrary` is a portable package inside the ZIP. It needs
  no installer and no administrator rights, and adds the `tablibrary` command.
  `ops/release/prepare-winget.sh` writes the manifests from the checked archive. A
  person submits them after the release is public.
- **Setup stays a command:** a portable package cannot run a step after install,
  so `tablibrary service install` starts the service, as with the Homebrew CLI.

## 3. Non-Goals

- An MSI or MSIX installer, or a Start menu entry.
- ARM64. Windows on ARM can run the x64 program under emulation; this is
  untested.
- Submitting to winget from the workflow, which would need a token that can write
  to a public fork.

## 4. Consequences & Risks

- The program is not code-signed, so SmartScreen can warn and Defender can be
  stricter. A certificate is a separate purchase and decision.
- winget cannot replace a running program, so an update starts with
  `tablibrary service stop`, which also closes the browsers' vault helpers.
