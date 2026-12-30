// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Encrypted vault backups, their rotation, and verified restores.

use crate::model::LibraryError;
use crate::storage::VaultRestoreLibrary;
use data_encoding::BASE64URL_NOPAD;
use jiff::Timestamp;
use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

use super::{
    CredentialStore, MAX_VAULT_FILE_BYTES, TotpRateLimitState, VaultFile, decode_salt,
    read_bounded_file, restore_library_mismatch, unwrap_root_with_passphrase, write_private,
};

const BACKUP_PREFIX: &str = "vault-";
const BACKUP_SUFFIX: &str = ".backup";
const AUTOMATIC_BACKUP_INTERVAL: Duration = Duration::from_secs(86_400);

/// The rotated vault backups kept in the data folder.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultBackupSummary {
    /// When the newest backup was last known to match the vault.
    pub last_epoch: Option<u64>,
    pub count: usize,
    pub directory: PathBuf,
}

impl CredentialStore {
    pub fn export_encrypted_backup(&self, dest: &Path) -> Result<(), LibraryError> {
        let _lock = self.lock_writes()?;
        let mut vf = self.read_vault_file()?;
        vf.quick_unlock = None;
        let bytes = serde_json::to_vec_pretty(&vf)?;
        write_private(dest, &bytes, false)
    }

    fn vault_backups_dir(&self) -> PathBuf {
        self.data_dir.join("backups")
    }

    /// Rotated backups, oldest first.
    fn rotated_vault_backups(&self) -> Result<Vec<PathBuf>, LibraryError> {
        let dir = match fs::read_dir(self.vault_backups_dir()) {
            Ok(dir) => dir,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => return Err(err.into()),
        };
        let mut files = Vec::new();
        for item in dir {
            let path = item?.path();
            let is_backup = path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| {
                    name.starts_with(BACKUP_PREFIX) && name.ends_with(BACKUP_SUFFIX)
                });
            if is_backup && path.is_file() {
                files.push(path);
            }
        }
        files.sort();
        Ok(files)
    }

    pub fn vault_backup_summary(&self) -> Result<VaultBackupSummary, LibraryError> {
        let files = self.rotated_vault_backups()?;
        let last_epoch = match files.last() {
            Some(newest) => fs::metadata(newest)?
                .modified()?
                .duration_since(UNIX_EPOCH)
                .ok()
                .map(|age| age.as_secs()),
            None => None,
        };
        Ok(VaultBackupSummary {
            last_epoch,
            count: files.len(),
            directory: self.vault_backups_dir(),
        })
    }

    /// Backs the vault up beside the library backups, keeping the newest
    /// `retain` files (zero keeps all). When the newest backup already holds
    /// the same vault, only its date is refreshed, so unchanged copies never
    /// push out older versions.
    pub fn create_rotated_vault_backup(&self, retain: usize) -> Result<PathBuf, LibraryError> {
        let _lock = self.lock_writes()?;
        let mut vf = self.read_vault_file()?;
        vf.quick_unlock = None;
        let mut files = self.rotated_vault_backups()?;
        if let Some(newest) = files.last()
            && let Ok(bytes) = read_bounded_file(newest, MAX_VAULT_FILE_BYTES)
            && let Ok(saved) = self.parse_vault(&bytes)
            && comparable(saved)? == comparable(vf.clone())?
        {
            fs::OpenOptions::new()
                .write(true)
                .open(newest)?
                .set_modified(SystemTime::now())?;
            return Ok(newest.clone());
        }
        let stamp = Timestamp::now().strftime("%Y%m%d-%H%M%S%.3f");
        let dest = self
            .vault_backups_dir()
            .join(format!("{BACKUP_PREFIX}{stamp}{BACKUP_SUFFIX}"));
        write_private(&dest, &serde_json::to_vec_pretty(&vf)?, false)?;
        files.push(dest.clone());
        if retain > 0 {
            for old in files.iter().take(files.len().saturating_sub(retain)) {
                fs::remove_file(old)?;
            }
        }
        Ok(dest)
    }

    /// Runs the daily backup when a vault exists and the last one is a day old.
    pub fn back_up_vault_if_due(&self, retain: usize) -> Result<Option<PathBuf>, LibraryError> {
        if !self.vault_exists() {
            return Ok(None);
        }
        if let Some(newest) = self.rotated_vault_backups()?.last()
            && let Ok(age) = SystemTime::now().duration_since(fs::metadata(newest)?.modified()?)
            && age < AUTOMATIC_BACKUP_INTERVAL
        {
            return Ok(None);
        }
        self.create_rotated_vault_backup(retain).map(Some)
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

/// Vault content without the authenticator attempt counters, which change on
/// unlock and are reset by a restore.
fn comparable(mut vf: VaultFile) -> Result<serde_json::Value, LibraryError> {
    vf.totp_state = TotpRateLimitState::default();
    Ok(serde_json::to_value(vf)?)
}
