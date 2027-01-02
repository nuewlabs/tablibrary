# Credential Roadmap: Password-Manager Parity on Local Terms

- **ID:** `and.261229.credential-roadmap`
- **Status:** Accepted
- **Date:** 2026-12-29
- **Scope:** `apps/tablibrary`, `apps/browser-extension`
- **Builds on:**
  [Page Notes & Linked Login Credentials](./and.261206.page-notes-and-credentials.md)

## 1. Summary

TabLibrary's Local Vault already covers the core of a consumer password
manager. This record ranks the remaining features that RoboForm Premium and
1Password Individual & Families advertise, against TabLibrary's local-only
principles, and sets the order to build them.

TabLibrary does not compete as another password manager. Its edge is that
every login belongs to a saved page and workspace, stays on the machine, and
can be used by AI agents only with the person's approval. Work that
strengthens that edge comes first.

## 2. Context & Evidence

### 2.1 What ships today

| Capability | Where |
| :--- | :--- |
| Encrypted vault with login, single sign-on (SSO) login, and sensitive-note entries | `src/vault/types.rs` (`EntryKind`) |
| Password and passphrase generator, including in the popup login form | `src/vault/secrets.rs`, `popup/login-form.js` |
| Built-in one-time codes (TOTP) for vault unlock and per login | `src/vault/secrets.rs`, `src/vault/login_totp.rs` |
| Opt-in fill and save-after-sign-in on HTTPS pages | `extension/autofill.js`, `extension/content-monitor.js` |
| Touch ID / Windows Hello and passphrase unlock, idle lock | `src/presence.rs`, `src/vault/session.rs` |
| Encrypted vault backup and verified restore | `src/vault/backup.rs` |
| Links to KeePassXC, 1Password, or Bitwarden instead of the built-in vault | `src/vault/types.rs` (`ExternalManager`) |
| Vault kept out of MCP and AI prompts | `src/mcp.rs` reads no secrets; agent sign-in fills in the browser (§3.2) |

### 2.2 Gaps against the compared products

| Feature | RoboForm | 1Password | TabLibrary |
| :--- | :---: | :---: | :--- |
| Weak / reused password report | ✓ | ✓ (Watchtower) | Shipped (§3.1) |
| Breach alerts | ✓ | ✓ | Shipped: on-demand check (§3.4) |
| Import from browsers, managers, and CSV | ✓ | ✓ | Shipped: CSV (§3.1) |
| Plaintext export | ✓ | ✓ | Shipped: CSV (§3.1) |
| Agents use logins without seeing them | — | ✓ (1Password for Agents) | Shipped (§3.2) |
| Developer secrets (API tokens, SSH keys) | — | ✓ | Shipped (§3.3) |
| Copied passwords cleared automatically | ✓ | ✓ | Shipped (§3.1) |
| Passkeys | ✓ | ✓ | Shipped: hints (§3.4) |
| Emergency access | ✓ | — | Shipped: emergency kit (§3.4) |
| Address and card form fill | ✓ | ✓ | Missing |
| Sync, sharing, family vaults, mobile apps | ✓ | ✓ | Out of scope |

### 2.3 Decision criteria

1. Data stays on the machine unless the person turns on a feature that
   says what leaves and why.
2. Builds on pages and workspaces rather than duplicating a general password
   manager.
3. Reduces the cost of switching to TabLibrary or leaving it.
4. Effort and risk are proportionate to the value.

## 3. Accepted Roadmap

TabLibrary builds three things in order and then waits for usage before
adding more.

### 3.1 First release: import, health report, clipboard clearing

Import is what lets a person try TabLibrary, and right after import the
vault is full of weak and reused passwords, so the health report ships in
the same release.

1. **CSV import.** Chrome / Edge, Firefox, Apple Passwords, 1Password,
   Bitwarden, RoboForm, LastPass, Dashlane, NordPass, Proton Pass, KeePass,
   KeePassXC, and generic exports separated by commas, semicolons, or tabs (up
   to 8 MiB). Every HTTPS address a login lists becomes an approved address,
   and the preview names the extra ones. Bitwarden and NordPass custom fields,
   and a second username or email, are added to the login's encrypted note.
   Secure notes are not imported, because a secure note belongs to a page and
   an unlinked one could not be found again; the preview counts them, other
   items that are not logins, and columns with no place in the vault. The
   server previews every row without its password, and the dashboard proposes
   a page link for each by origin, preferring the current library. Nothing is
   saved until the person imports the checked rows; the server re-reads the
   file then, so passwords never return to the browser. A row that duplicates
   an existing login or an earlier row (same origin and username) is skipped, not
   overwritten. Without a website the label stands in for the origin, and the
   password must match too, so two accounts with one name are both kept. An
   address without a scheme, common in KeePass, is read as HTTPS. The
   **Without a page** filter in the [Logins view](./and.270101.logins-view.md)
   lists every login no saved page shows, because those from a
   manager that does not ask for a website could not be found otherwise. Each
   can be linked to a page from there
   ([Linking accounts and pages](./and.261206.page-notes-and-credentials.md#43-linking-accounts-and-pages)).
   Non-HTTPS URLs and invalid one-time code keys are
   dropped with a warning, and the person is reminded to delete the CSV.
2. **Per-login one-time codes.** A login can store a TOTP setup key or
   `otpauth://totp` link; the dashboard and popup copy the current code, and
   lists report only whether a login has one.
3. **Password health report.** Flags weak and reused passwords, and logins
   without one-time codes, computed inside the unlocked vault. The dashboard
   shows totals per library and marks the affected logins, each with an Edit
   action. No password or password hash leaves the vault session; reuse is
   detected in memory. A breached, weak, or reused password also has **Change
   password**, which opens the site's `/.well-known/change-password` address in
   the browser profile of a page linked to the login. TabLibrary does not check
   whether the site supports that address, because asking would be a network
   request; the row then offers the sign-in page instead. The report refreshes
   when the person returns, so a password the extension saved clears its row.
4. **Clipboard clearing.** A secret copied from the dashboard or popup is
   cleared after 30 seconds (adjustable from 10 to 120) if the clipboard
   still holds it, and right away when the vault locks. The local server or
   native host writes the clipboard, so a copied login password never reaches
   browser script, and on Windows the copy is kept out of clipboard history
   and cloud sync. Usernames are copied as plain text and never cleared.
5. **CSV export** in Bitwarden and 1Password formats (with one-time code
   keys) and the Chrome / Edge format that Firefox and RoboForm also import.
   Each export needs a fresh approval: the OS presence prompt where
   available, otherwise the master passphrase, checked without unlocking
   again. The dialog warns that the file is unencrypted. Only logins are
   exported; single sign-on logins and secure notes stay in the vault. Every
   exported file imports back into TabLibrary unchanged.

### 3.2 Second: agent sign-in without disclosure

The MCP tool `sign_in_to_page` signs the person in to a saved page with its
linked login. The agent never receives the username or password.

1. The person turns agent sign-in on per library in Vault settings. It is
   off by default and offered only where Touch ID or Windows Hello is
   available, since every sign-in needs a fresh presence approval.
2. The MCP server checks that the page's library is turned on and that the
   page has exactly one linked login, or the one the agent names. It then
   opens the login URL (else the page URL, `https` only) in the browser the
   page opens in, with a `#tablibrary-sign-in=<id>` marker. A request file
   in the data folder holds the request id, agent name, page, and login
   label. It never holds a secret.
3. The extension follows the marked tab and waits for a sign-in form. It
   then asks the native host, which shows the presence prompt naming the
   agent, page, and login. A locked vault is unlocked by that same approval
   when Touch ID / Windows Hello unlock is on; otherwise the request fails.
4. On approval the extension fills the form and submits it. A form that asks
   for the username first is submitted and then filled again on the password
   step. One approval covers at most three fills within two minutes.
5. The extension records the outcome, and the tool returns only `signedIn`,
   a status, and a message. A call waits up to 45 seconds; after that the
   agent keeps waiting with `get_sign_in_status`.
6. Every request is kept for 90 days, up to 500, in `agent-sign-in-log.json`
   and listed under Vault settings: agent, page, login name, site, time, and
   outcome, never a password. The host logs an approval before it
   releases the login, and does not release it if the log cannot be written.
   Requests that never reached a login are dropped first when the log is
   full. The log is readable while the vault is locked, and is a record for
   the person rather than tamper-proof evidence: a program running as them can
   change the file.

The approval happens in the native host, not the MCP server, because an
agent running as the person could write request files itself but cannot
answer the OS presence prompt. For the same reason the host checks the
library setting, the page's library, the link, and the page's origin again
from its own copy of the data before it releases a secret, and takes the page
and login names in the prompt and the log from there. The extension
fills only with the optional `https://*/*` access granted, because it acts
without a click on the page.

### 3.3 Third: developer secrets

API tokens and SSH keys are vault entries of their own kinds, linked to the
pages where they are managed and listed with those pages' logins, filtered
by kind.

1. A token is one line of up to 8 KB, trimmed. An SSH key must be a PEM or
   OpenSSH private key of up to 16 KB; it is stored with LF line endings.
   Neither kind has a password, one-time code, or fill path.
2. The dashboard copies the secret through the clearing clipboard and copies
   a ready `tablibrary run` command for the entry. Developer secrets stay out
   of the extension, autofill, agent sign-in, the health report, CSV import
   and export, and external password-manager links.
3. `tablibrary run --env NAME=<entry> [--file NAME=<entry>] -- <command>`
   names an entry by ID or a unique label. Every run needs a fresh Touch ID /
   Windows Hello approval naming the variables and the program, and that
   approval also unlocks the vault. The CLI runs in its own process and
   cannot use the dashboard's unlocked session, so it needs Touch ID /
   Windows Hello unlock turned on; otherwise it fails.
4. `--env` sets the variable to the secret. `--file` writes the secret to an
   owner-only file under the data folder's `run/` directory and sets the
   variable to its path, which suits `ssh -i`. The files are deleted when the
   command exits; the next run removes any a killed run left behind once
   they are a day old. Ctrl+C
   goes to the command, and `run` exits with the command's exit code.

The plaintext page index of the vault records how many developer secrets a
page has, next to its login count, so the library shows them while locked.

### 3.4 Later: opt-in features with privacy trade-offs

- **Breach check (shipped):** Have I Been Pwned's range API receives only
  the first five characters of each login password's SHA-1 hash, with
  response padding. It is TabLibrary's only outgoing request: off until
  turned on in Vault settings, run only from **Check for breaches** in
  Password health, and described in [PRIVACY.md](../../PRIVACY.md). See
  [Breach Check](./and.261229.breach-check.md). Email-address breach
  monitoring is not planned because it sends identifying data.
- **Emergency kit (shipped):** Vault settings creates a single HTML file
  holding every vault entry, encrypted with AES-256-GCM under a key derived
  from a separate kit passphrase (PBKDF2-SHA256, 600,000 iterations). The
  passphrase must be at least 12 characters and differ from the master
  passphrase, and creating a kit needs the same fresh approval as CSV export.
  The file opens offline in any current browser: its content security policy
  allows only its own script and style, and it shows entries masked with
  Show and Copy buttons. A printable recovery sheet then records the date,
  the kit's file name, the data folder, the backup and restore commands, and
  blank lines for writing where the kit is stored and the passphrases by
  hand; it never prints a secret.
- **Passkey hints (shipped):** each release bundles the Passkeys Directory
  list (CC BY 4.0, credited in `THIRD-PARTY-NOTICES.md`), refreshed by
  `ops/release/update-passkey-sites.js`. The page pane's Logins tab names a
  site that accepts a passkey for sign-in or as a second step, with a link to
  its setup guide, and the health report adds **Passkey available** for
  logins on sites that accept one for sign-in. A page matches when its host or
  a parent domain is listed; the lookup makes no network request.
- **More than one device (documented):** the app README describes a handoff
  through a folder the person syncs themselves: `tablibrary backup` and
  `tablibrary vault backup` on the computer being left, then `migrate-db
  --force` and `vault restore --replace` on the next, one computer at a time.
  The live data folder never goes in a synced folder, because the service
  holds the SQLite database and its write-ahead log open, and browser
  profiles, pairings, and presence unlock are per computer. Sync code waits
  until people ask for more than a handoff.

### 3.5 Declined

- **Storing and using passkeys:** requires intercepting WebAuthn calls inside
  pages, a large attack surface for an MV3 extension.
- **Address and card form fill:** adds sensitive data with little benefit to
  organizing pages.
- **Cloud sync, sharing links, family vaults, mobile apps, and signing in to
  desktop apps:** need a server or fall outside the product's scope.

### 3.6 Positioning

TabLibrary is not marketed as a password manager. It is private browsing
memory where logins live with their pages, and where AI agents can sign in
without seeing the password.

## 4. Invariants for Every Item

- Secrets stay inside `tablibrary.vault` and the unlocked session; they never
  reach `notesMarkdown`, the library document, history snapshots, library
  exports, MCP responses, AI prompts, or logs.
- Any network request is opt-in, named in the setting that enables it, and
  documented in [PRIVACY.md](../../PRIVACY.md) first.
- Revealing, exporting, or handing a secret to another process requires an
  unlocked vault and, for export and agent or process use, a fresh presence
  approval.
- Vault entry updates keep merging only the fields an editor sends.

## 5. Accepted Choices

| Question | Choice |
| :--- | :--- |
| Strength scoring | Estimated guessing effort, shown as Weak / Fair / Strong. |
| Changing a password | Opens the site's standard change-password address in the browser; the app sends nothing itself. |
| Password age | Not flagged on its own; current NIST guidance (SP 800-63B) discourages routine rotation. |
| Clipboard clear timeout | 30 seconds, adjustable from 10 to 120. |
| Agent approval scope | One sign-in per approval, turned on per library. |
| Agent sign-in approval | In the native host once the page is ready; it also unlocks a locked vault when presence unlock is on. |
| Agent sign-in without Touch ID / Windows Hello | Unavailable. |
| Developer secrets section | With the page's logins, filtered by kind. |
| `tablibrary run` approval | Touch ID / Windows Hello on every run; it also unlocks a locked vault, and runs fail without presence unlock. |
| SSH keys for commands | Owner-only temporary files (`--file`), deleted on exit. |
| Emergency kit format | One offline HTML file that decrypts with the browser's WebCrypto. |
| Emergency kit contents | Every vault entry, including secure notes and developer secrets. |
| Passkey list | Passkeys Directory (CC BY 4.0), bundled and refreshed by a script before each release. |
| More than one device | Backup handoff through a folder the person syncs; the live data folder is never synced. |
| Breach check | Have I Been Pwned range API with padding, on demand, off by default; `ureq` with rustls (*ring*). |

## 6. Sources

- [RoboForm Premium](https://www.roboform.com/premium) (retrieved 2026-12-28)
- [1Password for Individuals & Families](https://1password.com/personal-family-security)
  (retrieved 2026-12-28)
- [A Well-Known URL for Changing Passwords](https://w3c.github.io/webappsec-change-password-url/)
- [Have I Been Pwned: Pwned Passwords range API](https://haveibeenpwned.com/API/v3#PwnedPasswords)
