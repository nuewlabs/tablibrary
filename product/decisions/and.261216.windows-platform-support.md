# Windows Platform Support

- **ID:** `and.261216.windows-platform-support`
- **Status:** Implemented
- **Date:** 2026-12-16
- **Scope:** `apps/tablibrary`, `apps/browser-extension`

## 1. Context & Problem

The background service, quick unlock, browser discovery, profile-targeted
opening, extension staging, and native messaging host all relied on macOS
facilities (`launchd`, LocalAuthentication, the login Keychain, `open`,
AppleScript, `pbcopy`, and per-browser `NativeMessagingHosts` folders). On
Windows the binary built and served the dashboard, but `service` failed, quick
unlock was unavailable, no browsers were discovered, targeted opening was
refused, and the native host could not be registered.

## 2. Goals & Non-Goals

### Goals

- Run the same binary, dashboard, and extension on Windows 10 and 11 with
  macOS feature parity and no administrator rights.
- Keep every platform difference behind the existing module boundaries
  (`service`, `presence`, `keychain`, `browsers`, `broker`, `extension`).
- Keep all data local and readable only by the signed-in user.

### Non-Goals

- A signed installer or code signing. The prebuilt archive and `winget` package
  are in [Windows Distribution](./and.261230.windows-distribution.md).
- Linux service management.

## 3. Accepted Design

- **Paths:** data, logs, and the staged extension live in
  `%LOCALAPPDATA%\TabLibrary\`. Files inherit that folder's owner-only ACL
  instead of Unix `0600` modes.
- **Service:** `tablibrary service install` registers a per-user Task
  Scheduler task named `TabLibrary` from an XML definition saved beside the
  data. It starts at sign-in with the user's interactive token, runs with
  least privilege, has no time limit, and restarts after a failure. The task
  runs `serve --background-log <log>`, which detaches from the console and
  appends output to the log; `--data-dir` carries a `TABLIBRARY_HOME`
  override (tasks installed earlier pass `--home`, which remains an alias).
  `start`, `restart`, and `status` map to `schtasks` and the health probe.
- **Clean stop (macOS and Windows):** `/api/health` reports the server's pid.
  `service stop`, `restart`, `uninstall`, and reinstall act only on a pid that
  both the health response and `runtime.json` report, then ask that process
  to exit: `SIGTERM` on macOS, and on Windows a named event
  (`Local\com.nuewlabs.tablibrary.shutdown.<pid>`) the server waits on. The
  server drains requests, closes SQLite, and removes `runtime.json`. Windows
  falls back to `schtasks /End` after 15 seconds; macOS `launchd` force-quits
  after `ExitTimeOut` (20 seconds), and `restart` lets `KeepAlive` relaunch
  the cleanly stopped server instead of `kickstart -k`.
- **Log rotation (macOS and Windows):** both services pass
  `--background-log`, so the server owns its log. It rotates at 5 MiB on
  start and every minute, keeping `server.log.1`–`.3`, and repoints stdout and
  stderr at the new file. `service logs` spans the current and previous file.
- **Upgrades:** stop the service, install the new binary, then reinstall the
  service and update the extension. Windows cannot replace a running
  executable, and each connected browser runs a `vault-host` helper from the
  same file. `service stop` and `uninstall` therefore also set each helper's
  own event (`Local\com.nuewlabs.tablibrary.vault-host-shutdown.<pid>`). The
  helper finishes its current request and exits, and the browser starts a new
  one when the extension next needs the vault. Other processes using the file,
  such as an MCP connection, are named in a warning and left running.
- **Quick unlock:** Windows Hello (`UserConsentVerifier`) replaces Touch ID.
  The prompt is parented to the foreground window, so it opens over the
  dashboard or extension popup that asked for it, and times out after two
  minutes. The quick-unlock key is a generic credential in Windows Credential
  Manager, read only after approval. UI and server messages name Windows
  Hello on Windows.
- **Session invalidation:** an unlocked session ends when the workstation is
  locked, when the session is no longer the active one, or when the machine
  has slept since unlock (the gap between interrupt time and unbiased
  interrupt time grows).
- **Browsers:** Chrome and Edge are discovered from their executables under
  `%LOCALAPPDATA%` or Program Files, with profiles and Edge workspaces read
  from `%LOCALAPPDATA%\<vendor>\User Data`. No extra permission is needed, so
  the dashboard hides the macOS Full Disk Access guidance. Targeted opens run
  the browser executable with `--profile-directory` and `--new-window`. Edge
  workspace opens launch the workspace, then open the URLs in the profile's
  active window. Default-browser opens use the shell; new windows use the
  registered `https` handler when it accepts `--new-window`.
- **Extension & native host:** `extension install` copies the folder path
  with the Win32 clipboard, opens the browser's extensions page through its
  executable, and prints Windows folder-picker steps. `vault install-host`
  writes the manifest to `%LOCALAPPDATA%\TabLibrary\NativeMessagingHosts\`,
  a `vault-host.cmd` launcher beside the data, and the browser's
  `HKEY_CURRENT_USER\Software\…\NativeMessagingHosts` key.
- **Durability:** vault writes skip the directory `fsync` on Windows, where
  NTFS journals the rename and directories cannot be opened for sync.
- **Dev & tests:** `tablibrary serve --dev` is the development server on
  every platform. Deno tests run binaries
  directly on Windows (`--allow-run`) and through `/bin/bash` elsewhere.

## 4. Consequences & Risks

- The task's console window can flash briefly at sign-in before the server
  detaches from it.
- Microsoft Defender's behaviour model (`Behavior:Win32/Execution.A!ml`)
  flagged the unsigned binary when it ran from `%TEMP%` and registered the
  sign-in task. Defender removed the task, stopped the server, and then blocked
  every copy of that build. The supported install locations are
  permanent ones: winget's package folder, `%LOCALAPPDATA%\Programs\TabLibrary`,
  or `~\.cargo\bin`.
- Credential Manager, unlike the macOS data-protection Keychain, is readable by
  any process running as the user; as on macOS, TabLibrary enforces the
  approval before it reads the key.
- Arc on Windows has no documented native messaging registry key; its host
  registration uses Chrome's key.
- The staged-extension E2E test is skipped on Windows because the browser
  reads native hosts only from the real per-user registry.
