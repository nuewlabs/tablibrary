# Vault Recovery: Previous Passwords & Deleted Entries

- **ID:** `and.261230.vault-recovery`
- **Status:** Implemented
- **Date:** 2026-12-30
- **Scope:** `apps/tablibrary`, `apps/browser-extension`
- **Builds on:**
  [Credential Roadmap](./and.261229.credential-roadmap.md)

## 1. Summary

Library pages keep 100 snapshots, but saving a login replaced its password and
deleting a vault entry erased it. A mistaken save after sign-in could lose the
only copy of a working password. The vault now keeps each login's last five
passwords, and holds deleted entries for 30 days.

## 2. Decision

### 2.1 Previous passwords

- When a save changes or clears a login's password, the old one moves to
  `previousPasswords` inside the same encrypted entry, newest first, up to
  five. A password that becomes current again leaves the list.
- The server records them; a client cannot set the field. It covers every
  path that saves a login, including the extension's save after sign-in.
- The login editor shows **Previous passwords (N)** when there are any. The
  list is fetched when opened, masked, with Show, Copy (through the clearing
  clipboard), and **Use**, which fills the password field and takes effect on
  Save.
- API tokens, SSH keys, and secure-note text have no history.

### 2.2 Deleted entries

- Deleting moves the entry, with its page links and previous passwords, to a
  separate `deleted` list in `tablibrary.vault`. Its records use their own
  encryption subkey and associated data. Because they are not live entries,
  fill, agent sign-in, `tablibrary run`, health, breach checks, export, and
  the emergency kit never see them.
- The deletion toast offers **Undo**. **Vault settings → Recently deleted**
  (also in the commands popup) lists labels, usernames, and days left, with
  **Restore** and a two-click **Erase**. No secret is returned by the list.
- Entries deleted more than 30 days ago cannot be restored. They are erased
  from the file at the next unlock or deletion.
- Restoring never overwrites: an entry whose ID is in use again gets a new
  one, and a login made preferred since stays preferred. A secure note is
  refused while its page has a newer one, since a page shows one note.

### 2.3 Backups and compatibility

- Encrypted backups include previous passwords and deleted entries, and a
  master passphrase change re-encrypts both. A deleted entry's page links are
  kept on restore only where the page exists, so they never block it.
- The vault format stays at version 1; both fields are optional. A release
  from before this change opens the vault but drops them when it saves.

## 3. Consequences

- A deleted secret stays, encrypted, in the vault for up to 30 days. Someone
  who needs it gone now uses **Erase**. Copies in backups are unaffected.
- [PRIVACY.md](../../PRIVACY.md) states what is kept and for how long.
