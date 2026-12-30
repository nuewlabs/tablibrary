// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Settings, entries, links, pairings, and the encrypted vault file format.

use crate::model::LibraryError;
use data_encoding::BASE32_NOPAD;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use super::{
    DEFAULT_IDLE_LOCK_SECONDS, DEFAULT_KDF_ITERATIONS, DEFAULT_KDF_MEMORY_KIB,
    DEFAULT_KDF_PARALLELISM, DEFAULT_PASSWORD_LENGTH, MAX_KDF_ITERATIONS, MAX_KDF_MEMORY_KIB,
    MAX_KDF_PARALLELISM, MIN_KDF_ITERATIONS, MIN_KDF_MEMORY_KIB, MIN_KDF_PARALLELISM,
    PreviousPassword, TOTP_DIGITS, TOTP_PERIOD_SECONDS,
};

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum CredentialProvider {
    #[default]
    BuiltIn,
    External,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ExternalManager {
    #[default]
    Keepassxc,
    #[serde(rename = "1password")]
    OnePassword,
    Bitwarden,
    Custom,
}

impl ExternalManager {
    pub fn display_name(self) -> &'static str {
        match self {
            ExternalManager::Keepassxc => "KeePassXC",
            ExternalManager::OnePassword => "1Password",
            ExternalManager::Bitwarden => "Bitwarden",
            ExternalManager::Custom => "Password Manager",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialSettings {
    pub provider: CredentialProvider,
    pub external_manager: ExternalManager,
    pub library_instance_id: String,
    #[serde(default = "default_idle_lock_seconds")]
    pub idle_lock_seconds: u64,
    #[serde(default = "default_clipboard_clear_seconds")]
    pub clipboard_clear_seconds: u64,
    /// Libraries whose pages an AI agent may ask to sign in to; empty turns
    /// agent sign-in off.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub agent_sign_in_workspaces: Vec<String>,
    /// Allows the on-demand breach check, the vault's only request off this
    /// computer. Off until turned on in Vault settings.
    #[serde(default)]
    pub breach_check_enabled: bool,
}

fn default_idle_lock_seconds() -> u64 {
    DEFAULT_IDLE_LOCK_SECONDS
}

fn default_clipboard_clear_seconds() -> u64 {
    crate::clipboard::DEFAULT_CLEAR_SECONDS
}

impl CredentialSettings {
    pub fn new_default() -> Self {
        Self {
            provider: CredentialProvider::BuiltIn,
            external_manager: ExternalManager::Keepassxc,
            library_instance_id: Uuid::new_v4().to_string(),
            idle_lock_seconds: DEFAULT_IDLE_LOCK_SECONDS,
            clipboard_clear_seconds: crate::clipboard::DEFAULT_CLEAR_SECONDS,
            agent_sign_in_workspaces: Vec::new(),
            breach_check_enabled: false,
        }
    }

    /// Clear delay for copied secrets, kept within the supported range even
    /// if the settings file was edited by hand.
    pub fn clipboard_clear_after(&self) -> std::time::Duration {
        let range = crate::clipboard::CLEAR_SECONDS_RANGE;
        std::time::Duration::from_secs(
            self.clipboard_clear_seconds
                .clamp(*range.start(), *range.end()),
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum EntryKind {
    Login,
    Sso,
    SensitiveNote,
    ApiToken,
    SshKey,
}

impl EntryKind {
    /// API tokens and SSH keys: handed to a command by `tablibrary run`,
    /// never filled into web pages.
    pub fn is_developer_secret(&self) -> bool {
        matches!(self, EntryKind::ApiToken | EntryKind::SshKey)
    }
}

/// Non-secret page summary used only to show generic row/tab counts while locked.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PageCredentialCount {
    pub login_count: usize,
    pub has_sensitive_note: bool,
    #[serde(default)]
    pub secret_count: usize,
}

/// Non-secret local dashboard card summary for a vault entry linked to a page.
/// Stored device-locally outside `tablibrary.vault` and `tablibrary.db`; never holds
/// passwords, usernames, TOTP secrets, or sensitive note bodies.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PageLinkedSummary {
    pub entry_id: String,
    pub label: String,
    pub kind: EntryKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_url: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub approved_origins: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub match_path_prefix: Option<String>,
    #[serde(default)]
    pub preferred: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct VaultPageLinksFile {
    pub(super) version: u32,
    pub(super) library_instance_id: String,
    #[serde(default)]
    pub(super) revision: Option<String>,
    #[serde(default)]
    pub(super) pages: BTreeMap<String, Vec<PageLinkedSummary>>,
}

/// Path A (Existing Password Manager) local association — never holds passwords or tokens.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalLink {
    pub id: String,
    pub library_instance_id: String,
    pub page_id: String,
    pub kind: EntryKind,
    pub manager: ExternalManager,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approved_origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manager_item_uri: Option<String>,
    #[serde(default)]
    pub preferred: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExternalLinksFile {
    pub(super) version: u32,
    pub(super) links: Vec<ExternalLink>,
}

/// Device-local revocable extension/client pairing (excluded from portable vault backups).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientPairing {
    pub id: String,
    pub label: String,
    pub extension_id: String,
    pub browser_profile: String,
    pub token_sha256: String,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PairingsFile {
    pub(super) version: u32,
    pub(super) pairings: Vec<ClientPairing>,
}

/// Argon2id parameters stored in the vault header.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KdfParams {
    pub memory_kib: u32,
    pub iterations: u32,
    pub parallelism: u32,
}

impl Default for KdfParams {
    fn default() -> Self {
        Self {
            memory_kib: DEFAULT_KDF_MEMORY_KIB,
            iterations: DEFAULT_KDF_ITERATIONS,
            parallelism: DEFAULT_KDF_PARALLELISM,
        }
    }
}

impl KdfParams {
    pub fn validate(&self, allow_test_floor: bool) -> Result<(), LibraryError> {
        let min_mem = if allow_test_floor {
            1024
        } else {
            MIN_KDF_MEMORY_KIB
        };
        let min_iter = if allow_test_floor {
            1
        } else {
            MIN_KDF_ITERATIONS
        };
        if self.memory_kib < min_mem || self.memory_kib > MAX_KDF_MEMORY_KIB {
            return Err(LibraryError::Validation(format!(
                "Vault KDF memory must be between {min_mem} and {MAX_KDF_MEMORY_KIB} KiB."
            )));
        }
        if self.iterations < min_iter || self.iterations > MAX_KDF_ITERATIONS {
            return Err(LibraryError::Validation(format!(
                "Vault KDF iterations must be between {min_iter} and {MAX_KDF_ITERATIONS}."
            )));
        }
        if self.parallelism < MIN_KDF_PARALLELISM || self.parallelism > MAX_KDF_PARALLELISM {
            return Err(LibraryError::Validation(format!(
                "Vault KDF parallelism must be between {MIN_KDF_PARALLELISM} and {MAX_KDF_PARALLELISM}."
            )));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct EncryptedBlob {
    pub(super) nonce: String,
    pub(super) ciphertext: String,
}

/// Root key wrapped by a random key held in the Keychain. The expiry is bound
/// into the AEAD associated data, so editing it breaks decryption.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct QuickUnlockEnvelope {
    pub(super) expires_epoch: u64,
    pub(super) wrapped_root: EncryptedBlob,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) key_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct EncryptedRecord {
    pub(super) id: String,
    pub(super) nonce: String,
    pub(super) ciphertext: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TotpRateLimitState {
    #[serde(default)]
    pub(super) last_accepted_step: Option<u64>,
    #[serde(default)]
    pub(super) failed_attempts: u32,
    #[serde(default)]
    pub(super) locked_until_epoch: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct VaultFile {
    pub(super) version: u32,
    pub(super) vault_id: String,
    pub(super) salt: String,
    pub(super) kdf: KdfParams,
    pub(super) passphrase_envelope: EncryptedBlob,
    pub(super) recovery_envelope: EncryptedBlob,
    #[serde(default)]
    pub(super) entries: Vec<EncryptedRecord>,
    #[serde(default)]
    pub(super) bindings: Vec<EncryptedRecord>,
    /// Recently deleted entries with their page links.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) deleted: Vec<EncryptedRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) totp_envelope: Option<EncryptedBlob>,
    #[serde(default)]
    pub(super) totp_state: TotpRateLimitState,
    /// Opt-in Touch ID / Apple Watch: quick unlock, and a stand-in for the
    /// TOTP code after the passphrase.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(super) user_presence_unlock: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) quick_unlock: Option<QuickUnlockEnvelope>,
    /// Non-secret page counts only (no usernames, titles, or origins).
    #[serde(default)]
    pub(super) page_counts: BTreeMap<String, PageCredentialCount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) page_links_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) library_instance_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) session_epoch: Option<String>,
    pub(super) updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CredentialEntry {
    pub id: String,
    pub kind: EntryKind,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_password: Option<String>,
    /// Passwords this login used before, newest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub previous_passwords: Vec<PreviousPassword>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_url: Option<String>,
    #[serde(default)]
    pub approved_origins: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub match_path_prefix: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tenant_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secure_note: Option<String>,
    /// One-time code secret as a canonical `otpauth://totp/` URI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub totp: Option<String>,
    /// The API token or SSH private key of a developer secret.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl Drop for CredentialEntry {
    fn drop(&mut self) {
        if let Some(ref mut p) = self.password {
            p.zeroize();
        }
        if let Some(ref mut p) = self.pending_password {
            p.zeroize();
        }
        if let Some(ref mut n) = self.secure_note {
            n.zeroize();
        }
        if let Some(ref mut t) = self.totp {
            t.zeroize();
        }
        if let Some(ref mut s) = self.secret {
            s.zeroize();
        }
    }
}

/// A client's request to create or update a vault entry. When updating, a
/// field the request omits keeps its stored value and an explicit `null`
/// clears it, so an editor that does not show a field never erases it.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryUpsert {
    #[serde(default)]
    pub id: String,
    pub kind: Option<EntryKind>,
    pub label: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub username: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub password: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub pending_password: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub login_url: Option<Option<String>>,
    pub approved_origins: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present")]
    pub match_path_prefix: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub tenant_hint: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub secure_note: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub totp: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub secret: Option<Option<String>>,
}

/// Marks a field as sent, keeping `null` apart from an omitted field.
fn present<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

impl EntryUpsert {
    /// The entry to store: these changes applied over `stored`, if any.
    /// Timestamps and origin normalization are left to the caller.
    pub(super) fn apply_to(
        mut self,
        stored: Option<&CredentialEntry>,
    ) -> Result<CredentialEntry, LibraryError> {
        fn merged(change: &mut Option<Option<String>>, stored: Option<&String>) -> Option<String> {
            match change.take() {
                Some(value) => value,
                None => stored.cloned(),
            }
        }
        let kind = match (self.kind.take(), stored) {
            (Some(kind), _) => kind,
            (None, Some(stored)) => stored.kind.clone(),
            (None, None) => {
                return Err(LibraryError::Validation(
                    "Vault entry kind is required.".into(),
                ));
            }
        };
        Ok(CredentialEntry {
            id: std::mem::take(&mut self.id),
            kind,
            label: self
                .label
                .take()
                .or_else(|| stored.map(|s| s.label.clone()))
                .unwrap_or_default(),
            username: merged(&mut self.username, stored.and_then(|s| s.username.as_ref())),
            password: merged(&mut self.password, stored.and_then(|s| s.password.as_ref())),
            pending_password: merged(
                &mut self.pending_password,
                stored.and_then(|s| s.pending_password.as_ref()),
            ),
            previous_passwords: stored
                .map(|s| s.previous_passwords.clone())
                .unwrap_or_default(),
            login_url: merged(
                &mut self.login_url,
                stored.and_then(|s| s.login_url.as_ref()),
            ),
            approved_origins: self
                .approved_origins
                .take()
                .or_else(|| stored.map(|s| s.approved_origins.clone()))
                .unwrap_or_default(),
            match_path_prefix: merged(
                &mut self.match_path_prefix,
                stored.and_then(|s| s.match_path_prefix.as_ref()),
            ),
            tenant_hint: merged(
                &mut self.tenant_hint,
                stored.and_then(|s| s.tenant_hint.as_ref()),
            ),
            secure_note: merged(
                &mut self.secure_note,
                stored.and_then(|s| s.secure_note.as_ref()),
            ),
            totp: merged(&mut self.totp, stored.and_then(|s| s.totp.as_ref())),
            secret: merged(&mut self.secret, stored.and_then(|s| s.secret.as_ref())),
            created_at: stored.map(|s| s.created_at.clone()).unwrap_or_default(),
            updated_at: String::new(),
        })
    }
}

/// Replaces every field a client can set, as when creating a complete entry.
impl From<CredentialEntry> for EntryUpsert {
    fn from(mut entry: CredentialEntry) -> Self {
        Self {
            id: std::mem::take(&mut entry.id),
            kind: Some(entry.kind.clone()),
            label: Some(std::mem::take(&mut entry.label)),
            username: Some(entry.username.take()),
            password: Some(entry.password.take()),
            pending_password: Some(entry.pending_password.take()),
            login_url: Some(entry.login_url.take()),
            approved_origins: Some(std::mem::take(&mut entry.approved_origins)),
            match_path_prefix: Some(entry.match_path_prefix.take()),
            tenant_hint: Some(entry.tenant_hint.take()),
            secure_note: Some(entry.secure_note.take()),
            totp: Some(entry.totp.take()),
            secret: Some(entry.secret.take()),
        }
    }
}

impl Drop for EntryUpsert {
    fn drop(&mut self) {
        for secret in [
            &mut self.password,
            &mut self.pending_password,
            &mut self.secure_note,
            &mut self.totp,
            &mut self.secret,
        ] {
            if let Some(Some(value)) = secret {
                value.zeroize();
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PageBinding {
    pub id: String,
    pub library_instance_id: String,
    pub page_id: String,
    pub entry_id: String,
    #[serde(default)]
    pub preferred: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TotpSecretConfig {
    pub(super) secret_b32: String,
    pub(super) digits: u32,
    pub(super) period: u64,
    pub(super) algorithm: String,
}

impl TotpSecretConfig {
    pub(super) fn validated_secret(&self) -> Result<Zeroizing<Vec<u8>>, LibraryError> {
        let secret = Zeroizing::new(
            BASE32_NOPAD
                .decode(self.secret_b32.as_bytes())
                .map_err(|_| LibraryError::Validation("Corrupt TOTP verifier seed.".into()))?,
        );
        if self.algorithm != "SHA1"
            || self.period != TOTP_PERIOD_SECONDS
            || self.digits != TOTP_DIGITS
            || secret.len() < 16
        {
            return Err(LibraryError::Validation(
                "Invalid TOTP verifier configuration.".into(),
            ));
        }
        Ok(secret)
    }
}

impl Drop for TotpSecretConfig {
    fn drop(&mut self) {
        self.secret_b32.zeroize();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TotpAlgorithm {
    Sha1,
    Sha256,
    Sha512,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratorPolicy {
    pub mode: GeneratorMode,
    #[serde(default = "default_password_length")]
    pub length: usize,
    #[serde(default)]
    pub require_upper: bool,
    #[serde(default)]
    pub require_lower: bool,
    #[serde(default)]
    pub require_digit: bool,
    #[serde(default)]
    pub require_symbol: bool,
    #[serde(default = "default_passphrase_words")]
    pub words: usize,
}

fn default_password_length() -> usize {
    DEFAULT_PASSWORD_LENGTH
}

fn default_passphrase_words() -> usize {
    6
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum GeneratorMode {
    Random,
    Passphrase,
}

impl Default for GeneratorPolicy {
    fn default() -> Self {
        Self {
            mode: GeneratorMode::Random,
            length: DEFAULT_PASSWORD_LENGTH,
            require_upper: false,
            require_lower: false,
            require_digit: false,
            require_symbol: false,
            words: 6,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedSecret {
    pub value: String,
    pub entropy_bits: f64,
    pub below_recommended_floor: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}
