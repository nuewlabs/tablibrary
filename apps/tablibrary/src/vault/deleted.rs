// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Recently deleted entries. They stay encrypted in the vault file, apart
//! from live entries, so nothing that lists, fills, checks, or exports
//! entries can reach them, and are erased after 30 days.

use crate::model::LibraryError;
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::{
    CredentialEntry, CredentialStore, EncryptedBlob, EncryptedRecord, EntryKind, PageBinding,
    VAULT_FORMAT_VERSION, VaultFile, VaultSession, decode_salt, decrypt_aead, derive_hkdf_subkey,
    encrypt_aead, now_unix_seconds,
};

pub const DELETED_RETENTION_SECONDS: u64 = 30 * 86_400;

/// A deleted entry with the page links it had. Its own ID stays unique even
/// if the entry's ID is used again.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedEntry {
    pub id: String,
    pub deleted_epoch: u64,
    pub entry: CredentialEntry,
    #[serde(default)]
    pub bindings: Vec<PageBinding>,
}

impl DeletedEntry {
    pub fn expires_epoch(&self) -> u64 {
        self.deleted_epoch.saturating_add(DELETED_RETENTION_SECONDS)
    }

    fn is_expired(&self, now_epoch: u64) -> bool {
        now_epoch >= self.expires_epoch()
    }
}

fn not_found(id: &str) -> LibraryError {
    LibraryError::NotFound(format!("Deleted entry '{id}' not found."))
}

impl CredentialStore {
    /// Moves an entry and its page links to the recently deleted entries.
    /// Returns the ID that restores it.
    pub fn delete_entry(
        &self,
        session: &mut VaultSession,
        entry_id: &str,
    ) -> Result<String, LibraryError> {
        self.delete_entry_at(session, entry_id, now_unix_seconds())
    }

    pub(super) fn delete_entry_at(
        &self,
        session: &mut VaultSession,
        entry_id: &str,
        now_epoch: u64,
    ) -> Result<String, LibraryError> {
        let _lock = self.lock_writes()?;
        let settings = self.settings_locked()?;
        let mut vf = self.read_session_vault(session)?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = session.root_key_copy()?;
        let mut entries = self.decrypt_entries_with(&vf, &root_key, &salt)?;
        let at = entries
            .iter()
            .position(|e| e.id == entry_id)
            .ok_or_else(|| {
                LibraryError::NotFound(format!("Credential entry '{entry_id}' not found."))
            })?;
        let entry = entries.remove(at);
        let (removed, bindings): (Vec<_>, Vec<_>) = self
            .decrypt_bindings_with(&vf, &root_key, &salt)?
            .into_iter()
            .partition(|b| b.entry_id == entry_id);
        let mut deleted = self.decrypt_deleted_with(&vf, &root_key, &salt)?;
        deleted.retain(|d| !d.is_expired(now_epoch));
        let deleted_id = Uuid::new_v4().to_string();
        deleted.push(DeletedEntry {
            id: deleted_id.clone(),
            deleted_epoch: now_epoch,
            entry,
            bindings: removed,
        });
        vf.entries = self.encrypt_entries_with(&vf.vault_id, &root_key, &salt, &entries)?;
        vf.bindings = self.encrypt_bindings_with(&vf.vault_id, &root_key, &salt, &bindings)?;
        vf.deleted = self.encrypt_deleted_with(&vf.vault_id, &root_key, &salt, &deleted)?;
        self.commit_linked_vault(&mut vf, &settings.library_instance_id, &entries, &bindings)?;
        Ok(deleted_id)
    }

    /// Recently deleted entries that can still be restored, newest first.
    pub fn list_deleted_entries(
        &self,
        session: &mut VaultSession,
    ) -> Result<Vec<DeletedEntry>, LibraryError> {
        let vf = self.read_session_vault(session)?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = session.root_key_copy()?;
        let now = now_unix_seconds();
        let mut deleted = self.decrypt_deleted_with(&vf, &root_key, &salt)?;
        deleted.retain(|d| !d.is_expired(now));
        // Later deletions are appended, so reversing first keeps the newest
        // ahead among entries deleted in the same second.
        deleted.reverse();
        deleted.sort_by_key(|d| std::cmp::Reverse(d.deleted_epoch));
        Ok(deleted)
    }

    /// Puts a deleted entry back with its page links.
    pub fn restore_deleted_entry(
        &self,
        session: &mut VaultSession,
        deleted_id: &str,
    ) -> Result<CredentialEntry, LibraryError> {
        let _lock = self.lock_writes()?;
        let settings = self.settings_locked()?;
        let mut vf = self.read_session_vault(session)?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = session.root_key_copy()?;
        let mut entries = self.decrypt_entries_with(&vf, &root_key, &salt)?;
        let mut bindings = self.decrypt_bindings_with(&vf, &root_key, &salt)?;
        let mut deleted = self.decrypt_deleted_with(&vf, &root_key, &salt)?;
        let now = now_unix_seconds();
        deleted.retain(|d| !d.is_expired(now));
        let at = deleted
            .iter()
            .position(|d| d.id == deleted_id)
            .ok_or_else(|| not_found(deleted_id))?;
        let DeletedEntry {
            mut entry,
            bindings: links,
            ..
        } = deleted.remove(at);
        // A page shows one secure note, so a second would be out of reach.
        if entry.kind == EntryKind::SensitiveNote
            && bindings.iter().any(|b| {
                links.iter().any(|l| {
                    l.page_id == b.page_id && l.library_instance_id == b.library_instance_id
                }) && entries
                    .iter()
                    .any(|e| e.id == b.entry_id && e.kind == EntryKind::SensitiveNote)
            })
        {
            return Err(LibraryError::Conflict(
                "This note's page has a newer secure note. Delete that one first, then restore."
                    .into(),
            ));
        }
        if entries.iter().any(|e| e.id == entry.id) {
            entry.id = Uuid::new_v4().to_string();
        }
        for mut link in links {
            link.entry_id.clone_from(&entry.id);
            // A login chosen as preferred since the deletion stays preferred.
            link.preferred &= !bindings.iter().any(|b| {
                b.preferred
                    && b.page_id == link.page_id
                    && b.library_instance_id == link.library_instance_id
            });
            bindings.push(link);
        }
        entries.push(entry.clone());
        vf.entries = self.encrypt_entries_with(&vf.vault_id, &root_key, &salt, &entries)?;
        vf.bindings = self.encrypt_bindings_with(&vf.vault_id, &root_key, &salt, &bindings)?;
        vf.deleted = self.encrypt_deleted_with(&vf.vault_id, &root_key, &salt, &deleted)?;
        self.commit_linked_vault(&mut vf, &settings.library_instance_id, &entries, &bindings)?;
        Ok(entry)
    }

    /// Erases one deleted entry before its 30 days are up.
    pub fn purge_deleted_entry(
        &self,
        session: &mut VaultSession,
        deleted_id: &str,
    ) -> Result<(), LibraryError> {
        let _lock = self.lock_writes()?;
        let mut vf = self.read_session_vault(session)?;
        let before = vf.deleted.len();
        vf.deleted.retain(|r| r.id != deleted_id);
        if vf.deleted.len() == before {
            return Err(not_found(deleted_id));
        }
        self.write_vault_file(&vf)
    }

    /// Erases entries deleted more than 30 days ago. Runs at unlock, while
    /// the caller holds the write lock.
    pub(super) fn purge_expired_locked(
        &self,
        root_key: &[u8; 32],
        salt: &[u8; 16],
        now_epoch: u64,
    ) -> Result<(), LibraryError> {
        let mut vf = self.read_vault_file()?;
        let mut expired = self.decrypt_deleted_with(&vf, root_key, salt)?;
        expired.retain(|d| d.is_expired(now_epoch));
        if expired.is_empty() {
            return Ok(());
        }
        vf.deleted.retain(|r| !expired.iter().any(|d| d.id == r.id));
        self.write_vault_file(&vf)
    }

    pub(super) fn encrypt_deleted_with(
        &self,
        vault_id: &str,
        root_key: &[u8; 32],
        salt: &[u8; 16],
        deleted: &[DeletedEntry],
    ) -> Result<Vec<EncryptedRecord>, LibraryError> {
        let subkey = deleted_subkey(vault_id, root_key, salt)?;
        deleted
            .iter()
            .map(|item| {
                let pt = Zeroizing::new(serde_json::to_vec(item)?);
                let blob = encrypt_aead(&subkey, &pt, deleted_aad(vault_id, &item.id).as_bytes())?;
                Ok(EncryptedRecord {
                    id: item.id.clone(),
                    nonce: blob.nonce,
                    ciphertext: blob.ciphertext,
                })
            })
            .collect()
    }

    pub(super) fn decrypt_deleted_with(
        &self,
        vf: &VaultFile,
        root_key: &[u8; 32],
        salt: &[u8; 16],
    ) -> Result<Vec<DeletedEntry>, LibraryError> {
        let subkey = deleted_subkey(&vf.vault_id, root_key, salt)?;
        vf.deleted
            .iter()
            .map(|rec| {
                let blob = EncryptedBlob {
                    nonce: rec.nonce.clone(),
                    ciphertext: rec.ciphertext.clone(),
                };
                let aad = deleted_aad(&vf.vault_id, &rec.id);
                let pt = decrypt_aead(&subkey, &blob, aad.as_bytes())?;
                let item: DeletedEntry = serde_json::from_slice(&pt)?;
                if item.id != rec.id {
                    return Err(LibraryError::Validation(
                        "Deleted vault entry ID mismatch.".into(),
                    ));
                }
                Ok(item)
            })
            .collect()
    }
}

fn deleted_aad(vault_id: &str, id: &str) -> String {
    format!("tablibrary:vault:v{VAULT_FORMAT_VERSION}:{vault_id}:deleted:{id}")
}

fn deleted_subkey(
    vault_id: &str,
    root_key: &[u8; 32],
    salt: &[u8; 16],
) -> Result<Zeroizing<[u8; 32]>, LibraryError> {
    derive_hkdf_subkey(
        root_key,
        salt,
        format!("tablibrary/vault/v{VAULT_FORMAT_VERSION}/{vault_id}/deleted").as_bytes(),
    )
}
