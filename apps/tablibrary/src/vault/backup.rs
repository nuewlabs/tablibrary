// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Encrypted vault backups and verified restores.

use crate::model::LibraryError;
use crate::storage::VaultRestoreLibrary;
use data_encoding::BASE64URL_NOPAD;
use std::collections::HashSet;
use std::path::Path;
use uuid::Uuid;

use super::{
    CredentialStore, MAX_VAULT_FILE_BYTES, TotpRateLimitState, decode_salt, read_bounded_file,
    restore_library_mismatch, unwrap_root_with_passphrase, write_private,
};

impl CredentialStore {
    pub fn export_encrypted_backup(&self, dest: &Path) -> Result<(), LibraryError> {
        let _lock = self.lock_writes()?;
        let mut vf = self.read_vault_file()?;
        vf.quick_unlock = None;
        let bytes = serde_json::to_vec_pretty(&vf)?;
        write_private(dest, &bytes, false)
    }

    pub fn restore_encrypted_backup(
        &self,
        src: &Path,
        passphrase: &str,
        library: Option<&VaultRestoreLibrary>,
        replace: bool,
        entries_only: bool,
    ) -> Result<(), LibraryError> {
        let _lock = self.lock_writes()?;
        let previous = if self.vault_path().try_exists()? {
            if !replace {
                return Err(LibraryError::Conflict(
                    "A local vault exists. Keep a backup and pass --replace to overwrite it."
                        .into(),
                ));
            }
            match self.read_vault_file() {
                Ok(vf) => Some(vf),
                Err(err) => {
                    eprintln!(
                        "tablibrary: existing vault cannot be read for Keychain cleanup: {err}"
                    );
                    None
                }
            }
        } else {
            None
        };
        let bytes = read_bounded_file(src, MAX_VAULT_FILE_BYTES)?;
        let mut vf = self.parse_vault(&bytes)?;
        let salt = decode_salt(&vf.salt)?;
        let root = unwrap_root_with_passphrase(&vf, &salt, passphrase)?;
        let entries = self.decrypt_entries_with(&vf, &root, &salt)?;
        let mut bindings = self.decrypt_bindings_with(&vf, &root, &salt)?;
        let mut deleted = self.decrypt_deleted_with(&vf, &root, &salt)?;
        if let Some(cfg) = self.decrypt_totp_with(&vf, &root, &salt)? {
            cfg.validated_secret()?;
        }
        if BASE64URL_NOPAD
            .decode(vf.recovery_envelope.nonce.as_bytes())
            .map(|v| v.len())
            != Ok(12)
            || BASE64URL_NOPAD
                .decode(vf.recovery_envelope.ciphertext.as_bytes())
                .map(|v| v.len())
                != Ok(48)
        {
            return Err(LibraryError::Validation(
                "Malformed recovery key envelope in backup.".into(),
            ));
        }
        let ids: HashSet<_> = entries.iter().map(|entry| entry.id.as_str()).collect();
        let mut binding_ids = HashSet::new();
        let mut links = HashSet::new();
        if ids.len() != entries.len()
            || bindings.iter().any(|b| {
                !ids.contains(b.entry_id.as_str())
                    || !binding_ids.insert(&b.id)
                    || !links.insert((&b.library_instance_id, &b.page_id, &b.entry_id))
            })
        {
            return Err(LibraryError::Validation(
                "Backup has duplicate or invalid vault records.".into(),
            ));
        }
        let settings = self.settings_locked()?;
        if entries_only {
            bindings.clear();
        } else if !bindings.is_empty() {
            let library = library.ok_or_else(restore_library_mismatch)?;
            let source_identity = library
                .backup_identity
                .as_deref()
                .unwrap_or(&settings.library_instance_id);
            for binding in &mut bindings {
                if binding.library_instance_id != source_identity
                    || !library.page_ids.contains(&binding.page_id)
                {
                    return Err(restore_library_mismatch());
                }
                binding
                    .library_instance_id
                    .clone_from(&settings.library_instance_id);
            }
        }
        // Links of deleted entries are kept only where they still apply, since
        // a deleted entry must not block restoring the live ones.
        for item in &mut deleted {
            item.bindings.retain_mut(|b| {
                let applies = !entries_only
                    && library.is_some_and(|library| {
                        let source = library
                            .backup_identity
                            .as_deref()
                            .unwrap_or(&settings.library_instance_id);
                        b.library_instance_id == source && library.page_ids.contains(&b.page_id)
                    });
                b.library_instance_id
                    .clone_from(&settings.library_instance_id);
                applies
            });
        }
        vf.deleted = self.encrypt_deleted_with(&vf.vault_id, &root, &salt, &deleted)?;
        vf.bindings = self.encrypt_bindings_with(&vf.vault_id, &root, &salt, &bindings)?;
        vf.session_epoch = Some(Uuid::new_v4().to_string());
        vf.quick_unlock = None;
        vf.user_presence_unlock = false;
        vf.totp_state = TotpRateLimitState::default();
        self.commit_linked_vault(&mut vf, &settings.library_instance_id, &entries, &bindings)?;
        if let Some(old) = previous {
            self.delete_quick_unlock_key(&old.vault_id, old.quick_unlock.as_ref());
        }
        Ok(())
    }
}
