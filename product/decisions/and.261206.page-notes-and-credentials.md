# Page Notes & Linked Login Credentials

- **ID:** `and.261206.page-notes-and-credentials`
- **Status:** Implemented *(Phase 1 Notes, Phase 2 Slice 1 Local Vault + Existing Manager, and Phase 2 Slice 2 Extension Trusted Vault UI + opt-in activeTab fill, and macOS Touch ID quick unlock in the app and extension; the OpenBao adapter remains an optional follow-up)*
- **Date:** 2026-12-06
- **Scope:** `apps/tablibrary`, `apps/browser-extension`
- **Decision boundary:** Running Markdown notes per page, pure-Rust built-in
  local vault as the default local credential provider, and opt-in Existing
  Password Manager mode (KeePassXC / 1Password / Bitwarden). OpenBao is
  rejected as a built-in local vault and deferred as an optional future
  external-server adapter.

## 1. Summary

Give each saved page one running Markdown note and a separate **Logins** panel.
Link pages to reusable login entries rather than embedding passwords in notes.
Keep notes useful while credentials are locked.

Two credential paths remain open:

- **Existing manager:** TabLibrary remembers the association; the manager owns
  passwords, unlock, generation, and filling.
- **Built-in local vault:** TabLibrary owns encrypted storage, a native unlock
  boundary, recovery, and an opt-in browser filling capability.

OpenBao is a third, operator-managed integration candidate, not a default
dependency. The credential path requires a follow-up acceptance decision after
bounded prototypes. Notes do not depend on that decision.

## 2. Context & Evidence

### 2.1 Verified repository baseline

| Finding | Source | Confidence |
| :--- | :--- | :--- |
| The app is a local Rust service with SQLite, a browser dashboard, and an MV3 extension. Local-only operation and zero external runtimes are product principles. | [Product principles and architecture](../product.md) | High |
| Pages have stable `libraryId` values. Additional page properties round-trip through `pages.extra` into the library document. | [Page schema and serialization](../../apps/tablibrary/src/storage.rs) | High |
| Library saves preserve prior JSON documents in history. JSON export, restore, CLI, and MCP share the library contract. | [Storage and snapshots](../../apps/tablibrary/README.md) | High |
| Page opening resolves profile inheritance; missing profiles can fall back to another target. | [Profile opening design](./and.261202.profile-opening-ux.md) | High |
| The extension declares neither host permissions nor content scripts, and cannot currently fill forms. | [Extension manifest](../../apps/browser-extension/extension/manifest.json), [privacy policy](../../PRIVACY.md) | High |
| The HTTP service uses loopback checks, write tokens, and CSP. These are not vault unlock or secret-release authorization. | [HTTP implementation](../../apps/tablibrary/src/server.rs) | High for implementation; Medium for architectural inference |

No page-note or credential implementation was found in the reviewed product
records and Rust source. Existing credential-provider APIs, macOS signing
behavior, and browser/authenticator compatibility have not been prototyped.
External capabilities below are documentation evidence, not integration tests.

### 2.2 Decision criteria

- Keep ordinary browsing memory independent of secret storage.
- Preserve local-only operation by default.
- Make account and browser-profile selection explicit.
- Prevent notes, exports, snapshots, and AI tools from becoming secret channels.
- Prefer maintained security components over custom cryptography.
- Provide recoverable data ownership without implying recoverable lost keys.
- Explain permissions and failure states before granting access.

### 2.3 Threat boundary

Protect against stolen library/vault files, copied backups, accidental exports,
untrusted websites, unsolicited fill requests, and use after locking.

A native vault must keep the dashboard and ordinary MCP/CLI paths outside its
secret boundary. A compromised dashboard must not obtain secrets merely because
the library write token is valid.

Encryption cannot protect plaintext after authorized release to a malicious
login page, a compromised extension, privileged malware, or a compromised OS.
Owner-only files and loopback networking do not isolate mutually untrusted
processes running as the same OS user. Browser profiles and workspaces are
context boundaries, not separate security principals.

## 3. Goals & Non-Goals

### Goals

- Keep accumulated Markdown context attached to a saved page.
- Associate one page with several accounts and one login with several pages.
- Open the right login page in the intended profile.
- Generate and fill strong passwords through the selected credential owner.
- Decrypt only on authorized demand; lock without affecting notes.
- Evaluate authenticator-app MFA without SMS or a TabLibrary cloud account.
- Define export, backup, recovery, deletion, and AI-access behavior.

### Non-Goals

- Implement either feature in this record.
- Synchronize notes with arbitrary files on disk.
- Ship a heavy block-based rich-text editor, embedded images/attachments, or
  on-page browser highlights requiring broad website permissions.
- Auto-submit forms, bypass website MFA, or replay browser session cookies.
- Capture passwords silently or bulk-import them from browsers.
- Ship cloud sync, team sharing, SMS, or a full passkey manager.
- Guarantee compatibility with every login form or authenticator app.
- Encrypt ordinary Markdown by storing raw ciphertext inside `notesMarkdown`.

## 4. Proposed Shared UX

### 4.1 Page details

Add **Notes** and **Logins** to the existing page action menu. Both open the
same page-details surface, focused on the requested panel.

```text
Page title                    [Expand]  Opens in: Client A
https://app.example.com/project/42

[ Notes ] [ Logins ]

Notes
  [ Read | Edit | Split ]        [Copy MD] [Export .md]
  Outline: Heading 1 · Heading 2 · Heading 3
  One running Markdown document (clickable tasks, copyable code)...
  Saved · Updated 2h ago · 1 snapshot (coalesced)
  ---
  [🔒 Sensitive section]  Manager / Locked / Ready  [Unlock / Open]
  Unencrypted Markdown · Keep passwords in Logins

Logins
  Work account              Manager / Locked / Ready
  Personal account          Manager / Locked / Ready
  [Link existing login] [Create login]
  Selected account: Work account
  Login destination: https://login.example.com
  [Open login page] [Manage login]
```

- Keep rows scannable; show a small notes indicator only when a note exists.
- A generic login indicator must not reveal usernames or secret previews.
- The credential owner shows account details, reveal/copy controls, and unlock
  prompts in its trusted surface, not inside the Markdown renderer.
- Keyboard access follows existing menu/dialog patterns. Preserve focus when
  changing panels and return focus to the invoking action on close.
- Notes remain editable when a manager is absent or the vault is locked.

### 4.2 Running Markdown notes

- **Read-first default and views:** Existing notes open in sanitized **Read**
  view; empty notes open directly in **Edit** with cursor focus. Provide a
  `Read | Edit | Split` switcher (`Cmd/Ctrl+E` toggles Read/Edit; double-click
  enters Edit) and an expandable drawer (`560px` ↔ `880px`, auto-widening for
  **Split** view) [S19, S20].
- **Interactive Reading view:** Support clickable `- [ ]` / `- [x]` task
  checkboxes that update the underlying Markdown directly, one-click **Copy**
  buttons on fenced code blocks, an auto-generated mini **Outline** bar when a
  note has three or more headings, and **Copy MD** alongside **Export `.md`**
  [S21, S22].
- **Lightweight editing ergonomics (vanilla JS):** Provide a subtle formatting
  toolbar (`+ Dated entry` inserting `### YYYY-MM-DD`, Bold, Italic, Code,
  Link, Task, Heading), keyboard shortcuts (`Cmd/Ctrl+B`, `I`, `K`, `Shift+D`,
  `S`), smart `Enter` list continuation (`- `, `- [ ] `, `1. `), and smart URL
  paste over highlighted text (`[selection](url)`). Skip block-based rich
  editors (Notion style [S19]) and full Live Preview editor engines (Obsidian
  CodeMirror style [S20]).
- **Debounced autosave with history coalescing:** Autosave after ~1–2 seconds
  of idle and on blur/close via page PATCH with optimistic revision checks, and
  keep `Cmd/Ctrl+S` / `Cmd/Ctrl+Enter` for immediate save. Coalesce consecutive
  note edits within an editing session into a single `history` snapshot so
  autosave does not exhaust the 100-snapshot limit. A revision conflict
  preserves the unsaved draft and offers reload/compare, never last-writer-wins.
- **Capture-time note (`?add=1`):** Add a collapsed optional **Add a note…**
  field in the **Add a page** dialog so context is captured while fresh without
  requiring extra browser permissions [S23].
- **Discovery without polluting default search:** Add an `is:note` quick filter
  and an explicit `note:<term>` search operator while preserving default
  title/domain search ranking.
- **Limits and sanitization:** Enforce a 256 KiB UTF-8 limit per note on both
  server and client alongside the aggregate library request limit. Disable raw
  HTML and remote images; allow only validated HTTP(S) links with safe new-tab
  attributes, with no scripts, embedded frames, or automatic requests.
- **Quiet plaintext cue + smart secret nudge:** Show a calm footer line
  (`Unencrypted Markdown · Keep passwords in Logins`) rather than a permanent
  banner, escalating to a contextual warning with **Move to Logins** and
  **Move to Sensitive section** shortcuts when a local heuristic spots likely
  secrets. Pattern detection assists the user and never guarantees absence of
  secrets.

### 4.3 Linking accounts and pages

Use an explicit association, not a password field attached to a URL.

- A page may link several entries, with an optional preferred entry.
- Several pages may link the same entry without duplicating its password.
- Creating/linking requires choosing the account and approving login origins.
- Keep the saved content URL separate from the login destination.
- Username, password, login origins, tenant hints, and sensitive account labels
  belong to the credential owner. Public page notes hold ordinary context.
- SSO entries can identify a provider without storing an unnecessary password.
  Do not infer that two related domains share credentials.
- Website password changes require an explicit save/update confirmation.
  Generating or filling a value does not prove the website accepted it.
- Linking starts from either side. A page's Logins tab has **Link
  login**, and offers saved logins for the page's site: those without a page,
  and any others while the page has none. **Logins without a page** lists logins
  that match a saved page first. Each row has one link icon that opens
  the picker, so every row works the same and the page is seen before linking.
- An offer needs the exact HTTPS origin, as CSV import does, because related
  domains may not share an account. Search finds everything else. When several
  pages share the login's site, the person chooses one.
- A link only shows the login on the page. It does not approve an origin or
  change where the login fills, so it needs no confirmation and **Undo**
  reverses it.
- Unlinking keeps the login in the vault, but asks to confirm as Delete does,
  then offers **Undo**.
- The login editor has no link action, because the page and the list already do.
  It shows the pages of a linked login, the one place that names them all, and
  can unlink them. That applies at once, and **Cancel** does not reverse it.
  Saving a login leaves its links and preferred pages as they are.

### 4.4 Opening is not filling

**Open login page** uses the page's intended browser profile. It neither
decrypts credentials nor grants permission to fill the new tab.

Ordinary page opening retains its existing fallback. A login action must warn
and request a profile choice if the intended profile is unavailable; it must
not silently select another profile/account.

The person invokes the credential owner's extension on the destination page,
chooses an account, unlocks if needed, and selects **Fill**. This second action
is necessary because opening a tab from the dashboard does not grant
`activeTab` access to that destination [S1].

### 4.5 Structured Logins + Separate Sensitive Section beside Markdown

Do not store raw ciphertext inside `notesMarkdown`.

Partial Markdown encryption tools exist—for example Obsidian's Meld Encrypt
plugin for inline blocks [S24, S25] and ASCII-armored `age` envelopes [S26],
alongside structured-file tools like SOPS [S27] and browser `SubtleCrypto`
primitives [S28]—but there is no universal Markdown encryption standard.
Embedding ciphertext inside editable note text creates avoidable failures:

- Editing raw Markdown can accidentally truncate or corrupt ciphertext.
- In-place decryption collides with debounced autosave and the 100-entry
  `history` table, risking plaintext writes to `tablibrary.db` and backups.
- Ciphertext travels inside ordinary JSON exports, and key rotation/passphrase
  changes require parsing and rewriting every note.
- Freeform encrypted text cannot safely drive structured browser autofill.

**Selected model (three clean surfaces):**

1. **Running Notes (`notesMarkdown`):** Plain, fast, searchable via `is:note` /
   `note:`, exportable, always usable even while locked.
2. **Logins panel:** Structured website credentials (account, password,
   approved HTTPS origins, profile target) for generation and safe autofill.
3. **Sensitive section (visually inside Notes, stored separately):** An
   optional locked card beside Running Notes for freeform secrets that are not
   website logins (recovery codes, API keys, license keys, private client
   details). Its encrypted payload stays outside `notesMarkdown`, ordinary
   exports, `history` plaintext, and MCP:
   - **Under Path A (Existing Password Manager):** Link to a manager-owned
     Secure Note so TabLibrary stays out of key custody and recovery.
   - **Under Path B (Built-in Local Vault):** Share the native vault's key
     hierarchy, unlock/auto-lock session, and encrypted backup; reveal and edit
     only inside the trusted credential UI.

## 5. Notes Architecture & Lifecycle

### 5.1 Storage and compatibility

Propose optional page properties stored through `pages.extra`:

```json
{
  "libraryId": "synthetic-page-id",
  "notesMarkdown": "## Investigation\n\n- [ ] Follow up on failover timing",
  "noteUpdatedAt": "2026-12-06T20:30:00Z"
}
```

Empty notes omit both properties. Do not maintain a second canonical `.md`
file; offer explicit **Copy MD** and **Export `.md`** instead.

The existing extra-field serializer is reusable, but is not sufficient by
itself. Implementation must validate the fields, extend page PATCH handling
with session-coalesced history snapshots for autosave, preserve notes during
imports/organization, and test both Rust and the maintained Deno compatibility
path.

### 5.2 Ownership rules

| Operation | Notes behavior |
| :--- | :--- |
| Rename, recategorize, or move the same page | Preserve its note. |
| Re-capture an existing URL | Preserve the saved note; captured browser data must not erase it. |
| JSON import with no note field | Preserve the destination note on an existing page; allow explicit clearing through editing. |
| Import with conflicting note text | Show a conflict; do not silently replace either document. |
| Merge duplicates with different notes | Require choosing or explicitly combining both notes. |
| Delete a page | Delete its current note; ordinary snapshots/backups can retain prior text. |
| Restore a library snapshot | Restore the note with that page. |
| Library JSON export | Include notes and disclose that they are plaintext. |

Default search ranking remains unchanged (titles, domains, tags, categories,
and URLs). Support explicit `is:note` and `note:<term>` operators instead of
silently matching note bodies on ordinary queries.

### 5.3 AI and MCP

Ordinary page search/list responses and organization prompts omit note bodies.
If note access is added, expose it through an explicit user-enabled MCP
capability and a dedicated read operation, not an agent-selected flag that
bypasses the default. Treat note contents as untrusted data, not instructions.

The default JSON portability contract includes plaintext notes; it is not an
AI-safe export. Explain that distinction in export and AI-sharing UX.
Credentials, secure notes, OTP seeds, and vault keys never enter MCP, including
when `--allow-writes` is enabled.

## 6. Credential Path A: Existing Password Manager

### 6.1 Ownership and flow

The manager remains the source of truth. TabLibrary stores a local association
to an existing entry, not a copy of its password.

```text
Dashboard -- page ID / open request --> local association component
                                             |
                                   manager reference / launch
                                             |
                           Manager UI + manager browser extension
                               unlock / generate / choose / fill
```

1. Choose a manager already installed and configured.
2. Link the saved page to an entry using a supported item link or integration.
3. Open the explicit login destination in the intended profile.
4. Use the manager's extension for selection, generation, and filling.
5. Use **Manage login** to edit the original entry.

Store opaque item references and bindings outside the ordinary library
document, in an owner-only local association store. Treat references as
sensitive metadata; encrypt them through an OS-protected key where supported.
Never persist a manager unlock password or long-lived access token in page
extras or browser storage.

Scope bindings to a local library-instance identity and stable page ID.
Imported IDs and URL similarity cannot create or authorize bindings; use
explicit reconciliation when restoring or importing library data.

### 6.2 Integration levels

- **Launch/reference:** A documented item deep link opens the manager. This
  does not imply that TabLibrary can fetch or fill that item.
- **Manager-controlled matching:** Open the approved site and let the manager's
  extension match its saved URIs. Explain when a linked entry cannot be
  preselected through an API.
- **Direct adapter:** Only if the provider exposes an appropriate supported
  integration, with pairing, scoped access, and license review. No DOM
  automation of another extension, credential scraping, or undocumented API.

No arbitrary password-manager API or deep-link compatibility is assumed.
Launch URLs must be validated against the selected provider's documented
scheme and must never contain credentials.

### 6.3 Benefits and constraints

- Reuses the manager's unlock, generator, filling, recovery, and updates.
- Avoids making TabLibrary the custodian of site passwords.
- Adds an installed dependency and can fragment the UX across two products.
- Account preselection and deep links vary by provider.
- A user's existing manager may sync to a provider. TabLibrary must not promise
  that the manager's storage is local-only.
- Manager MFA remains the manager's responsibility; TabLibrary cannot strengthen
  its encryption by adding a separate local TOTP dialog.

## 7. Credential Path B: Opt-In Built-In Local Vault

This is a conditional target design, not approval to ship a password manager.

### 7.1 Native secret boundary

```text
Existing browser dashboard / Rust HTTP service / library SQLite
  notes, page IDs, generic login state; no secret-release endpoint
                         |
                open trusted login UI
                         v
Extension-owned UI -- native messaging --> native credential broker
  choose / confirm                         unlock + policy + crypto
        |                                          |
        |                                  encrypted credential store
        |                                  + OS-protected optional key
        v
One-shot script in authorized active HTTPS document
  fill selected fields; never submit
```

- Keep the broker separate from the always-on HTTP service's secret access.
  Native messaging can start a broker/proxy; lifecycle and IPC ownership must
  support a single vault writer and shared lock state [S2, S3].
- Register a native host with exact allowed extension IDs. The ID allowlist is
  not sufficient authentication or browser-profile authorization.
- Pair each extension installation/profile through a trusted approval flow.
  The existing deterministic extension ID is shared across profiles.
- Store a revocable pairing credential in extension-local storage, never vault
  keys or decrypted entries. Keep unlock-session capabilities in memory.
- Authenticate private broker IPC and constrain request sizes and operations.
  A local socket or native-messaging launch alone is not proof of user intent.
- A dashboard request may open a trusted credential UI, but cannot itself
  approve unlock, reveal, copy, generate, or fill.
- No secret operations through `externally_connectable`, HTTP, generic
  extension messages, MCP, or ordinary library CLI commands.
- Validate the signed native helper identity and Keychain access policy before
  release. Do not depend on an unsigned development binary for production keys.

Native messaging is a transport, not an audited vault design [S2]. A compromised
authorized extension remains inside the secret-release trust boundary.

### 7.2 Logical data model

| Entity | Contents and location |
| :--- | :--- |
| Page | Existing library ID, ordinary note, title, URL; library database. |
| Credential entry | Account label, username, password, approved origins, login URL, optional secure note; encrypted vault payload. |
| Page binding | Library instance ID, page ID, credential ID, optional preferred profile/account; encrypted association payload outside the library document. |
| Vault header | Format/version, vault ID, salts, bounded KDF parameters, encrypted key envelopes; no plaintext master key. |
| Pairing | Revocable client identity and permissions; separate from portable vault data. |

Credentials are reusable entities. Use a new library-instance identity so an
imported page UUID alone cannot acquire an existing credential binding.
Page IDs, URL similarity, and imported data never authorize secret release.

The storage spike must compare a maintained encrypted format such as KDBX
against an encrypted-record store. Do not create a new file format merely to
keep SQLite queryability; secret payloads are deliberately not queryable by
ordinary `sqlite3`.

### 7.3 Encryption and keys

Candidate requirements for an encrypted-record implementation:

- Use authenticated encryption, with AES-256-GCM as a candidate through a
  maintained library. No home-grown encryption [S4].
- Generate a random vault root key; derive domain-separated entry and binding
  keys. Encrypt sensitive metadata as well as passwords.
- Bind vault ID, record ID, format version, and record type as authenticated
  associated data. Enforce nonce uniqueness per key and fail closed on tag
  failure, corruption, or unsupported versions.
- Derive a key-encryption key from the master passphrase using Argon2id and a
  random per-vault salt; wrap the root key rather than encrypting directly with
  the passphrase. Passwords needed for website filling must be recoverably
  encrypted, not hashed [S5].
- Benchmark KDF settings on supported hardware. A provisional floor is
  64 MiB, three iterations, one lane; target 250-1000 ms unlock latency and
  document measured settings before acceptance. Never silently lower them.
- Validate resource bounds before applying untrusted header/KDF parameters.
- Do not store the passphrase. Changing it rewraps the root key atomically.
  Revoking a compromised key requires rotation, not just a new passphrase.
- Never write plaintext to SQLite, WAL, temporary files, logs, or backups.
  Use atomic authenticated persistence with a single-writer protocol.
- Zeroize key buffers where supported, minimize secret lifetime, and disable
  secret-bearing diagnostics. Do not promise complete erasure from JS strings,
  swap, crash dumps, or already-copied backups.

Reusing a maintained format requires following its complete key and integrity
model instead of layering incompatible custom envelopes onto it.

#### Vault commits

- The dashboard, native host, and CLI use an exclusive OS file lock on a
  persistent sibling lock file. They read the latest vault under that lock
  before making changes. The lock file is never replaced or removed while
  the library is in use.
- A commit writes an owner-only temporary file in the vault directory, syncs
  its contents, and atomically replaces the vault. Validation and size checks
  precede replacement. A failure before replacement leaves the last vault
  intact; a directory sync failure after replacement is reported in local logs.
- Page-linked saves commit the entry and binding together. A client keeps
  the same entry ID across retries of one save.
- Locked page summaries are derived device-local data. A vault revision ties
  the sidecar to the committed entries and bindings. A failed sidecar refresh
  does not undo a committed vault change; readers ignore stale summaries and
  the next verified unlock rebuilds them.

### 7.4 Unlock, locking, and recovery

- Start locked after broker restart. Propose five minutes of inactivity as the
  initial idle timeout; lock on OS session lock, sleep, explicit **Lock**, and
  client disconnect. Do not let background status polling reset the timeout.
- Revoke all session capabilities and drop decrypted caches when locked.
  Recheck authorization at secret release, including operations already queued.
- App and extension unlocks are independent sessions. Each observes idle
  expiry and macOS sleep or inactive console state while its process lives.
  Explicit **Lock** ends the current session. Restarting or disconnecting the
  native host drops its session. Verify screen lock, sleep and Touch ID on
  supported release hardware.
- The baseline candidate is master-passphrase unlock in trusted UI.
- Optional macOS quick unlock stores a protected key envelope through Keychain
  access control requiring OS-mediated user presence [S6]. Biometrics are not
  themselves encryption keys. The accepted design and its 30-day passphrase
  requirement are in section 8.2.
- Quick unlock is an alternative root-key access route. Its fallback policy
  must be visible; it must not silently bypass an enabled MFA requirement.
- Confirm platform behavior, signing, and Keychain restoration limits in a
  macOS prototype. The generic Apple API documentation does not prove every
  accessibility option works identically for this daemon/helper.
- Offer a separately generated high-entropy recovery key and a portable,
  encrypted backup. Require backup verification before enabling quick unlock
  or an additional factor.
- A recovery key that unwraps the root key bypasses ordinary unlock factors;
  disclose that and keep it offline, outside the library and its backups.
- No email reset, vendor escrow, or SMS. Loss of all usable keys means loss of
  access; loss of the only vault/backup means loss of data.

#### Restore

- Restore requires the backup passphrase and verifies every encrypted entry, binding,
  and authenticator seed before replacing the vault. Replacement requires
  separate explicit consent. Device-local quick unlock does not travel with
  the backup; restore invalidates outstanding vault sessions. Pairings remain
  local to their device and do not unlock a restored vault.
- Passphrase verification cannot authenticate the separate recovery envelope
  without its offline recovery key.
- A matching SQLite backup carries the source library identity. Restore links
  only pages present in that matching library, using stable page IDs, never
  URL or title similarity. An entries-only restore requires explicit consent
  and carries no page links. An unmatched restore with links is rejected.

### 7.5 Password generation

For Path A, use the manager's generator. For Path B:

- Generate in the broker with an OS CSPRNG; fail explicitly if entropy fails.
- Default to 24 random characters from a reviewed 64-character alphabet
  (`A-Z`, `a-z`, `0-9`, `-`, `_`): 144 bits before optional constraints.
  Offer length/character constraints and a passphrase mode.
- Sample uniformly with rejection sampling, not `Math.random`, timestamps,
  UUIDs, modulo-biased selection, or LLM output.
- When character classes are required, reject nonconforming candidates rather
  than fixing characters in predictable positions.
- Calculate entropy from the actual generation policy. A candidate passphrase
  default is six independent selections from a bundled 7,776-word list
  (approximately 77.5 bits); review the list's license before use.
- Require at least 128 bits for the default random-password policy. Warn when
  site constraints lower that target; do not silently label a weaker policy
  equivalent to the default.
- Prefer direct fill. **Copy** is explicit and warns about clipboard history.
  Attempt clearing after 30 seconds only if the clipboard still contains the
  copied value; never erase newer clipboard contents.
- Keep a generated-but-unconfirmed password as an encrypted pending value
  until the person confirms the site's successful change. Do not discard the
  previous credential merely because a form was filled.

Defaults and entropy figures are design proposals, not measured implementation
results or guarantees that a website permits the chosen password policy.

### 7.6 Filling and origin policy

- Add an opt-in credential capability using `activeTab`, `scripting`, and
  `nativeMessaging`; do not request persistent `<all_urls>` access [S1, S2].
  Keep credential pairing disabled until onboarding is complete.
- Require a trusted extension action on the current destination document and
  an explicit **Fill** confirmation. No automatic fill on page load or hover.
- Separate discovery from autofill trust into three tiers:
  1. **Approved exact match (eligible for Fill):** exact HTTPS origin (scheme,
     normalized hostname, effective port) matches `approvedOrigins`, plus an
     optional segment-bounded virtual `matchPathPrefix` (for example `/hr`)
     when multiple apps share one host.
  2. **Linked sensitive notes:** sensitive notes linked to the current saved
     TabLibrary page appear on **This page** with an explicit **Reveal** action.
  3. **Site and linked-page discovery (no silent Fill):** entries linked to
     the current saved page or sharing the same registrable domain (eTLD+1,
     excluding multi-tenant shared hosting suffixes such as `.github.io`,
     `.vercel.app`, and `.sharepoint.com`) appear under **Related on `<site>`**
     so logins remain visible across `/login` → `/dashboard` and sibling
     subdomain navigations. Filling on an unapproved sibling subdomain requires
     an explicit **Trust & Fill** confirmation that appends that exact HTTPS
     origin to `approvedOrigins`.
- Persist unexpired `SAVE` / `UPD` and match-count toolbar badges across
  same-site navigations via `tabs.onUpdated`, clearing pending captures when
  navigating to a different site.
- Device-local non-secret page-link cards (`vault-page-links.json`, `0600`,
  containing only `entryId`, `label`, `kind`, `loginUrl`, `approvedOrigins`,
  `matchPathPrefix`, and `preferred` — zero passwords, usernames, TOTP secrets,
  or sensitive note text) let the page drawer's `Logins` tab and `Sensitive
  section` display linked items while locked, keeping `tablibrary.vault`,
  `tablibrary.db`, exports, history, and MCP secret-free.
- **In-app Vault management boundary (hardened loopback `/api/vault/*`):**
  The TabLibrary app is the primary management home for Logins and Sensitive
  Notes (per-page and global Vault manager), while the browser extension stays
  focused on the current page. Its popup shows the page's notes (copy,
  add/edit Markdown with Save and Cancel), logins (`Fill`, `Trust & Fill`,
  Copy, add/edit), the secure note (show, copy, edit), and capture/update offers.
  Regular notes on saved pages are edited in the popup without unlocking the
  vault. The paired native broker writes them through the library's
  revision-checked, snapshot-preserving save path. A save compares the original
  note text before writing; conflicts and save failures leave the draft in the
  editor. Regular notes remain unencrypted. **Open in TabLibrary** is available
  for longer editing sessions.
  **Save page** and **Save pages (N)** open TabLibrary to confirm details. A
  login or secure note added on an unsaved page is linked once the page is
  saved. In-app vault
  endpoints require `POST`, `Content-Type: application/json`, exact loopback
  `Origin`, `Sec-Fetch-Site: same-origin`, `Cache-Control: no-store`, strict
  CSP (`default-src 'self'; script-src 'self'; style-src 'self'`), and a
  dedicated ephemeral 256-bit `X-Vault-Token` minted only by explicit Master
  Passphrase (+ optional TOTP) unlock and held strictly in JS closure memory
  (never `localStorage`, cookies, or `X-Library-Token`). List endpoints never
  return passwords or sensitive-note bodies; secrets are returned only on
  explicit per-entry Reveal/Copy and cleared on Lock, drawer close, or idle
  timeout. Residual risk: in a standard browser tab, third-party extensions
  with broad host permissions share the browser's DOM trust boundary while the
  app vault is unlocked (the same trade-off as web vaults); explicit reveal and
  short idle auto-lock bound that exposure.
- Display account, tenant hint, hostname, and profile in the trusted picker.
  A matching origin is necessary but cannot distinguish every tenant/account
  hosted on that origin.
- Require explicit approval of an identity-provider origin for SSO.
  Re-evaluate after redirects; do not follow redirects carrying secrets.
- Check tab, frame, document identity, and current origin immediately before
  releasing and inserting values. A navigation race cancels the operation;
  never retry against the replacement document automatically.
- Initially support visible username/password fields in the top-level
  document, including explicit second-step fill on the same approved origin.
  Skip hidden, disabled, cross-origin-frame, and ambiguous fields.
- Never fill HTTP, local/restricted pages, browser settings, or mismatched
  origins. Unsupported/ambiguous forms show an explanation and an explicit
  manager/copy alternative, not a silent success.
- Use an isolated one-shot script, not a page-world bridge. Return only a
  minimal completion status and discard extension-side secret references.
- Do not submit. Once inserted, the site's own scripts can read the values;
  explain that limitation rather than promising secrecy from the destination.

Exact-origin matching is intentionally stricter than some managers' default
base-domain matching [S7]. The existing-manager path retains the manager's
policy; TabLibrary must not claim to override it.

## 8. MFA: Two Different Problems

### 8.1 MFA for unlocking TabLibrary's vault

RFC 6238 TOTP works offline and does not require SMS or a vendor account [S8].
Use a locally rendered enrollment QR/manual secret, confirm a first code, and
provide recovery before enabling it. A candidate interoperable profile is
six digits, 30 seconds, HMAC-SHA-1.

Target standards-compatible authenticator apps, not “any app.” Confirm setup
and time-drift behavior with selected apps before listing them as supported.
An authenticator's optional cloud backup has its own privacy implications.

Crucial limitation: TOTP is an authentication check, not a stable decryption
key. A short changing code must never derive the vault key. If the verifier
and encrypted TOTP seed reside with a passphrase-unlocked local vault, an
attacker who can decrypt the vault or modify the local verifier can bypass
that check. Do not advertise this as cryptographic two-factor protection
against offline theft.

If local TOTP gating is retained:

- Decrypt the verifier seed internally after passphrase verification, but
  release no entries until the code succeeds.
- Rate-limit failures, persist the last accepted time step to reject reuse,
  and bound clock skew. Restarting the broker must not clear the attempt policy.
- Store the verifier seed encrypted; never put it in Notes, logs, or MCP.
- Reauthenticate for enrollment/removal; document recovery and quick-unlock
  bypass behavior.
- Label the feature **Additional unlock verification**, with its threat limits.

Stronger independent key protection requires a hardware/OS-held secret or
another separately protected key factor. WebAuthn assertions authenticate a
user; they do not automatically decrypt a vault. The PRF extension can support
key derivation, but browser/authenticator support, origin identity, and recovery
require a dedicated spike [S9]. Do not make passkey/PRF unlock an initial dependency
or claim that it works with ordinary authenticator apps.

### 8.2 Push-notification unlock (Microsoft/Google Authenticator and alternatives)

Sending a push approval directly from a local TabLibrary binary to Microsoft
Authenticator or Google Authenticator is not available as an open local API:

- **Microsoft Authenticator** push notifications (with mandatory number matching)
  work through Microsoft Entra ID or Microsoft accounts [S15, S16]. Its generic
  standards-based support for independent apps is offline OATH TOTP codes (and
  WebAuthn passkeys in supported flows), not a local push endpoint.
- **Google Authenticator** generates offline verification codes [S17]. Push
  approvals (**Google prompts**) belong to Google Account sign-in over an
  internet connection rather than a third-party push API in Google Authenticator
  [S18].

Supporting push-to-approve unlock therefore requires one of two remote
architectures:

1. **Federated cloud IdP / push MFA provider** (for example Microsoft Entra ID,
   Duo, or Okta) — requires an external tenant/account, outbound internet
   requests, and provider integration.
2. **A dedicated TabLibrary mobile companion app plus a push relay** (APNs/FCM)
   — requires operating cloud infrastructure and mobile apps.

Architectural and security trade-offs for TabLibrary:

- **Breaks local-only defaults:** Outbound network calls to a cloud IdP or push
  relay contradict the current local-only posture and require a `PRIVACY.md`
  revision before shipping.
- **Offline availability:** Push unlock fails when the desktop or phone is
  offline or the relay is unreachable, requiring a local fallback or recovery
  path.
- **Same cryptographic limit as local TOTP:** Approving a push notification is
  an authorization event, not a local decryption key. Unless the remote service
  holds a key share or HSM-wrapped key (introducing cloud key custody), an
  attacker with the local vault file and passphrase can bypass a local push
  check.
- **Prompt-fatigue risk:** Plain Approve/Deny prompts are vulnerable to push
  bombing; any future push flow must require number matching and context
  display (device/action) [S16].

**Local-only alternatives for low-friction approval:**

- **OS user presence** (macOS Touch ID / Apple Watch / device passcode via
  Keychain access control [S6]) gives tap-to-approve unlock with zero network
  dependency.
- **Roaming FIDO2 / hybrid passkeys** (phone over local Bluetooth/QR or USB
  security key) can provide phone-based approval without a cloud push server,
  and with a verified `prf` / `hmac-secret` spike could also contribute key
  material [S9].

Defer push-notification unlock out of the default local-only vault. Revisit it
only if TabLibrary introduces an explicit, opt-in connected-IdP or enterprise
edition with updated privacy terms and key-custody disclosures.

**Accepted faster unlock (2026-12-07):** the in-app vault offers opt-in
Touch ID / Apple Watch unlock (LocalAuthentication policy
`DeviceOwnerAuthenticationWithBiometricsOrCompanion`). The passphrase and the
authenticator code are not alternatives to each other: only the passphrase
(or recovery key) unwraps the root key, and the TOTP seed is itself encrypted
under the root key.

- **Quick unlock (section 7.4):** turning it on needs an unlocked session and
  a successful approval. It stores a random 32-byte key in the login Keychain
  (service `com.nuewlabs.tablibrary.vault-quick-unlock`, account = vault ID)
  and a root-key envelope sealed with that key in the vault file.
  - Approval alone unlocks until 30 days after the last passphrase unlock.
    Each passphrase unlock rotates the Keychain key and restarts the window;
    quick unlocks do not extend it.
  - The expiry is bound into the envelope's AEAD associated data, so editing
    it breaks decryption. An expired, edited, or orphaned envelope is deleted.
  - The Keychain key is read only after approval. The approval is enforced by
    TabLibrary, not by a Keychain access-control flag, because the unsigned
    CLI cannot use the data-protection Keychain.
  - This route skips an enabled TOTP step between passphrase unlocks; the
    settings row and unlock dialog state the 30-day passphrase requirement.
- **Code stand-in:** during a passphrase unlock with TOTP enabled, approval can
  replace the 6-digit code. It runs only after the passphrase verifies, so a
  wrong passphrase never shows a prompt, and the TOTP lockout still applies.
- Turning it off deletes the Keychain key and the envelope. The passphrase,
  code, and offline recovery key remain available.
- The extension popup follows the same rules through the native broker. It
  offers **Unlock with Touch ID** while the 30-day window is valid, and a
  passphrase unlock with an empty code asks for the approval instead. The
  macOS prompt can close the popup; the unlock completes in the background.

### 8.3 MFA for the destination website

The website owns its MFA enrollment and validation. TabLibrary neither enrolls
the website nor bypasses its challenge.

Prefer a separate authenticator for website TOTP. If storing website OTP seeds
in the manager/vault is offered later, make it explicit: co-locating password
and OTP seed means a vault compromise can expose both factors. It is not the
same as an independent second device. Website recovery codes are secrets too.

## 9. Options & Primary-Source Examples

| Option | Verified capability | Fit and trade-off | Confidence |
| :--- | :--- | :--- | :--- |
| KeePassXC + KeePassXC-Browser | Offline encrypted KDBX storage, generator, and a browser/native proxy integration [S3, S10]. | Strong local-only reference for Path A and for native transport design. Direct entry linking and adapter compatibility need a prototype; do not reuse code without license review. | High capability; Medium integration fit |
| Bitwarden | Login entries can hold several URIs and configurable match policies [S7]. | Useful account/URI UX example. Provider deployment, deep links, and API suitability are separate questions; do not assume local-only use. | High documented UX; Medium fit |
| 1Password | Documents authenticated encryption, generator randomness, lock behavior, code-signature checks, and user-directed autofill [S11]. | Useful trust-boundary and recovery example. Its architecture is not evidence that a TabLibrary adapter is supported or local-only. | High documented model; Medium fit |
| Built-in local vault | Conditional architecture in Section 7; no implementation evidence. | Unified UX and local ownership, but substantial crypto, lifecycle, platform, recovery, and security-maintenance responsibility. | Medium feasibility; unvalidated |
| OpenBao | Authenticated/policy-controlled secret storage, versioned KV, and seal/unseal lifecycle [S12-S14]. | Relevant for an existing managed secrets service, not a turnkey browser password manager. Adds deployment, authentication, policy, backup, and unseal operations. | High capability; Medium product fit |

### 9.1 OpenBao integration boundary

OpenBao can hold static login records in KV v2; TabLibrary would still need
page associations, account selection, a trusted client, generation UX, and
safe browser filling. Dynamic service credentials do not automatically replace
ordinary website passwords.

Unsealing the OpenBao server and authenticating a client are separate steps
[S12, S14]. Unseal material, root tokens, and administrator credentials must
never be stored in a page note or bundled into TabLibrary.

If an adapter is approved:

- Assume an already-operated service, not a daemon bundled by default.
- Use least-privilege paths and short-lived client authorization; keep client
  tokens in the trusted broker, not dashboard storage.
- Default to no persistent cache of returned credentials.
- Explain unavailable, sealed, expired-token, and denied-policy states.
- Require TLS with certificate validation for non-loopback endpoints.
- Keep provider versions/deletions separate from library snapshot restore.
- Review remote data flow and revise the local-only product/privacy contract
  before enabling any remote endpoint.

No OpenBao MFA integration has been verified for this design. Do not assume its
authentication methods or unseal mechanism provide the proposed desktop
unlock experience.

## 10. Credential Lifecycle & Disclosure

These rules apply to either path; the owner performs secret mutations.

| Operation | Required behavior |
| :--- | :--- |
| Page/category rename or move | Preserve association to stable page identity. Moving into another workspace requires confirming account/profile context. |
| Change content URL or login origin | Keep the entry but invalidate automatic association use until reviewed; never expand fill permissions. |
| Merge duplicates | Review conflicting associations; do not choose an account through URL deduplication. |
| Remove a page | Unlink only. Do not delete a shared manager/vault entry. |
| Delete a credential | Trusted explicit action lists affected page associations; clarify owner backup/version retention. |
| Restore/import ordinary library JSON | Never restore passwords, revive revoked sessions, or authorize imported associations. Local bindings require reconciliation against library identity and approved origins. |
| Export library/history/MCP data | No credential payload, OTP seed, secure note, provider token, vault key, or sensitive binding metadata. |
| Back up native credentials | Separate encrypted, versioned backup with integrity verification and tested recovery. Pairings are device-local and not portable. |
| Restore native credentials | Explicit trusted flow; re-pair clients and validate associations. Warn that older encrypted backups can retain older passwords and keys. |
| Manager missing or native host disconnected | Notes still work; show unavailable state and reconnection action. Never fall back to plaintext storage. |

Existing-manager backups and recovery remain under that manager's policy.
Association backups must not masquerade as credential backups.

## 11. Delivery Plan & Acceptance Gates

### Phase 1: Notes

Implement `notesMarkdown` / `noteUpdatedAt`, Read/Edit/Split UX, interactive
preview (checkboxes, code copy, outline), debounced autosave with history
coalescing, `is:note` / `note:` operators, optional capture-time note in
`?add=1`, Copy MD / Export `.md`, validation, conflict handling, and ownership
rules. Document plaintext export and default AI exclusion before release.

Focused acceptance checks:

- Notes survive page moves, re-capture, JSON round trips, and snapshot restore.
- Consecutive autosaves within one editing session coalesce into a single
  `history` snapshot; conflicting saves retain both saved text and unsaved
  draft.
- Toggling a `- [ ]` checkbox in Read/Split updates the underlying Markdown
  reliably without mutating surrounding content.
- `is:note` and `note:<term>` filter accurately while plain queries preserve
  existing title/domain search ranking.
- Exactly-at-limit UTF-8 text succeeds; one byte over fails with a clear error.
- Raw HTML, scripts, unsafe links, and remote images cannot execute or fetch.
- Default MCP and organization prompts contain no note bodies.
- Existing pages without notes retain their current behavior and search ranking.

### Phase 2: Bounded credential prototypes and path decision

Use synthetic accounts and isolated development data, never live credentials.

1. **Existing manager prototype:** Verify one documented entry-linking flow
   and browser-account selection, starting with KeePassXC as the local-only
   example. Record supported API/link behavior and degraded UX.
2. **Native prototype:** Validate signed helper/Keychain behavior, native
   pairing across two profiles, lock/revocation, one-shot active-tab filling,
   and one authenticated encrypted backup/restore.
3. **OpenBao assessment:** Document an existing service's operator requirements
   and a least-privilege static-login flow; no bundled server or remote
   integration without separate approval.
4. **Decision checkpoint:** Compare UX, dependency licenses, operating burden,
   security evidence, and recovery. Select Path A, Path B, or defer credentials
   in a follow-up acceptance record.

### Phase 3: Ship only the accepted credential path

Release gates, scaled to the owner's responsibilities:

- Secret canaries are absent from library JSON, history, backups of the
  ordinary library, logs, browser storage, HTTP responses, MCP, and AI prompts.
- An unpaired profile, dashboard-origin message, expired capability, and revoked
  pairing cannot reveal, copy, generate, or fill.
- Locking revokes outstanding requests; an in-flight fill cannot release a
  secret after lock. Missing-profile login actions never silently fall back.
- Wrong origins, HTTP downgrade, cross-origin frames, hidden fields, and
  navigation races fail closed; successful fill never submits.
- Native format corruption, wrong keys, unsupported versions, and oversized
  KDF parameters fail without plaintext writes or destructive recovery.
- Generator review covers CSPRNG use, rejection sampling, constraints, and
  entropy calculations; statistical smoke tests alone are not proof.
- Native backup restore works on a clean supported installation. Wrong-key
  restore fails clearly; lost device quick-unlock keys have a tested portable
  recovery route.
- If offered, TOTP passes RFC vectors, replay, skew, rate-limit, enrollment,
  recovery, and quick-unlock-policy tests.
- Native crypto, trust boundaries, and browser release behavior receive an
  independent security review before credentials are trusted to the feature.
- Privacy policy, permission descriptions, user guide, threat limits, and
  recovery guidance match the shipped capability.

The existing documented Rust and Deno checks remain the implementation
baseline [Contributing](../../CONTRIBUTING.md). This planning change adds no
runtime dependency and requires no application test run.

## 12. Decisions Still Open

- Which credential path to accept after the prototypes.
- Which managers support a documented item-linking/integration contract.
- Whether the native path reuses KDBX or another maintained encrypted format.
- Production helper packaging, signing, and OS-specific key policy.
- Whether additional local TOTP verification provides enough UX value given
  its limits; whether hardware-bound key protection (OS user presence or
  FIDO2/PRF) is required instead.
- Whether push-notification unlock to a phone (Duo, Microsoft Entra ID, or a
  companion app) belongs to a future opt-in connected mode, given its cloud and
  privacy requirements; local Touch ID / Apple Watch approval is accepted.
- Whether website OTP storage belongs in a later scope, and exact UX for the
  Sensitive section under the selected credential path (manager-linked Secure
  Note for Path A vs. native vault entry for Path B).
- Exact idle timeout, KDF measurements, backup retention, and clipboard policy.

## 13. Sources

External sources were consulted on 2026-12-06. Documentation claims are
distinguished from implementation proposals and untested integrations.

- **S1:** [Chrome: activeTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab)
- **S2:** [Chrome: Native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)
- **S3:** [KeePassXC-Browser: architecture, permissions, and protocol](https://github.com/keepassxreboot/keepassxc-browser/blob/develop/README.md)
- **S4:** [OWASP: Cryptographic Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html)
- **S5:** [OWASP: Password Storage Cheat Sheet, hashing versus encryption and Argon2id](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
- **S6:** [Apple: Restricting keychain item accessibility and demanding user presence](https://developer.apple.com/documentation/security/restricting-keychain-item-accessibility)
- **S7:** [Bitwarden: Form URIs and match detection](https://bitwarden.com/help/uri-match-detection/)
- **S8:** [RFC 6238: Time-Based One-Time Password Algorithm](https://www.rfc-editor.org/rfc/rfc6238.html)
- **S9:** [MDN: WebAuthn extensions, including PRF and support limits](https://developer.mozilla.org/en-US/docs/Web/API/Web_Authentication_API/WebAuthn_extensions#prf)
- **S10:** [KeePassXC: Getting Started, encrypted offline storage and generator](https://keepassxc.org/docs/KeePassXC_GettingStarted)
- **S11:** [1Password: Security model](https://support.1password.com/1password-security/)
- **S12:** [OpenBao: Identity, tokens, policies, and secret storage](https://openbao.org/docs/what-is-openbao/)
- **S13:** [OpenBao: KV secrets engine v2](https://openbao.org/docs/secrets/kv/kv-v2/)
- **S14:** [OpenBao: Seal/unseal](https://openbao.org/docs/concepts/seal/)
- **S15:** [Microsoft Learn: Microsoft Authenticator authentication method (Entra ID)](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-authentication-authenticator-app)
- **S16:** [Microsoft Learn: Number matching in MFA push notifications](https://learn.microsoft.com/en-us/entra/identity/authentication/how-to-mfa-number-match)
- **S17:** [Google Account Help: Get verification codes with Google Authenticator](https://support.google.com/accounts/answer/1066447)
- **S18:** [Google Account Help: Sign in with Google prompts](https://support.google.com/accounts/answer/7026266)
- **S19:** [Notion Help: Intro to writing & editing](https://www.notion.com/help/writing-and-editing-basics)
- **S20:** [Obsidian Help: Views and editing mode](https://publish-01.obsidian.md/access/f786db9fac45774fa4f0d8112e232d67/Editing%20and%20formatting/Views%20and%20editing%20mode.md)
- **S21:** [GitHub Docs: Basic writing and formatting syntax](https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax)
- **S22:** [GitHub Docs: About tasklists](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/about-tasklists)
- **S23:** [Raindrop.io Help: Bookmarks and notes](https://help.raindrop.io/bookmarks)
- **S24:** [Obsidian Meld Encrypt: README and caveats](https://raw.githubusercontent.com/meld-cp/obsidian-encrypt/main/README.md)
- **S25:** [Obsidian Meld Encrypt: In-place encryption](https://meld-cp.github.io/obsidian-encrypt/in-place-encryption.html)
- **S26:** [FiloSottile/age: Modern file encryption specification and Rust/TS implementations](https://raw.githubusercontent.com/FiloSottile/age/main/README.md)
- **S27:** [CNCF SOPS: Secrets Operations](https://raw.githubusercontent.com/getsops/sops/main/README.rst)
- **S28:** [MDN: Web Crypto API SubtleCrypto](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto)
