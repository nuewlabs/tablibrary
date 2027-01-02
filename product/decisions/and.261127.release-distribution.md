# Release Distribution & Install Paths

- **ID:** `and.261127.release-distribution`
- **Status:** Accepted
- **Date:** 2026-11-27, release pipeline updated 2027-01-02
- **Deciders:** Product owner
- **Scope:** repository root, `apps/tablibrary`, `apps/browser-extension`, `.github/workflows`

## 1. Context & Problem

TabLibrary is a background service written in Rust, a browser dashboard on
`localhost:8765`, and a Chromium companion extension. Installing it takes a
Rust toolchain, a terminal, and Chrome Developer mode:

1. **Build from source:** `cargo build --release` needs Rust installed.
2. **Terminal-only service setup:** `tablibrary service install` is the only
   way to start the always-on service.
3. **Developer-mode extension:** `tablibrary extension install` stages an
   unpacked extension. Each browser profile needs Developer mode,
   **Load unpacked**, and a folder picker. Managed browsers often block
   unpacked extensions.
4. **No release artifacts:** no LICENSE, root README, release workflow, signed
   binary, or store listing exists.

Developers can follow this path. Most people cannot, and should not have to.
On macOS 15 and later, an unsigned app downloaded from the web also needs
**System Settings → Privacy & Security → Open Anyway** before it runs.

## 2. Goals & Non-Goals

### Goals
- **Everyone path:** a person with no developer tools goes from the download
  page to their first imported tabs in under 2 minutes, with no Terminal, no
  Developer mode, and no Gatekeeper warning.
- **Developer path:** a person with Rust installs from a clone with
  `cargo install` and `tablibrary service install`, and loads the unpacked
  extension in Developer mode.
- Both paths run the same binary, the same service, the same data directory,
  and the same extension ID.
- Keep the privacy principle in [product.md](../product.md): the app makes no
  network requests of its own.
- One script builds every release artifact, locally and in CI.

### Non-Goals
- Linux and Windows installers. Both keep `tablibrary serve` from source
  until the platform stages in
  [and.261127.browsing-memory-positioning.md](./and.261127.browsing-memory-positioning.md).
- Mac App Store distribution.
- Automatic in-place app updates.
- Firefox and Safari extensions.
- Launch marketing, directory submissions, and the full user guide rewrite.
  These follow once both install paths work.

## 3. Options Considered

### 3.1 Everyone path: how the Mac app ships

| Option | Pros | Cons | Verdict |
| :--- | :--- | :--- | :--- |
| **A. Signed, notarized `.app` in a DMG** | The standard Mac install: drag to Applications, open. Launchable from Spotlight and Launchpad. No Gatekeeper prompt. | Needs an Apple Developer ID ($99/year) and notarization in CI. | **Accepted** |
| **B. Signed `.pkg` installer** | A wizard can install the service in a post-install script. | Heavier than a DMG; macOS has no uninstaller for packages; runs scripts as root. | Rejected |
| **C. Homebrew formula or cask** | Upgrades with `brew upgrade`. | Requires Terminal and Homebrew. Fails the everyone-path goal. | Deferred: a cask pointing at the DMG costs little later |
| **D. `curl \| sh` installer** | One line. | Requires Terminal; asks people to trust a piped script. | Rejected |
| **E. Mac App Store** | Highest trust; automatic updates. | The sandbox blocks writing a LaunchAgent and the shared data directory that the CLI and MCP clients read. | Rejected |
| **F. Unsigned DMG with bypass steps** | Free. | macOS 15+ hides the bypass in System Settings. Most people stop there. | Rejected for the everyone path |

### 3.2 Everyone path: how the extension ships

| Option | Pros | Cons | Verdict |
| :--- | :--- | :--- | :--- |
| **A. Chrome Web Store listing** | One-click **Add to Chrome**; automatic updates; also installs in Brave, Arc, Vivaldi, and Edge. | $5 account, review time, privacy policy, and permission justifications. | **Accepted** |
| **B. Microsoft Edge Add-ons listing** | Native one-click install in Edge. | A second listing with its own extension ID. | **Accepted**, after the Chrome listing passes review |
| **C. Unpacked extension (Developer mode)** | Ships without review. | Fails the everyone-path goal; blocked on managed browsers. | Developer path only |
| **D. External Extensions JSON written by the app** | Chrome offers the store extension on its next start. | Chrome shows a warning-style prompt; behavior varies by browser and version. | Rejected |

### 3.3 Everyone path: how the service starts at login

| Option | Pros | Cons | Verdict |
| :--- | :--- | :--- | :--- |
| **A. LaunchAgent written by the app** | Reuses `service install`; one mechanism for app and CLI. | Moving the app to the Trash leaves the LaunchAgent file behind. | **Accepted** |
| **B. `SMAppService` agent inside the bundle** | Login Items shows the app name; deleting the app removes the agent. | New Objective-C bridge dependency; separate code path from the CLI. | Deferred until stale login items cause support issues |

## 4. Accepted Design

### 4.1 Install paths

```text
Everyone                                   Developers
────────                                   ──────────
1. Download "TabLibrary.dmg"               1. git clone …
   from GitHub Releases                    2. cargo install --path
2. Drag TabLibrary to Applications           apps/tablibrary --locked
3. Open TabLibrary                        3. tablibrary service install
   → service starts, dashboard opens          → service starts, extension staged
4. Click "Add to Chrome" in the dashboard  4. tablibrary extension install
   → Chrome Web Store, one click              --browser chrome
5. Click "Import open tabs"                   → Developer mode, Load unpacked
        │                                           │
        └──────────────┬────────────────────────────┘
                       ▼
     Same service (com.nuewlabs.tablibrary, 127.0.0.1:8765)
     Same data (~/Library/Application Support/TabLibrary/)
     Same extension ID
```

### 4.2 Mac app bundle

| Where | Name |
| :--- | :--- |
| App bundle and install path | `TabLibrary.app`, installed at `/Applications/TabLibrary.app` |
| Data and logs folders | `TabLibrary` |
| Display name: Finder, Spotlight, Login Items, alerts, dashboard, extension, store listings | TabLibrary |
| Brand line: store listings, MCP Registry, README | TabLibrary by NuewLabs |
| CLI command, binary, and Cargo package | `tablibrary` |
| MCP server name | `tablibrary` |
| Bundle ID and LaunchAgent label | `com.nuewlabs.tablibrary` |
| Database file | `tablibrary.db` |
| Home override variable | `TABLIBRARY_HOME` |
| GitHub repository | `github.com/nuewlabs/tablibrary` |
| Extension message types (wire identifiers, unchanged) | `TAB_LIBRARY_*` |
| Dashboard localStorage keys | Pre-rename prefix, unchanged: renaming them would drop saved browser settings |

TabLibrary is one word everywhere people see it, and paths stay free of
spaces. `Info.plist` sets both `CFBundleName` and `CFBundleDisplayName` to
`TabLibrary`. The code carries no legacy names: no installs exist outside the
developer's machine, which is cleaned up once by hand.

```text
TabLibrary.app/Contents/
├── Info.plist            # com.nuewlabs.tablibrary, LSUIElement, macOS 13+
├── MacOS/tablibrary     # universal (arm64 + x86_64) — the same CLI binary
└── Resources/AppIcon.icns
```

- The bundle runs the same binary as the CLI. No second executable, no
  embedded web view: the dashboard stays in the browser, per
  [and.261124.local-runtime-architecture.md](./and.261124.local-runtime-architecture.md).
- `LSUIElement` keeps the app out of the Dock; it exits after each launch.
- The bundle holds the CLI binary, so the MCP config can point at
  `/Applications/TabLibrary.app/Contents/MacOS/tablibrary`, and
  `tablibrary mcp --print-config` prints that path when run from the bundle.

### 4.3 App launch behavior

A new `tablibrary launch` command runs when the binary starts with no
subcommand from inside an `.app` bundle. Outside a bundle, no subcommand still
means `serve`.

1. **Translocated copy:** when macOS runs the app from a randomized read-only
   path (opened straight from the DMG or Downloads), show
   "Move TabLibrary to Applications, then open it again" and exit.
2. **Service registration:** write the LaunchAgent and bootstrap it when the
   LaunchAgent is missing or its program path no longer exists. A working
   developer install keeps its own binary.
3. **Version match:** when `/api/health` reports a different version than the
   launched binary, restart the service (`launchctl kickstart -k`). Replacing
   the app in Applications and opening it applies the update.
4. **Ready check:** wait up to 5 seconds for `/api/health`.
5. **Open:** open `http://localhost:<port>/` in the default browser and exit.
6. **Failure:** show a native alert (through `osascript`, no UI toolkit) with
   the cause and the log path, `~/Library/Logs/TabLibrary/server.log`.

The LaunchAgent sets `KeepAlive` to `PathState` on the program path, so launchd
stops restarting the service after the app moves to the Trash.

### 4.4 First-run onboarding in the dashboard

When the library is empty and no extension answers, the dashboard shows a
welcome panel in place of the empty state:

1. **Add the browser extension** — a button opens the store listing for the
   current browser: Edge Add-ons in Edge, the Chrome Web Store everywhere else.
   While the panel is open, the dashboard checks for the extension every 2
   seconds and marks the step done when it answers.
2. **Import your open tabs** — opens the existing import picker.
3. **Connect an AI app** *(optional)* — opens the client list from
   [and.261127.browsing-memory-positioning.md](./and.261127.browsing-memory-positioning.md)
   §4.3 once that ships.

A **Skip** link dismisses the panel for people who add pages by hand or
import JSON.

The extension also handles the reverse order. On first install
(`chrome.runtime.onInstalled`, reason `install`), it probes
`http://127.0.0.1:<port>/api/health` with a `no-cors` request, which needs no
host permission:

- **Service reachable:** open `http://localhost:<port>/?import=chrome&ext=<id>`.
- **Service unreachable:** open the download page.

### 4.5 One extension ID for store and unpacked installs

- The Chrome Web Store item ID `ppmheabhkegcboehdbhmcdcjbinklkfo` is the
  canonical ID for packaged and unpacked Chrome builds.
- The unpacked `manifest.json` `key` is the Chrome Web Store item's public key,
  so unpacked installs and store installs share one extension ID.
- The store package omits `key`.
- The native messaging host allows the store ID and the prior development ID
  `knamkfagnbeolkffeiphkomdbkncoebe` so existing extension installs retain
  vault access. The dashboard resolves the prior default ID to the store ID.
- The Edge Add-ons listing has its own ID. The dashboard tries, in order: the
  ID saved in `localStorage`, the Chrome Web Store ID, the Edge Add-ons ID.
- A new `TAB_LIBRARY_PING` message returns `{ ok, version }`. The dashboard
  uses it to detect the extension and its version.
- Store installs use port `8765`. A person on another port sets it in the
  popup's **Port** setting.

### 4.6 Developer install and release build

Developers install with two existing commands and need no extra tooling:
`cargo install --path apps/tablibrary --locked` and
`tablibrary service install`, which also stages the extension.

`ops/release/dist-macos.sh` builds the release. Every step calls a macOS tool
(`lipo`, `codesign`, `hdiutil`, `xcrun notarytool`), so a shell script is the
simplest fit; a `cargo xtask` crate would wrap the same calls and turn the
repository into a Cargo workspace. Revisit `cargo xtask` or `dist`
(axodotdev) when Linux and Windows packaging adds cross-platform build logic.

| Command | Result |
| :--- | :--- |
| `ops/release/dist-macos.sh` | Builds every release artifact into `dist/`, unsigned. |
| `ops/release/dist-macos.sh --sign --notarize` | Signs with the Developer ID (hardened runtime), notarizes with `notarytool`, and staples the ticket. |

The script builds:

- `TabLibrary-<version>.dmg`: the universal app with an Applications shortcut.
- `tablibrary-<version>-macos-universal.tar.gz`: the CLI binary alone.
- `tablibrary-extension-<version>.zip`: the store package, without `key`.
- `SHA256SUMS`.

The DMG and the CLI archive each include `LICENSE` and
`THIRD-PARTY-NOTICES.md`, which `ops/release/third-party-notices.sh` generates
from the locked dependency tree. Before building, `cargo deny check` confirms
every dependency license is on the allow list in `apps/tablibrary/deny.toml`.

The app and extension versions are computed from the changes merged to `main`;
see [Computed Versions](./and.261229.computed-versions.md). The two numbers are
separate, because the stores release the extension on their own schedule.

The output directory must be empty; `--output` selects another directory.
Rehearsals use ad-hoc signatures and are not public distribution artifacts.
The CLI is notarized inside a ZIP submission and distributed in a tar archive;
bare executables cannot carry stapled notarization tickets.

### 4.7 Release pipeline

The owner starts `.github/workflows/release.yml` by hand on `main`. It builds
each platform once, tests what it built, and leaves a draft. Publishing the
draft creates the `v*` tag.

1. **Start.** A major release needs its version typed into the workflow's form;
   any other release leaves that field empty.
2. **Check.** The workflow computes the version. It stops before building if
   that version already has a tag or a draft.
3. **Build and test,** in one job per platform:
   - Run the Rust tests, then build and package once. The macOS job calls
     `ops/release/dist-macos.sh --sign --notarize`; the Windows job is in
     [Windows Distribution](./and.261230.windows-distribution.md).
   - Run the browser tests against the packaged program: the one in the CLI
     archive on macOS, and the one in the ZIP on Windows. The app in the DMG is
     a signed copy of the same build, and `verify-macos.sh` checks it.
   - The macOS job deletes the signing credentials before those tests start.
   - Add build-provenance attestations only after the tests pass.
4. **Draft.** When both platforms pass, create a draft GitHub Release that points
   at the tested commit.
5. **Publish.** The owner completes the manual checklist and publishes.

- **A failed attempt uses up no version,** because no tag exists yet. To abandon
  a finished build, delete its draft.
- **Other merges can continue.** The draft names its commit, so `main` may move
  on while a release is prepared.
- **Provenance names the commit, not the tag,** because the tag does not exist
  during the build. Verify with `--source-ref refs/heads/main` and
  `--source-digest <commit>`.
- **Rehearsals stay unsigned.** Packaging pull requests run them, and so does
  starting the workflow on another branch. They never see secrets or create a
  draft. A release run replaces the signed rehearsal.
- The `macos-release` environment holds signing secrets, requires owner approval,
  and accepts only `main`.
- Repository visibility and release publication remain separate owner actions.
- The workflow generates a Homebrew formula and cask proposal from verified
  artifact checksums. Publishing the tap requires a public release and owner
  review.
- Signing identity: the NuewLabs organization account in the Apple Developer
  Program, so macOS shows the organization's legal name as the developer.
- Secrets: the Developer ID Application certificate (`.p12` and password) and
  an App Store Connect API key for notarization.
- Store accounts: the Chrome Web Store and Microsoft Partner Center accounts
  belong to NuewLabs. NuewLabs declares trader status when the legal review
  confirms it qualifies; trader listings show the NuewLabs business address
  and `contact@nuewlabs.com`.
- Store uploads are manual through each store dashboard. Automate them once
  release cadence makes manual upload a cost.

### 4.8 Ops folder

Delivery and day-two files live in `ops/`, grouped by concern:

```text
ops/
├── checks/               # repository checks: old name, license headers
├── release/
│   ├── dist-macos.sh     # build, sign, notarize, and package every artifact
│   ├── third-party-notices.sh  # THIRD-PARTY-NOTICES.md for each release
│   └── macos/            # app bundle inputs: Info.plist template, AppIcon.icns
├── store/                # store listing text, screenshots, permission justifications
└── runbook/
    ├── release.md        # cut a release: tag, CI, store uploads, fresh-Mac check
    └── support.md        # logs, port conflicts, service restart, uninstall, data location
```

`.github/workflows/release.yml` stays where GitHub requires it and calls
`ops/release/dist-macos.sh`. Each folder is created with the work that first
needs it.

### 4.9 Updates

- **Extension:** the stores update it automatically.
- **App:** the **TabLibrary ▾** menu has **Check for updates…**, which opens
  the latest GitHub Release page in the browser. The app itself never contacts
  the network.
- **Applying an update:** download the DMG, drag the new app over the old one,
  open it. The version match in 4.3 restarts the service.

### 4.10 Uninstall

- **Everyone:** turn off TabLibrary in **System Settings → General → Login
  Items**, then move the app to the Trash.
- **Developers:** `tablibrary service uninstall`.
- Uninstalling never deletes data. The guide states the data folder path
  `~/Library/Application Support/TabLibrary/` and how to delete it.

### 4.11 Release documentation

- **Root `README.md`:** current release availability, source-install guidance,
  and release/support runbooks. Download and store CTAs require working public
  artifacts and an approved store listing.
- **`USER_GUIDE.md`:** app, Homebrew, direct signed CLI archive, checksum and
  provenance verification, and the MCP paths for each installation method.
- **`PRIVACY.md`:** states that the app and extension collect and send nothing.
  Both store listings link to it.
- **`LICENSE`:** required before the repository goes public.

### 4.12 Licensing

AGPL-3.0 code, Apache-2.0 contracts, and a commercial license, as decided in
[and.261127.browsing-memory-positioning.md](./and.261127.browsing-memory-positioning.md)
§4.5. Store listings call TabLibrary open source under the AGPL, with
commercial licenses available.

## 5. Phased Rollout

1. **Developer path:** `LICENSE`, CLA, root README developer section. Ships
   when the repository goes public, after the going-public gate in
   [and.261127.browsing-memory-positioning.md](./and.261127.browsing-memory-positioning.md)
   §4.5.
2. **Extension in stores:** Chrome Web Store listing, key alignment,
   `TAB_LIBRARY_PING`, known-ID lookup, first-install handoff, `PRIVACY.md`.
   Edge Add-ons follows the Chrome review.
3. **Mac app:** `tablibrary launch`, app bundle, `ops/release/dist-macos.sh`, signing
   and notarization, release workflow, dashboard welcome panel,
   **Check for updates…**.
4. **Everyone-path release:** README download section and a fresh-Mac test
   against the 2-minute goal.

## 6. Open Decisions

None.

## 7. Consequences & Risks

### Positive
- People who are not developers install the way they install other Mac apps.
- Developers keep a source install that matches the shipped binary.
- One extension ID across store and unpacked installs removes per-profile
  setup.
- The no-network privacy principle holds, including for updates.

### Negative
- Recurring cost: Apple Developer Program at $99/year.
- Store review adds days to each extension release.
- Without automatic updates, people stay on old app versions until they check.

### Risks & Mitigations

| Risk | Likelihood | Mitigation |
| :--- | :--- | :--- |
| Store review rejects a permission (`tabs`, `favicon`, `downloads`) | Medium | Justify each permission against a listed feature; drop `downloads` if JSON export moves into the dashboard. |
| Chrome's local network access rules block the extension's `no-cors` probe to `127.0.0.1`, or show a permission prompt for it | Medium | Open a bundled extension welcome page with both the dashboard and download links. |
| Port 8765 is taken on a person's Mac | Low | The launch alert names the port conflict; `config.json` and the popup **Port** setting move it. |
| A stale LaunchAgent remains after the app is trashed | Medium | `PathState` stops restarts; the guide covers Login Items; adopt `SMAppService` if this shows up in support. |
| Changing the unpacked `key` changes existing developer extension IDs | High, once | The `?import=chrome&ext=<id>` handoff re-registers the new ID on next import. |
| Old app with a newer store extension | Medium | Message handlers ignore unknown fields; `TAB_LIBRARY_PING` reports the version so the dashboard can prompt for an app update. |
| A macOS-only problem in shared code first appears in the release run | Medium | No tag exists yet, so fix it and start again. A full CI run can be started on any branch that looks risky. |
| The Intel half of the universal Mac program is not run by any test | Low | The hosted Macs are Apple Silicon. `verify-macos.sh` checks that both halves are present and signed. |

## 8. Related Records

- [and.261124.local-runtime-architecture.md](./and.261124.local-runtime-architecture.md): service, data directory, Phase 3 packaging.
- [and.261124.browser-extension-companion.md](./and.261124.browser-extension-companion.md): deterministic `key`, store distribution roadmap.
- [and.261124.mcp-server.md](./and.261124.mcp-server.md): `--print-config` output path.
