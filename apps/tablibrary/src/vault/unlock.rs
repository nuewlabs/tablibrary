// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Creating, unlocking, and re-keying the vault, including TOTP and quick unlock.

use crate::model::LibraryError;
use crate::presence::PRESENCE_NAME;
use crate::storage::now_iso_utc;
use data_encoding::{BASE32_NOPAD, BASE64URL_NOPAD};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
use uuid::Uuid;
use zeroize::Zeroizing;

use super::{
    CredentialStore, KdfParams, QUICK_UNLOCK_MAX_AGE_SECONDS, QuickUnlockEnvelope, TOTP_DIGITS,
    TOTP_LOCKOUT_SECONDS, TOTP_MAX_FAILURES, TOTP_MAX_SKEW_STEPS, TOTP_PERIOD_SECONDS,
    TotpAlgorithm, TotpRateLimitState, TotpSecretConfig, VAULT_FORMAT_VERSION, VaultFile,
    VaultSession, decode_salt, decrypt_aead, derive_hkdf_subkey, derive_passphrase_kek,
    encrypt_aead, fill_random, format_recovery_key, now_unix_seconds, parse_recovery_key,
    quick_unlock_aad, quick_unlock_needs_passphrase, totp_code_at, unwrap_root_with_passphrase,
    validate_passphrase,
};

impl CredentialStore {
    /// Checks the master passphrase without unlocking, renewing quick unlock,
    /// or touching the one-time code gate.
    pub fn verify_passphrase(&self, passphrase: &str) -> Result<(), LibraryError> {
        let vf = self.read_vault_file()?;
        let salt = decode_salt(&vf.salt)?;
        unwrap_root_with_passphrase(&vf, &salt, passphrase).map(drop)
    }

    /// Initializes a new encrypted vault, returning the one-time offline recovery key.
    pub fn init_vault(
        &self,
        passphrase: &str,
        kdf: KdfParams,
    ) -> Result<(String, VaultSession), LibraryError> {
        let _lock = self.lock_writes()?;
        if self.vault_exists() {
            return Err(LibraryError::Conflict("Local vault already exists.".into()));
        }
        validate_passphrase(passphrase)?;
        kdf.validate(self.allow_test_kdf)?;

        let vault_id = Uuid::new_v4().to_string();
        let mut salt = [0u8; 16];
        fill_random(&mut salt)?;
        let mut root_key = Zeroizing::new([0u8; 32]);
        fill_random(&mut *root_key)?;
        let mut recovery_raw = Zeroizing::new([0u8; 32]);
        fill_random(&mut *recovery_raw)?;
        let recovery_key = format_recovery_key(&recovery_raw);

        let pass_kek = derive_passphrase_kek(passphrase, &salt, kdf)?;
        let pass_aad =
            format!("tablibrary:vault:v{VAULT_FORMAT_VERSION}:{vault_id}:wrap:passphrase");
        let passphrase_envelope = encrypt_aead(&pass_kek, &*root_key, pass_aad.as_bytes())?;

        let rec_kek = derive_hkdf_subkey(
            &*recovery_raw,
            &salt,
            format!("tablibrary:vault:v{VAULT_FORMAT_VERSION}:{vault_id}:recovery-kek").as_bytes(),
        )?;
        let rec_aad = format!("tablibrary:vault:v{VAULT_FORMAT_VERSION}:{vault_id}:wrap:recovery");
        let recovery_envelope = encrypt_aead(&rec_kek, &*root_key, rec_aad.as_bytes())?;

        let settings = self.settings_locked()?;
        let vf = VaultFile {
            version: VAULT_FORMAT_VERSION,
            vault_id: vault_id.clone(),
            salt: BASE64URL_NOPAD.encode(&salt),
            kdf,
            passphrase_envelope,
            recovery_envelope,
            entries: Vec::new(),
            bindings: Vec::new(),
            deleted: Vec::new(),
            totp_envelope: None,
            totp_state: TotpRateLimitState::default(),
            user_presence_unlock: false,
            quick_unlock: None,
            page_counts: BTreeMap::new(),
            page_links_revision: None,
            library_instance_id: Some(settings.library_instance_id),
            session_epoch: None,
            updated_at: now_iso_utc(),
        };
        self.write_vault_file(&vf)?;
        let session = VaultSession::open(
            Arc::clone(&self.session_monitor),
            &vf,
            salt,
            root_key,
            Duration::from_secs(settings.idle_lock_seconds),
        );
        Ok((recovery_key, session))
    }

    /// Unlocks the vault using the master passphrase (and TOTP code when configured).
    pub fn unlock_with_passphrase(
        &self,
        passphrase: &str,
        totp_code: Option<&str>,
    ) -> Result<VaultSession, LibraryError> {
        self.unlock_with_passphrase_at(passphrase, totp_code, now_unix_seconds())
    }

    pub fn unlock_with_passphrase_at(
        &self,
        passphrase: &str,
        totp_code: Option<&str>,
        now_epoch: u64,
    ) -> Result<VaultSession, LibraryError> {
        let _lock = self.lock_writes()?;
        let mut vf = self.read_vault_file()?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = unwrap_root_with_passphrase(&vf, &salt, passphrase)?;

        if let Some(cfg) = self.decrypt_totp_with(&vf, &root_key, &salt)? {
            self.verify_totp_gate(&mut vf, &cfg, totp_code, now_epoch)?;
        }
        self.renew_quick_unlock(&mut vf, &root_key, now_epoch);
        self.open_session(&vf, salt, root_key)
    }

    /// Unlocks with the passphrase, then an OS user-presence approval in place
    /// of the TOTP code. `approve` runs only after the passphrase is verified.
    pub fn unlock_with_passphrase_and_presence(
        &self,
        passphrase: &str,
        approve: impl FnOnce() -> Result<(), LibraryError>,
    ) -> Result<VaultSession, LibraryError> {
        self.unlock_with_passphrase_and_presence_at(passphrase, approve, now_unix_seconds())
    }

    pub fn unlock_with_passphrase_and_presence_at(
        &self,
        passphrase: &str,
        approve: impl FnOnce() -> Result<(), LibraryError>,
        now_epoch: u64,
    ) -> Result<VaultSession, LibraryError> {
        let vf = self.read_vault_file()?;
        if vf.totp_envelope.is_none() || !vf.user_presence_unlock {
            return Err(LibraryError::Validation(format!(
                "{PRESENCE_NAME} approval is not turned on for this vault."
            )));
        }
        if let Some(until) = vf.totp_state.locked_until_epoch
            && now_epoch < until
        {
            return Err(LibraryError::Validation(
                "Additional unlock verification is temporarily rate-limited. Try again later."
                    .into(),
            ));
        }
        let salt = decode_salt(&vf.salt)?;
        let root_key = unwrap_root_with_passphrase(&vf, &salt, passphrase)?;
        approve()?;
        let _lock = self.lock_writes()?;
        let mut current = self.read_vault_file()?;
        if current.vault_id != vf.vault_id
            || current.session_epoch != vf.session_epoch
            || current.salt != vf.salt
            || !current.user_presence_unlock
            || current.totp_envelope != vf.totp_envelope
            || current
                .totp_state
                .locked_until_epoch
                .is_some_and(|until| now_epoch < until)
        {
            return Err(LibraryError::Conflict(
                "Vault unlock settings changed. Try again.".into(),
            ));
        }
        self.renew_quick_unlock(&mut current, &root_key, now_epoch);
        self.open_session(&current, salt, root_key)
    }

    /// Unlocks with Touch ID or Apple Watch alone while the quick-unlock
    /// window from the last passphrase unlock is open. `approve` runs before
    /// the Keychain key is read.
    pub fn unlock_with_quick_unlock(
        &self,
        approve: impl FnOnce() -> Result<(), LibraryError>,
    ) -> Result<VaultSession, LibraryError> {
        self.unlock_with_quick_unlock_at(approve, now_unix_seconds())
    }

    pub fn unlock_with_quick_unlock_at(
        &self,
        approve: impl FnOnce() -> Result<(), LibraryError>,
        now_epoch: u64,
    ) -> Result<VaultSession, LibraryError> {
        let vf = self.read_vault_file()?;
        if !vf.user_presence_unlock {
            return Err(LibraryError::Validation(format!(
                "{PRESENCE_NAME} unlock is not turned on for this vault."
            )));
        }
        let Some(envelope) = vf
            .quick_unlock
            .as_ref()
            .filter(|env| now_epoch < env.expires_epoch)
        else {
            if let Some(expired) = vf.quick_unlock.as_ref() {
                let _lock = self.lock_writes()?;
                let mut current = self.read_vault_file()?;
                if current.vault_id == vf.vault_id
                    && current.session_epoch == vf.session_epoch
                    && current.quick_unlock.as_ref() == Some(expired)
                {
                    self.clear_quick_unlock(&mut current)?;
                }
            }
            return Err(quick_unlock_needs_passphrase());
        };
        let started = Instant::now();
        approve()?;
        let _lock = self.lock_writes()?;
        let mut current = self.read_vault_file()?;
        if current.vault_id != vf.vault_id
            || current.session_epoch != vf.session_epoch
            || current.salt != vf.salt
            || !current.user_presence_unlock
            || current.quick_unlock.as_ref() != Some(envelope)
            || now_epoch.saturating_add(started.elapsed().as_secs()) >= envelope.expires_epoch
        {
            return Err(quick_unlock_needs_passphrase());
        }
        let root_key = self
            .quick_unlock_keys
            .get(envelope.key_id.as_deref().unwrap_or(&vf.vault_id))
            .and_then(|qk| {
                let aad = quick_unlock_aad(&vf.vault_id, envelope.expires_epoch);
                decrypt_aead(&qk, &envelope.wrapped_root, aad.as_bytes()).ok()
            })
            .filter(|root| root.len() == 32)
            .map(|root| {
                let mut key = Zeroizing::new([0u8; 32]);
                key.copy_from_slice(&root);
                key
            });
        let Some(root_key) = root_key else {
            self.clear_quick_unlock(&mut current)?;
            return Err(quick_unlock_needs_passphrase());
        };
        let salt = decode_salt(&vf.salt)?;
        self.open_session(&current, salt, root_key)
    }

    /// Seconds since the Unix epoch until which Touch ID alone can unlock.
    pub fn quick_unlock_expires_at(&self) -> Option<u64> {
        if !self.vault_exists() {
            return None;
        }
        let vf = self.read_vault_file().ok()?;
        if !vf.user_presence_unlock {
            return None;
        }
        vf.quick_unlock
            .map(|env| env.expires_epoch)
            .filter(|exp| now_unix_seconds() < *exp)
    }

    /// Starts a new quick-unlock window after a passphrase unlock. Keychain
    /// failures leave quick unlock off rather than blocking the unlock.
    fn renew_quick_unlock(&self, vf: &mut VaultFile, root_key: &[u8; 32], now_epoch: u64) {
        if !vf.user_presence_unlock {
            return;
        }
        if let Err(err) = self.commit_quick_unlock(vf, root_key, now_epoch) {
            eprintln!("tablibrary: {PRESENCE_NAME} unlock renewal failed: {err}");
        }
    }

    fn commit_quick_unlock(
        &self,
        vf: &mut VaultFile,
        root_key: &[u8; 32],
        now_epoch: u64,
    ) -> Result<(), LibraryError> {
        let mut qk = Zeroizing::new([0u8; 32]);
        fill_random(&mut *qk)?;
        let expires_epoch = now_epoch + QUICK_UNLOCK_MAX_AGE_SECONDS;
        let aad = quick_unlock_aad(&vf.vault_id, expires_epoch);
        let wrapped_root = encrypt_aead(&qk, root_key, aad.as_bytes())?;
        let key_id = Uuid::new_v4().to_string();
        self.quick_unlock_keys.put(&key_id, &qk)?;
        let previous = vf.quick_unlock.replace(QuickUnlockEnvelope {
            expires_epoch,
            wrapped_root,
            key_id: Some(key_id.clone()),
        });
        vf.updated_at = now_iso_utc();
        if let Err(err) = self.write_vault_file(vf) {
            self.quick_unlock_keys.delete(&key_id);
            vf.quick_unlock = previous;
            return Err(err);
        }
        self.delete_quick_unlock_key(&vf.vault_id, previous.as_ref());
        Ok(())
    }

    pub(super) fn delete_quick_unlock_key(
        &self,
        vault_id: &str,
        envelope: Option<&QuickUnlockEnvelope>,
    ) {
        if let Some(envelope) = envelope {
            self.quick_unlock_keys
                .delete(envelope.key_id.as_deref().unwrap_or(vault_id));
        }
    }

    fn clear_quick_unlock(&self, vf: &mut VaultFile) -> Result<(), LibraryError> {
        let previous = vf.quick_unlock.take();
        vf.updated_at = now_iso_utc();
        self.write_vault_file(vf)?;
        self.delete_quick_unlock_key(&vf.vault_id, previous.as_ref());
        Ok(())
    }

    fn open_session(
        &self,
        vf: &VaultFile,
        salt: [u8; 16],
        root_key: Zeroizing<[u8; 32]>,
    ) -> Result<VaultSession, LibraryError> {
        let settings = self.settings_locked()?;
        if let Err(err) =
            self.repair_page_links(vf, &root_key, &salt, &settings.library_instance_id)
        {
            eprintln!("tablibrary: could not repair vault page summaries: {err}");
        }
        if let Err(err) = self.purge_expired_locked(&root_key, &salt, now_unix_seconds()) {
            eprintln!("tablibrary: could not erase expired deleted entries: {err}");
        }
        Ok(VaultSession::open(
            Arc::clone(&self.session_monitor),
            vf,
            salt,
            root_key,
            Duration::from_secs(settings.idle_lock_seconds),
        ))
    }

    fn verify_totp_gate(
        &self,
        vf: &mut VaultFile,
        cfg: &TotpSecretConfig,
        totp_code: Option<&str>,
        now_epoch: u64,
    ) -> Result<(), LibraryError> {
        if let Some(until) = vf.totp_state.locked_until_epoch
            && now_epoch < until
        {
            return Err(LibraryError::Validation(
                "Additional unlock verification is temporarily rate-limited. Try again later."
                    .into(),
            ));
        }
        let supplied = totp_code
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                LibraryError::Validation(
                    "Additional unlock verification code (6-digit TOTP) is required.".into(),
                )
            })?;

        let secret = cfg.validated_secret()?;

        let base_step = now_epoch / cfg.period;
        let mut matched_step: Option<u64> = None;
        for delta in -TOTP_MAX_SKEW_STEPS..=TOTP_MAX_SKEW_STEPS {
            let Some(step) = base_step.checked_add_signed(delta) else {
                continue;
            };
            let expected = totp_code_at(
                &secret,
                step * cfg.period,
                cfg.period,
                cfg.digits,
                TotpAlgorithm::Sha1,
            )?;
            if bool::from(supplied.as_bytes().ct_eq(expected.as_bytes())) {
                matched_step = Some(step);
                break;
            }
        }

        if let Some(step) = matched_step {
            if vf
                .totp_state
                .last_accepted_step
                .is_some_and(|prev| step <= prev)
            {
                return Err(LibraryError::Validation(
                    "That authenticator code was already used. Wait for the next code.".into(),
                ));
            }
            vf.totp_state.last_accepted_step = Some(step);
            vf.totp_state.failed_attempts = 0;
            vf.totp_state.locked_until_epoch = None;
            vf.updated_at = now_iso_utc();
            self.write_vault_file(vf)?;
            return Ok(());
        }

        vf.totp_state.failed_attempts = vf.totp_state.failed_attempts.saturating_add(1);
        if vf.totp_state.failed_attempts >= TOTP_MAX_FAILURES {
            vf.totp_state.locked_until_epoch = Some(now_epoch + TOTP_LOCKOUT_SECONDS);
        }
        vf.updated_at = now_iso_utc();
        self.write_vault_file(vf)?;
        Err(LibraryError::Validation(
            "Invalid authenticator verification code.".into(),
        ))
    }

    /// Unlocks the vault with the offline recovery key (bypasses passphrase & local TOTP).
    pub fn unlock_with_recovery_key(
        &self,
        recovery_key: &str,
    ) -> Result<VaultSession, LibraryError> {
        let _lock = self.lock_writes()?;
        let vf = self.read_vault_file()?;
        let salt = decode_salt(&vf.salt)?;
        let recovery_raw = parse_recovery_key(recovery_key)?;
        let rec_kek = derive_hkdf_subkey(
            &*recovery_raw,
            &salt,
            format!(
                "tablibrary:vault:v{VAULT_FORMAT_VERSION}:{}:recovery-kek",
                vf.vault_id
            )
            .as_bytes(),
        )?;
        let aad = format!(
            "tablibrary:vault:v{VAULT_FORMAT_VERSION}:{}:wrap:recovery",
            vf.vault_id
        );
        let root_vec = decrypt_aead(&rec_kek, &vf.recovery_envelope, aad.as_bytes())?;
        if root_vec.len() != 32 {
            return Err(LibraryError::Validation("Corrupt root key length.".into()));
        }
        let mut root_key = Zeroizing::new([0u8; 32]);
        root_key.copy_from_slice(&root_vec);
        self.open_session(&vf, salt, root_key)
    }

    /// Changes the master passphrase by atomically rewrapping the root key under a fresh salt.
    pub fn change_passphrase(
        &self,
        session: &mut VaultSession,
        new_passphrase: &str,
        new_kdf: KdfParams,
    ) -> Result<String, LibraryError> {
        validate_passphrase(new_passphrase)?;
        new_kdf.validate(self.allow_test_kdf)?;
        let _lock = self.lock_writes()?;
        let mut vf = self.read_session_vault(session)?;
        let root_key = session.root_key_copy()?;
        let old_salt = decode_salt(&vf.salt)?;
        let entries = self.decrypt_entries_with(&vf, &root_key, &old_salt)?;
        let bindings = self.decrypt_bindings_with(&vf, &root_key, &old_salt)?;
        let deleted = self.decrypt_deleted_with(&vf, &root_key, &old_salt)?;
        let old_totp = self.decrypt_totp_with(&vf, &root_key, &old_salt)?;

        let mut new_salt = [0u8; 16];
        fill_random(&mut new_salt)?;
        let mut recovery_raw = Zeroizing::new([0u8; 32]);
        fill_random(&mut *recovery_raw)?;
        let recovery_key = format_recovery_key(&recovery_raw);

        let pass_kek = derive_passphrase_kek(new_passphrase, &new_salt, new_kdf)?;
        let pass_aad = format!(
            "tablibrary:vault:v{VAULT_FORMAT_VERSION}:{}:wrap:passphrase",
            vf.vault_id
        );
        vf.passphrase_envelope = encrypt_aead(&pass_kek, &*root_key, pass_aad.as_bytes())?;

        let rec_kek = derive_hkdf_subkey(
            &*recovery_raw,
            &new_salt,
            format!(
                "tablibrary:vault:v{VAULT_FORMAT_VERSION}:{}:recovery-kek",
                vf.vault_id
            )
            .as_bytes(),
        )?;
        let rec_aad = format!(
            "tablibrary:vault:v{VAULT_FORMAT_VERSION}:{}:wrap:recovery",
            vf.vault_id
        );
        vf.recovery_envelope = encrypt_aead(&rec_kek, &*root_key, rec_aad.as_bytes())?;
        vf.salt = BASE64URL_NOPAD.encode(&new_salt);
        vf.kdf = new_kdf;

        // Re-encrypt records under new salt-derived subkeys.
        vf.entries = self.encrypt_entries_with(&vf.vault_id, &root_key, &new_salt, &entries)?;
        vf.bindings = self.encrypt_bindings_with(&vf.vault_id, &root_key, &new_salt, &bindings)?;
        vf.deleted = self.encrypt_deleted_with(&vf.vault_id, &root_key, &new_salt, &deleted)?;
        vf.totp_envelope = match old_totp {
            Some(cfg) => Some(self.encrypt_totp_with(&vf.vault_id, &root_key, &new_salt, &cfg)?),
            None => None,
        };
        vf.updated_at = now_iso_utc();
        self.clear_quick_unlock(&mut vf)?;
        session.update_salt(new_salt);
        Ok(recovery_key)
    }

    pub fn enable_totp(
        &self,
        session: &mut VaultSession,
        secret_b32: &str,
        confirm_code: &str,
        now_epoch: u64,
    ) -> Result<(), LibraryError> {
        let secret = BASE32_NOPAD
            .decode(secret_b32.trim().to_ascii_uppercase().as_bytes())
            .map_err(|_| LibraryError::Validation("Invalid base32 TOTP secret.".into()))?;
        if secret.len() < 16 {
            return Err(LibraryError::Validation(
                "TOTP secret must be at least 128 bits.".into(),
            ));
        }
        let expected = totp_code_at(
            &secret,
            now_epoch,
            TOTP_PERIOD_SECONDS,
            TOTP_DIGITS,
            TotpAlgorithm::Sha1,
        )?;
        if !bool::from(confirm_code.trim().as_bytes().ct_eq(expected.as_bytes())) {
            return Err(LibraryError::Validation(
                "Confirmation code did not match. Check device clock and retry.".into(),
            ));
        }
        let _lock = self.lock_writes()?;
        let mut vf = self.read_session_vault(session)?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = session.root_key_copy()?;
        let cfg = TotpSecretConfig {
            secret_b32: secret_b32.trim().to_ascii_uppercase(),
            digits: TOTP_DIGITS,
            period: TOTP_PERIOD_SECONDS,
            algorithm: "SHA1".into(),
        };
        vf.totp_envelope = Some(self.encrypt_totp_with(&vf.vault_id, &root_key, &salt, &cfg)?);
        vf.totp_state = TotpRateLimitState {
            last_accepted_step: Some(now_epoch / TOTP_PERIOD_SECONDS),
            failed_attempts: 0,
            locked_until_epoch: None,
        };
        vf.updated_at = now_iso_utc();
        self.write_vault_file(&vf)
    }

    pub fn disable_totp(&self, session: &mut VaultSession) -> Result<(), LibraryError> {
        let _lock = self.lock_writes()?;
        let mut vf = self.read_session_vault(session)?;
        vf.totp_envelope = None;
        vf.totp_state = TotpRateLimitState::default();
        vf.updated_at = now_iso_utc();
        self.write_vault_file(&vf)
    }

    /// Turns on Touch ID / Apple Watch unlock and starts the first
    /// quick-unlock window. Requires an unlocked session and a fresh approval.
    pub fn enable_user_presence_unlock(
        &self,
        session: &mut VaultSession,
        approve: impl FnOnce() -> Result<(), LibraryError>,
    ) -> Result<(), LibraryError> {
        self.enable_user_presence_unlock_at(session, approve, now_unix_seconds())
    }

    pub fn enable_user_presence_unlock_at(
        &self,
        session: &mut VaultSession,
        approve: impl FnOnce() -> Result<(), LibraryError>,
        now_epoch: u64,
    ) -> Result<(), LibraryError> {
        session.ensure_active()?;
        approve()?;
        let _lock = self.lock_writes()?;
        let mut vf = self.read_session_vault(session)?;
        let root_key = session.root_key_copy()?;
        vf.user_presence_unlock = true;
        self.commit_quick_unlock(&mut vf, &root_key, now_epoch)
    }

    pub fn disable_user_presence_unlock(
        &self,
        session: &mut VaultSession,
    ) -> Result<(), LibraryError> {
        let _lock = self.lock_writes()?;
        let mut vf = self.read_session_vault(session)?;
        vf.user_presence_unlock = false;
        self.clear_quick_unlock(&mut vf)
    }

    pub fn has_user_presence_unlock(&self) -> Result<bool, LibraryError> {
        if !self.vault_exists() {
            return Ok(false);
        }
        let vf = self.read_vault_file()?;
        Ok(vf.user_presence_unlock)
    }

    pub fn has_totp_enabled(&self) -> Result<bool, LibraryError> {
        if !self.vault_exists() {
            return Ok(false);
        }
        Ok(self.read_vault_file()?.totp_envelope.is_some())
    }
}
