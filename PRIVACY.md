# Privacy Policy

**Effective:** 2026-11-27\
**Last updated:** 2026-12-30

This policy covers the TabLibrary app and the TabLibrary browser extension.
They are made by NuewLabs, Inc., a Texas corporation ("NuewLabs"),
`contact@nuewlabs.com`.

## What the app and extension send NuewLabs

Nothing. TabLibrary has no accounts, analytics, telemetry, advertising, or
crash reporting. NuewLabs will update this policy before shipping any feature
that sends data.

## The one request to another service

If you turn on **Breach check** in Vault settings, clicking **Check for
breaches** in Password health asks Have I Been Pwned whether your saved login
passwords appear in known data breaches. For each password, the app sends
only the first 5 characters of its SHA-1 hash to
`api.pwnedpasswords.com`, asks for a padded response so its size reveals
nothing, and compares the rest of the hash on your computer. Your passwords,
their full hashes, and your usernames are never sent. Have I Been Pwned sees
your IP address, as with any web request, and its own privacy policy applies.
The check is off until you turn it on, never runs by itself, and its results
are kept in memory only until you close Password health.

## What stays on your computer

- The pages you save: titles, URLs, tags, categories, workspaces, and any
  running Markdown notes you attach to pages (stored unencrypted in your local
  SQLite library and included in JSON exports).
- Optional local credentials & associations (stored outside `tablibrary.db`
  with `0600` permissions and excluded from library JSON exports, history, and
  MCP): encrypted built-in vault (`tablibrary.vault`), provider settings
  (`credential-settings.json`), password-manager page associations
  (`external-links.json`), and device-local extension pairings
  (`vault-pairings.json`).
- Secrets you hand to a command with `tablibrary run --file`, in owner-only
  files under the data folder's `run/` directory. Each file is deleted when
  the command exits; a file left behind because TabLibrary was stopped first
  is deleted by the next `tablibrary run` once it is a day old.
- The last five passwords of each login, and vault items you deleted in the
  last 30 days, encrypted in the vault so you can recover them. **Recently
  deleted** in Vault settings erases a deleted item sooner; otherwise it is
  erased the next time you unlock the vault after 30 days.
- Encrypted copies of the vault, made daily when it has changed and kept in the
  app's `backups` folder: the newest 14 by default. Erased items and older
  passwords stay in these copies until newer ones replace them.
- A log of the sign-ins AI agents asked for in the last 90 days: the agent,
  page, login name, site, time, and outcome, never a password. It
  is an unencrypted owner-only file (`agent-sign-in-log.json`).
- An emergency kit, if you create one: a single HTML file with every vault
  entry, encrypted with a kit passphrase you choose. It is saved where your
  browser saves downloads, and you decide who gets a copy.
- Snapshots of your library, site icons, and settings.
- The names of your browser profiles and the email address each profile is
  signed in with. The app reads them from your browsers' own files so it can
  open links in the right profile.
- Location on macOS: `~/Library/Application Support/TabLibrary/`, readable only
  by your macOS user, with logs in `~/Library/Logs/TabLibrary/`. On Windows:
  `%LOCALAPPDATA%\TabLibrary\`, including logs, protected by your Windows
  user's folder permissions. Backups you make of your computer, such as Time
  Machine, can include these folders. If you copy backups into
  a folder a cloud service syncs to move between computers, that service
  stores them: vault backups stay encrypted, but library backups hold your
  pages and notes in plaintext.

The app's server listens only on `127.0.0.1`, so other computers cannot reach
it.

## What the extension does

By default, the extension has no host permissions and no content scripts, so it
cannot read web pages in the background. It reads tab titles, URLs, tab groups,
and site icons, and sends them only to the TabLibrary dashboard on your own
computer:
- **When you choose Save open pages or Save this page:** the titles, URLs,
  and tab groups of your open tabs, or of the current tab.
- **While the dashboard is open:** the URLs of open tabs, to mark saved pages
  that are open now, and site icons read from the browser's own icon cache.
- **When you open a saved set:** the dashboard asks the extension to open
  those pages as tabs.
- **When you opt into Local Vault:** clicking the extension icon on an HTTPS
  page can inspect the active tab (`activeTab` + optional `scripting`) to detect
  a login form, offer to save typed credentials, or fill matching credentials
  when you click **Fill**.
- **When you separately opt into Auto-detect login forms:** enabling the toggle
  in Vault settings requests optional `https://*/*` access and registers a
  local-only content script (`content-monitor.js`) that watches HTTPS login
  submissions in memory so the extension can badge the toolbar icon and offer
  to save the login locally. Nothing ever leaves your computer.
- **When you turn on agent sign-in for a library:** an AI app connected over
  MCP can ask to sign in to a saved page in that library. The extension needs
  the `https://*/*` access above to find the page TabLibrary opened. After
  you approve with Touch ID or Windows Hello, it fills and submits that
  page's linked login. The AI app learns only whether the sign-in worked,
  never the username or password.

Incognito tabs are included only if you allow the extension in incognito.
The extension stores its port setting and device-local vault pairing
credential in browser storage. Session storage keeps pending links between
vault entries and unsaved pages.

| Permission | Why |
| :--- | :--- |
| `tabs` | Read the titles and URLs of open tabs, and open saved pages. |
| `tabGroups` | Keep tab groups when saving, and group pages when opening a set. |
| `downloads` | Save a JSON export of your open tabs when you ask for one. |
| `storage` | Remember the port setting, device-local vault pairing credential, and temporary links between vault entries and unsaved pages (never vault keys or passwords). |
| `favicon` | Read site icons from the browser's local icon cache. |
| `activeTab` | Temporary access to the current tab only when you click the extension icon (zero install warning), used by opt-in Local Vault to verify exact HTTPS origins and fill on click. |
| `nativeMessaging` *(optional)* | Opt-in only: communicate with the local `tablibrary vault-host` broker when Local Vault is enabled. |
| `scripting` *(optional)* | Opt-in only: inject one-shot login detection/fill scripts into the active HTTPS tab on explicit click, or register the optional auto-detect monitor. |
| `https://*/*` *(optional host)* | Opt-in only (off by default): enabled only if you turn on **Auto-detect login forms & prompt to save** in Vault settings. Agent sign-in also uses it. |

Use of information received from Chrome APIs adheres to the Chrome Web Store
User Data Policy, including the Limited Use requirements.

## AI apps you connect

When you connect an AI app over MCP, it reads your library through the
local server. By default, TabLibrary removes query strings and fragments from
the URLs it shares and omits page note bodies. A connected AI app can request
full URLs, including query strings, which can contain private tokens. What the
AI app does with that data is governed by its provider's privacy policy.

To hide a library from connected AI apps, edit it and turn on **Keep this
library out of AI**. TabLibrary then leaves it out of every list, search, and
page it gives them, and refuses their requests to add pages or sign in there.
Finding duplicates and similar category names in it still works, because that
happens on your computer without AI.

TabLibrary records the name of the last AI app that connected and when, only on
your computer. Suggestions from an unfinished organize run are also kept there,
for up to 30 days.

## When you contact or contribute

When you email `contact@nuewlabs.com`, open a GitHub issue, or report a
security issue, NuewLabs receives what you send, such as your name, email
address, and message. NuewLabs uses it only to respond and to fix problems,
based on its legitimate interest in supporting TabLibrary. Emails are kept for
as long as needed to handle your request and no longer than 24 months. GitHub
issues are public and governed by GitHub's terms.

When you accept the CLA on a pull request, NuewLabs records your GitHub
account name and ID, the CLA version, the date, and links to the pull request
and your comment. The record is kept on the `cla-signatures` branch of the
public repository for as long as NuewLabs distributes your contribution,
because it is the record of the license you granted. Commits you contribute
carry the name and email address set in your Git configuration and stay in
the public history.

Ask `contact@nuewlabs.com` to see, correct, or delete what NuewLabs holds
about you, or to object to its use. CLA records and commit history are kept
as described above. If you are in the European Economic Area
or the United Kingdom, you may also complain to your data protection
authority.

## Other services

Google handles installs from the Chrome Web Store, Microsoft handles installs
from Edge Add-ons and through winget, and GitHub serves release downloads. Their own privacy
policies apply.

The list of sites that support passkeys ships inside the app, from the
Passkeys Directory. Checking a page against it sends nothing; a site's setup
guide opens only when you click its link.

Have I Been Pwned (operated by Superset Media) answers the breach check
described above.

## Selling and children

NuewLabs does not sell or share personal information. TabLibrary is not
directed to children under 13.

## Deleting your data

Uninstall TabLibrary and delete its data. On macOS, that is
`~/Library/Application Support/TabLibrary/` and `~/Library/Logs/TabLibrary/`;
on Windows, `%LOCALAPPDATA%\TabLibrary\`. Removing the extension deletes its port
setting.

## Changes

NuewLabs announces material changes in the release notes and publishes them
in this file with a new date. The full history is in the repository.
