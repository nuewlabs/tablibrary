// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Vault entries, their page bindings, and encrypting them into the vault file.

use crate::model::LibraryError;
use crate::storage::now_iso_utc;
use std::collections::{BTreeMap, HashMap};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::{
    CredentialEntry, CredentialStore, EncryptedBlob, EncryptedRecord, EntryKind, EntryUpsert,
    LoginTotp, PageBinding, PageCredentialCount, TotpSecretConfig, VAULT_FORMAT_VERSION, VaultFile,
    VaultSession, decode_salt, decrypt_aead, derive_hkdf_subkey, encrypt_aead,
    normalize_https_login_url, normalize_https_origin, normalize_path_prefix,
    origin_matches_approved,
};

/// Validates the label and canonicalizes the login URL, approved origins, and
/// path prefix so matching never depends on how a client spelled them.
pub(super) fn normalize_entry(entry: &mut CredentialEntry) -> Result<(), LibraryError> {
    let label = entry.label.trim();
    if label.is_empty() || label.chars().count() > 160 {
        return Err(LibraryError::Validation(
            "Credential label must be 1 to 160 characters.".into(),
        ));
    }
    entry.label = label.to_string();
    let mut origins = Vec::new();
    for origin in &entry.approved_origins {
        let norm = normalize_https_origin(origin)?;
        if !origins.contains(&norm) {
            origins.push(norm);
        }
    }
    if let Some(ref raw_login) = entry.login_url {
        let (norm_url, origin) = normalize_https_login_url(raw_login)?;
        entry.login_url = Some(norm_url);
        if !origins.contains(&origin) {
            origins.push(origin);
        }
    }
    entry.approved_origins = origins;
    entry.match_path_prefix = match entry.match_path_prefix {
        Some(ref raw) if !raw.trim().is_empty() => Some(normalize_path_prefix(raw)?),
        _ => None,
    };
    entry.totp = match entry.totp.take().map(Zeroizing::new) {
        Some(raw) if !raw.trim().is_empty() => {
            if !matches!(entry.kind, EntryKind::Login | EntryKind::Sso) {
                return Err(LibraryError::Validation(
                    "Only logins can store a one-time code secret.".into(),
                ));
            }
            Some(LoginTotp::parse(&raw)?.canonical().to_string())
        }
        _ => None,
    };
    if entry.kind.is_developer_secret() {
        entry.match_path_prefix = None;
    }
    super::dev_secrets::normalize_secret(entry)
}

fn upsert_page_binding(
    bindings: &mut Vec<PageBinding>,
    library_instance_id: &str,
    page_id: &str,
    entry_id: &str,
    preferred: bool,
) -> PageBinding {
    let mut existing = None;
    for b in bindings
        .iter_mut()
        .filter(|b| b.library_instance_id == library_instance_id && b.page_id == page_id)
    {
        if b.entry_id == entry_id {
            b.preferred = preferred;
            existing = Some(b.clone());
        } else if preferred {
            b.preferred = false;
        }
    }
    existing.unwrap_or_else(|| {
        let binding = PageBinding {
            id: Uuid::new_v4().to_string(),
            library_instance_id: library_instance_id.to_string(),
            page_id: page_id.to_string(),
            entry_id: entry_id.to_string(),
            preferred,
            created_at: now_iso_utc(),
        };
        bindings.push(binding.clone());
        binding
    })
}

pub(super) fn rebuild_page_counts(
    entries: &[CredentialEntry],
    bindings: &[PageBinding],
    library_instance_id: &str,
) -> BTreeMap<String, PageCredentialCount> {
    let by_id: HashMap<&str, EntryKind> = entries
        .iter()
        .map(|e| (e.id.as_str(), e.kind.clone()))
        .collect();
    let mut counts: BTreeMap<String, PageCredentialCount> = BTreeMap::new();
    for binding in bindings
        .iter()
        .filter(|b| b.library_instance_id == library_instance_id)
    {
        let Some(kind) = by_id.get(binding.entry_id.as_str()) else {
            continue;
        };
        let entry = counts.entry(binding.page_id.clone()).or_default();
        match kind {
            EntryKind::Login | EntryKind::Sso => entry.login_count += 1,
            EntryKind::SensitiveNote => entry.has_sensitive_note = true,
            EntryKind::ApiToken | EntryKind::SshKey => entry.secret_count += 1,
        }
    }
    counts
}

impl CredentialStore {
    pub fn list_entries(
        &self,
        session: &mut VaultSession,
    ) -> Result<Vec<CredentialEntry>, LibraryError> {
        let vf = self.read_session_vault(session)?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = session.root_key_copy()?;
        self.decrypt_entries_with(&vf, &root_key, &salt)
    }

    pub fn list_bindings(
        &self,
        session: &mut VaultSession,
    ) -> Result<Vec<PageBinding>, LibraryError> {
        let vf = self.read_session_vault(session)?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = session.root_key_copy()?;
        self.decrypt_bindings_with(&vf, &root_key, &salt)
    }

    pub fn list_entries_and_bindings(
        &self,
        session: &mut VaultSession,
    ) -> Result<(Vec<CredentialEntry>, Vec<PageBinding>), LibraryError> {
        let vf = self.read_session_vault(session)?;
        let salt = decode_salt(&vf.salt)?;
        let root = session.root_key_copy()?;
        Ok((
            self.decrypt_entries_with(&vf, &root, &salt)?,
            self.decrypt_bindings_with(&vf, &root, &salt)?,
        ))
    }

    pub fn upsert_entry(
        &self,
        session: &mut VaultSession,
        changes: impl Into<EntryUpsert>,
    ) -> Result<CredentialEntry, LibraryError> {
        self.upsert_entry_with_binding(session, changes, None)
    }

    /// Adds new entries in a single vault commit, linking each to its page
    /// when one is given. Entries must not already exist.
    pub(super) fn insert_entries(
        &self,
        session: &mut VaultSession,
        new_entries: Vec<(CredentialEntry, Option<String>)>,
    ) -> Result<usize, LibraryError> {
        if new_entries.is_empty() {
            return Ok(0);
        }
        let _lock = self.lock_writes()?;
        let settings = self.settings_locked()?;
        let mut vf = self.read_session_vault(session)?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = session.root_key_copy()?;
        let mut entries = self.decrypt_entries_with(&vf, &root_key, &salt)?;
        let mut bindings = self.decrypt_bindings_with(&vf, &root_key, &salt)?;
        let now = now_iso_utc();
        let count = new_entries.len();
        for (mut entry, page_id) in new_entries {
            normalize_entry(&mut entry)?;
            entry.id = Uuid::new_v4().to_string();
            entry.created_at.clone_from(&now);
            entry.updated_at.clone_from(&now);
            if let Some(page_id) = page_id {
                upsert_page_binding(
                    &mut bindings,
                    &settings.library_instance_id,
                    &page_id,
                    &entry.id,
                    false,
                );
            }
            entries.push(entry);
        }
        vf.entries = self.encrypt_entries_with(&vf.vault_id, &root_key, &salt, &entries)?;
        vf.bindings = self.encrypt_bindings_with(&vf.vault_id, &root_key, &salt, &bindings)?;
        self.commit_linked_vault(&mut vf, &settings.library_instance_id, &entries, &bindings)?;
        Ok(count)
    }

    /// Creates an entry, or applies `changes` over the stored entry with the
    /// same ID, then links it to a page when `link` is given.
    pub fn upsert_entry_with_binding(
        &self,
        session: &mut VaultSession,
        changes: impl Into<EntryUpsert>,
        link: Option<(&str, bool)>,
    ) -> Result<CredentialEntry, LibraryError> {
        let mut changes = changes.into();
        if changes.id.trim().is_empty() {
            changes.id = Uuid::new_v4().to_string();
        }

        let _lock = self.lock_writes()?;
        let settings = self.settings_locked()?;
        let mut vf = self.read_session_vault(session)?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = session.root_key_copy()?;
        let mut entries = self.decrypt_entries_with(&vf, &root_key, &salt)?;
        let mut bindings = self.decrypt_bindings_with(&vf, &root_key, &salt)?;
        let stored = entries.iter().position(|e| e.id == changes.id);
        let mut entry = changes.apply_to(stored.map(|at| &entries[at]))?;
        normalize_entry(&mut entry)?;
        let now = now_iso_utc();
        if entry.created_at.is_empty() {
            entry.created_at.clone_from(&now);
        }
        entry.updated_at = now;
        match stored {
            Some(at) => entries[at] = entry.clone(),
            None => entries.push(entry.clone()),
        }
        vf.entries = self.encrypt_entries_with(&vf.vault_id, &root_key, &salt, &entries)?;
        if let Some((page_id, preferred)) = link {
            upsert_page_binding(
                &mut bindings,
                &settings.library_instance_id,
                page_id,
                &entry.id,
                preferred,
            );
            vf.bindings = self.encrypt_bindings_with(&vf.vault_id, &root_key, &salt, &bindings)?;
        }
        self.commit_linked_vault(&mut vf, &settings.library_instance_id, &entries, &bindings)?;
        Ok(entry)
    }

    pub fn approve_origin(
        &self,
        session: &mut VaultSession,
        entry_id: &str,
        origin_url: &str,
    ) -> Result<CredentialEntry, LibraryError> {
        let normalized = normalize_https_origin(origin_url)?;
        let _lock = self.lock_writes()?;
        let settings = self.settings_locked()?;
        let mut vf = self.read_session_vault(session)?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = session.root_key_copy()?;
        let mut entries = self.decrypt_entries_with(&vf, &root_key, &salt)?;
        let bindings = self.decrypt_bindings_with(&vf, &root_key, &salt)?;
        let entry = entries
            .iter_mut()
            .find(|e| e.id == entry_id)
            .ok_or_else(|| {
                LibraryError::NotFound(format!("Credential entry '{entry_id}' not found."))
            })?;
        if !entry.approved_origins.contains(&normalized) {
            entry.approved_origins.push(normalized);
            entry.updated_at = now_iso_utc();
        }
        let updated = entry.clone();
        vf.entries = self.encrypt_entries_with(&vf.vault_id, &root_key, &salt, &entries)?;
        self.commit_linked_vault(&mut vf, &settings.library_instance_id, &entries, &bindings)?;
        Ok(updated)
    }

    pub fn delete_entry(
        &self,
        session: &mut VaultSession,
        entry_id: &str,
    ) -> Result<(), LibraryError> {
        let _lock = self.lock_writes()?;
        let settings = self.settings_locked()?;
        let mut vf = self.read_session_vault(session)?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = session.root_key_copy()?;
        let mut entries = self.decrypt_entries_with(&vf, &root_key, &salt)?;
        let before = entries.len();
        entries.retain(|e| e.id != entry_id);
        if entries.len() == before {
            return Err(LibraryError::NotFound(format!(
                "Credential entry '{entry_id}' not found."
            )));
        }
        let mut bindings = self.decrypt_bindings_with(&vf, &root_key, &salt)?;
        bindings.retain(|b| b.entry_id != entry_id);
        vf.entries = self.encrypt_entries_with(&vf.vault_id, &root_key, &salt, &entries)?;
        vf.bindings = self.encrypt_bindings_with(&vf.vault_id, &root_key, &salt, &bindings)?;
        self.commit_linked_vault(&mut vf, &settings.library_instance_id, &entries, &bindings)
    }

    pub fn bind_entry_to_page(
        &self,
        session: &mut VaultSession,
        page_id: &str,
        entry_id: &str,
        preferred: bool,
    ) -> Result<PageBinding, LibraryError> {
        let _lock = self.lock_writes()?;
        let settings = self.settings_locked()?;
        let mut vf = self.read_session_vault(session)?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = session.root_key_copy()?;
        let entries = self.decrypt_entries_with(&vf, &root_key, &salt)?;
        if !entries.iter().any(|e| e.id == entry_id) {
            return Err(LibraryError::NotFound(format!(
                "Credential entry '{entry_id}' not found."
            )));
        }
        let mut bindings = self.decrypt_bindings_with(&vf, &root_key, &salt)?;
        let binding = upsert_page_binding(
            &mut bindings,
            &settings.library_instance_id,
            page_id,
            entry_id,
            preferred,
        );
        vf.bindings = self.encrypt_bindings_with(&vf.vault_id, &root_key, &salt, &bindings)?;
        self.commit_linked_vault(&mut vf, &settings.library_instance_id, &entries, &bindings)?;
        Ok(binding)
    }

    pub fn unbind_entry_from_page(
        &self,
        session: &mut VaultSession,
        page_id: &str,
        entry_id: &str,
    ) -> Result<bool, LibraryError> {
        let _lock = self.lock_writes()?;
        let settings = self.settings_locked()?;
        let mut vf = self.read_session_vault(session)?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = session.root_key_copy()?;
        let entries = self.decrypt_entries_with(&vf, &root_key, &salt)?;
        let mut bindings = self.decrypt_bindings_with(&vf, &root_key, &salt)?;
        let before = bindings.len();
        bindings.retain(|b| {
            !(b.library_instance_id == settings.library_instance_id
                && b.page_id == page_id
                && b.entry_id == entry_id)
        });
        let removed = bindings.len() != before;
        if removed {
            vf.bindings = self.encrypt_bindings_with(&vf.vault_id, &root_key, &salt, &bindings)?;
            self.commit_linked_vault(&mut vf, &settings.library_instance_id, &entries, &bindings)?;
        }
        Ok(removed)
    }

    pub fn entries_for_origin(
        &self,
        session: &mut VaultSession,
        current_url: &str,
    ) -> Result<Vec<CredentialEntry>, LibraryError> {
        let _ = normalize_https_origin(current_url)?;
        let entries = self.list_entries(session)?;
        Ok(entries
            .into_iter()
            .filter(|e| {
                matches!(e.kind, EntryKind::Login | EntryKind::Sso)
                    && origin_matches_approved(current_url, &e.approved_origins)
            })
            .collect())
    }

    pub(super) fn encrypt_entries_with(
        &self,
        vault_id: &str,
        root_key: &[u8; 32],
        salt: &[u8; 16],
        entries: &[CredentialEntry],
    ) -> Result<Vec<EncryptedRecord>, LibraryError> {
        let subkey = derive_hkdf_subkey(
            root_key,
            salt,
            format!("tablibrary/vault/v{VAULT_FORMAT_VERSION}/{vault_id}/entries").as_bytes(),
        )?;
        let mut out = Vec::with_capacity(entries.len());
        for entry in entries {
            let aad = format!(
                "tablibrary:vault:v{VAULT_FORMAT_VERSION}:{vault_id}:entry:{}",
                entry.id
            );
            let pt = Zeroizing::new(serde_json::to_vec(entry)?);
            let blob = encrypt_aead(&subkey, &pt, aad.as_bytes())?;
            out.push(EncryptedRecord {
                id: entry.id.clone(),
                nonce: blob.nonce,
                ciphertext: blob.ciphertext,
            });
        }
        Ok(out)
    }

    pub(super) fn decrypt_entries_with(
        &self,
        vf: &VaultFile,
        root_key: &[u8; 32],
        salt: &[u8; 16],
    ) -> Result<Vec<CredentialEntry>, LibraryError> {
        let subkey = derive_hkdf_subkey(
            root_key,
            salt,
            format!(
                "tablibrary/vault/v{VAULT_FORMAT_VERSION}/{}/entries",
                vf.vault_id
            )
            .as_bytes(),
        )?;
        let mut out = Vec::with_capacity(vf.entries.len());
        for rec in &vf.entries {
            let aad = format!(
                "tablibrary:vault:v{VAULT_FORMAT_VERSION}:{}:entry:{}",
                vf.vault_id, rec.id
            );
            let blob = EncryptedBlob {
                nonce: rec.nonce.clone(),
                ciphertext: rec.ciphertext.clone(),
            };
            let pt = decrypt_aead(&subkey, &blob, aad.as_bytes())?;
            let entry: CredentialEntry = serde_json::from_slice(&pt)?;
            if entry.id != rec.id {
                return Err(LibraryError::Validation("Vault entry ID mismatch.".into()));
            }
            out.push(entry);
        }
        Ok(out)
    }

    pub(super) fn encrypt_bindings_with(
        &self,
        vault_id: &str,
        root_key: &[u8; 32],
        salt: &[u8; 16],
        bindings: &[PageBinding],
    ) -> Result<Vec<EncryptedRecord>, LibraryError> {
        let subkey = derive_hkdf_subkey(
            root_key,
            salt,
            format!("tablibrary/vault/v{VAULT_FORMAT_VERSION}/{vault_id}/bindings").as_bytes(),
        )?;
        let mut out = Vec::with_capacity(bindings.len());
        for b in bindings {
            let aad = format!(
                "tablibrary:vault:v{VAULT_FORMAT_VERSION}:{vault_id}:binding:{}",
                b.id
            );
            let pt = Zeroizing::new(serde_json::to_vec(b)?);
            let blob = encrypt_aead(&subkey, &pt, aad.as_bytes())?;
            out.push(EncryptedRecord {
                id: b.id.clone(),
                nonce: blob.nonce,
                ciphertext: blob.ciphertext,
            });
        }
        Ok(out)
    }

    pub(super) fn decrypt_bindings_with(
        &self,
        vf: &VaultFile,
        root_key: &[u8; 32],
        salt: &[u8; 16],
    ) -> Result<Vec<PageBinding>, LibraryError> {
        let subkey = derive_hkdf_subkey(
            root_key,
            salt,
            format!(
                "tablibrary/vault/v{VAULT_FORMAT_VERSION}/{}/bindings",
                vf.vault_id
            )
            .as_bytes(),
        )?;
        let mut out = Vec::with_capacity(vf.bindings.len());
        for rec in &vf.bindings {
            let aad = format!(
                "tablibrary:vault:v{VAULT_FORMAT_VERSION}:{}:binding:{}",
                vf.vault_id, rec.id
            );
            let blob = EncryptedBlob {
                nonce: rec.nonce.clone(),
                ciphertext: rec.ciphertext.clone(),
            };
            let pt = decrypt_aead(&subkey, &blob, aad.as_bytes())?;
            let binding: PageBinding = serde_json::from_slice(&pt)?;
            if binding.id != rec.id {
                return Err(LibraryError::Validation(
                    "Vault binding ID mismatch.".into(),
                ));
            }
            out.push(binding);
        }
        Ok(out)
    }

    pub(super) fn encrypt_totp_with(
        &self,
        vault_id: &str,
        root_key: &[u8; 32],
        salt: &[u8; 16],
        cfg: &TotpSecretConfig,
    ) -> Result<EncryptedBlob, LibraryError> {
        let subkey = derive_hkdf_subkey(
            root_key,
            salt,
            format!("tablibrary/vault/v{VAULT_FORMAT_VERSION}/{vault_id}/totp").as_bytes(),
        )?;
        let aad = format!("tablibrary:vault:v{VAULT_FORMAT_VERSION}:{vault_id}:totp");
        let pt = Zeroizing::new(serde_json::to_vec(cfg)?);
        encrypt_aead(&subkey, &pt, aad.as_bytes())
    }

    pub(super) fn decrypt_totp_with(
        &self,
        vf: &VaultFile,
        root_key: &[u8; 32],
        salt: &[u8; 16],
    ) -> Result<Option<TotpSecretConfig>, LibraryError> {
        let Some(ref blob) = vf.totp_envelope else {
            return Ok(None);
        };
        let subkey = derive_hkdf_subkey(
            root_key,
            salt,
            format!(
                "tablibrary/vault/v{VAULT_FORMAT_VERSION}/{}/totp",
                vf.vault_id
            )
            .as_bytes(),
        )?;
        let aad = format!(
            "tablibrary:vault:v{VAULT_FORMAT_VERSION}:{}:totp",
            vf.vault_id
        );
        let pt = decrypt_aead(&subkey, blob, aad.as_bytes())?;
        Ok(Some(serde_json::from_slice(&pt)?))
    }
}
