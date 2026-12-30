# TabLibrary

**TabLibrary by NuewLabs** — private browsing memory for you and your AI
agents.

TabLibrary runs quietly on your machine and keeps every page you save, across
browsers and profiles, in a SQLite library you own. Find any page in a
keystroke, or let your AI agents search and organize it over MCP. Nothing
leaves your computer unless you ask.

## Why TabLibrary

- **Memory your AI agents can use.** Claude, Cursor, Gemini CLI, and other
  agents connect through a local MCP server to search your library, summarize a
  workspace, and propose a cleanup. Every change waits for your review. They
  can also sign in to a saved page after you approve with Touch ID or Windows
  Hello, without ever seeing the password. No MCP
  app? Organize with any LLM by copy and paste.
- **Clear out hundreds of tabs at once.** Save every window and tab group in
  one pass. Duplicates and already-saved pages are caught, and nothing closes
  your live tabs.
- **Find a page in seconds.** Start typing to search titles, sites, tags, and
  categories. Narrow results with `#tag`, `site:`, `cat:`, and `is:dupe`.
  Site icons and clean titles make lists quick to scan.
- **One library across browsers and profiles.** Chrome, Edge, Brave, Arc, and
  Vivaldi share one library. Separate workspaces keep Personal and each client
  apart, and links open in the profile you are using.
- **Private by design.** Runs on `127.0.0.1` only. No account, cloud, or
  telemetry. The only outbound request is an optional breach check you run
  yourself, which sends 5 characters of a password hash. The database file is readable only by
  you (`0600` on macOS; your per-user `%LOCALAPPDATA%` folder on Windows).
- **Your data stays open.** Plain SQLite you can query with `sqlite3`, Schema v1
  JSON export and import, and automatic snapshots with undo.

## Get Started

Requires macOS or Windows 10/11, a [Rust toolchain](https://rustup.rs)
(1.89+), and a Chromium browser. A signed Mac app and a Chrome Web Store
extension are planned; see
[Release Distribution & Install Paths](product/decisions/and.261127.release-distribution.md).
Maintainers can build and verify universal macOS release artifacts with the
[release runbook](ops/runbook/release.md). Public prebuilt downloads are not
available yet.

```sh
git clone https://github.com/nuewlabs/tablibrary.git
cd tablibrary
cargo install --path apps/tablibrary --locked

tablibrary service install                     # start at sign-in on 127.0.0.1:8765
tablibrary extension install --browser chrome  # or edge | brave | arc
tablibrary open
```

The service runs as a `launchd` agent on macOS and as a per-user Task
Scheduler task on Windows; neither needs administrator rights.

`extension install` opens the browser's extensions page and copies the
extension folder path. Turn on **Developer mode**, click **Load unpacked**, and
paste the path. Then click the toolbar icon (`Alt+Shift+L`) and choose
**Save pages**.

To connect an AI agent, run `tablibrary mcp --print-config` and add the
printed entry to your MCP client's config. The
[User Guide](apps/tablibrary/USER_GUIDE.md) covers each client.

Your library lives in `~/Library/Application Support/TabLibrary/` on macOS and
`%LOCALAPPDATA%\TabLibrary\` on Windows. Uninstalling the service with
`tablibrary service uninstall` keeps it.

### Upgrade

Stop the service, install the new build, and reinstall the service so it and
the staged extension point at the new binary:

```sh
tablibrary service stop
git pull
cargo install --path apps/tablibrary --locked --force
tablibrary service install
tablibrary extension update   # then click Reload on the extension card
```

`extension update` also refreshes the Local Vault connection of each browser
set up with `vault install-host`, so the extension can still reach the vault.

Stopping first matters on Windows, which refuses to replace a running
`tablibrary.exe`; on macOS it makes sure the new binary is the one running.
`service stop` lets TabLibrary finish open requests and close the database
before it exits.

Cargo prints `tablibrary v0.0.0` while it installs because the version is
computed during the build. Run `tablibrary --version` to see the installed
version.

## Documentation

- [User Guide](apps/tablibrary/USER_GUIDE.md): AI organization, MCP setup,
  and snapshots.
- [TabLibrary app](apps/tablibrary/README.md): CLI, search operators,
  workspaces, REST API, and storage.
- [Browser extension](apps/browser-extension/README.md): popup, permissions,
  and privacy.
- [macOS release](ops/runbook/release.md): binary packaging, signing,
  notarization, and publication gates.
- [macOS support](ops/runbook/support.md): service, logs, updates, and removal.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, checks, and rules. Report
security issues privately as described in [SECURITY.md](SECURITY.md).

## Privacy

TabLibrary collects nothing and sends nothing. See [PRIVACY.md](PRIVACY.md).

## License

Open source under the [GNU AGPL v3.0](LICENSE), with commercial licenses
available. See [LICENSING.md](LICENSING.md) for what each license allows and
[TRADEMARKS.md](TRADEMARKS.md) for use of the name.
