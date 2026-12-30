# Automatic Vault Backups

- **ID:** `and.261230.vault-backups`
- **Status:** Implemented
- **Date:** 2026-12-30
- **Scope:** `apps/tablibrary`
- **Builds on:** [Vault Recovery](./and.261230.vault-recovery.md)

## 1. Summary

Backing up the vault needed a command someone had to remember. The service now
keeps rotating encrypted copies, and Vault settings shows when the last one was
made.

## 2. Decision

- The service checks at startup and every hour, and backs the vault up when the
  newest copy is a day old. **Back up now** in Vault settings, also in the
  commands popup, does it at once.
- Copies are `backups/vault-<UTC time>.backup` in the data folder, in the format
  `vault backup` writes. The newest 14 are kept, or `backupRetention` from
  `config.json`, counted separately from library backups.
- An unchanged vault gets no new copy; the newest copy's modified date is
  refreshed instead. Rotation therefore keeps distinct versions, and the date
  shown always means "the vault matched a backup then". It stops being
  highlighted after two days, a sign that backups are not running.
- Backups work while the vault is locked, because the copy stays encrypted.
  A vault that cannot be read is never copied, so damage does not push out good
  backups.
- Library backups stay manual. They hold pages and notes in plaintext.

## 3. Consequences

- The copies share the vault's disk. They undo a mistake or a damaged file, not
  a lost computer; settings and the README say to copy them elsewhere.
- Erased entries and replaced passwords remain in older copies until those
  rotate out, and a copy opens with the master passphrase it was made with.
- Restoring uses `vault restore`, whose page links need the pages to still
  exist; `--entries-only` restores without links.
