// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! The local encrypted vault: credential settings, vault entries and their
//! page bindings, external manager links, and device pairings.

use crate::model::LibraryError;
use crate::presence::{OsSessionMonitor, SessionMonitor};
use crate::storage::{create_private_file, ensure_private_dir};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;

mod agent_sign_in;
mod agent_sign_in_log;
mod backup;
mod breach;
mod crypto;
mod deleted;
mod dev_secrets;
mod emergency_kit;
mod entries;
mod export;
mod external_links;
mod files;
mod health;
mod import;
mod keys;
mod login_totp;
mod origins;
mod page_links;
mod pairings;
mod password_history;
mod secrets;
mod session;
#[cfg(test)]
mod tests;
mod types;
mod unlock;

use self::crypto::{
    decode_salt, decrypt_aead, derive_hkdf_subkey, derive_passphrase_kek, encrypt_aead,
    format_recovery_key, parse_recovery_key, quick_unlock_aad, quick_unlock_needs_passphrase,
    restore_library_mismatch, unwrap_root_with_passphrase, validate_passphrase,
};
use self::entries::rebuild_page_counts;

pub use self::agent_sign_in::{
    AGENT_SIGN_IN_MAX_FILLS, AGENT_SIGN_IN_TTL_SECONDS, AGENT_SIGN_IN_URL_MARKER,
    AgentSignInRequest, AgentSignInStatus, AgentSignInTarget, NewAgentSignIn,
};
pub use self::agent_sign_in_log::{AGENT_SIGN_IN_LOG_FILE_NAME, AgentSignInLogEntry};
pub use self::backup::VaultBackupSummary;
pub use self::breach::{BreachFinding, BreachQuery, PwnedPasswordsApi, RangeSource};
pub use self::deleted::{DELETED_RETENTION_SECONDS, DeletedEntry};
pub use self::dev_secrets::find_developer_secret;
pub use self::emergency_kit::{EmergencyKit, validate_kit_passphrase};
pub use self::export::{ExportFormat, LoginExport};
use self::files::{
    check_vault_size, now_unix_seconds, read_bounded_file, sha256_hex, write_atomic_private,
    write_private,
};
pub use self::health::{EntryHealth, PasswordStrength, password_health, password_strength};
pub use self::import::MAX_IMPORT_CSV_BYTES;
pub use self::keys::{KeychainQuickUnlockKeys, MemoryQuickUnlockKeys, QuickUnlockKeyStore};
pub use self::login_totp::{LoginTotp, LoginTotpCode};
pub use self::origins::{
    normalize_https_login_url, normalize_https_origin, normalize_path_prefix,
    origin_matches_approved, path_matches_prefix, validate_manager_item_uri,
};

use self::password_history::record_replaced_password;
pub use self::password_history::{MAX_PREVIOUS_PASSWORDS, PreviousPassword};
use self::secrets::fill_random;
pub use self::secrets::{
    generate_secret, generate_totp_secret_b32, hash_token_sha256, mint_ephemeral_token,
    qr_svg_path, totp_code_at, totp_otpauth_uri,
};
pub use self::session::VaultSession;
pub use self::types::{
    ClientPairing, CredentialEntry, CredentialProvider, CredentialSettings, EntryKind, EntryUpsert,
    ExternalLink, ExternalManager, GeneratedSecret, GeneratorMode, GeneratorPolicy, KdfParams,
    PageBinding, PageCredentialCount, PageLinkedSummary, TotpAlgorithm,
};
use self::types::{
    EncryptedBlob, EncryptedRecord, ExternalLinksFile, PairingsFile, QuickUnlockEnvelope,
    TotpRateLimitState, TotpSecretConfig, VaultFile, VaultPageLinksFile,
};

pub const VAULT_FORMAT_VERSION: u32 = 1;
pub const VAULT_FILE_NAME: &str = "tablibrary.vault";
pub const VAULT_PAGE_LINKS_FILE_NAME: &str = "vault-page-links.json";
pub const CREDENTIAL_SETTINGS_FILE_NAME: &str = "credential-settings.json";
pub const EXTERNAL_LINKS_FILE_NAME: &str = "external-links.json";
pub const PAIRINGS_FILE_NAME: &str = "vault-pairings.json";

pub const DEFAULT_IDLE_LOCK_SECONDS: u64 = 300;
pub const MIN_PASSPHRASE_CHARS: usize = 8;
pub const MAX_PASSPHRASE_BYTES: usize = 4096;
pub const MAX_VAULT_FILE_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_EXTERNAL_LINKS: usize = 5_000;

/// Provisional Argon2id floor per and.261206 (64 MiB, 3 iterations, 1 lane).
pub const DEFAULT_KDF_MEMORY_KIB: u32 = 65_536;
pub const DEFAULT_KDF_ITERATIONS: u32 = 3;
pub const DEFAULT_KDF_PARALLELISM: u32 = 1;

pub const MIN_KDF_MEMORY_KIB: u32 = 65_536;
pub const MAX_KDF_MEMORY_KIB: u32 = 524_288;
pub const MIN_KDF_ITERATIONS: u32 = 2;
pub const MAX_KDF_ITERATIONS: u32 = 10;
pub const MIN_KDF_PARALLELISM: u32 = 1;
pub const MAX_KDF_PARALLELISM: u32 = 4;

pub const TOTP_PERIOD_SECONDS: u64 = 30;
pub const TOTP_DIGITS: u32 = 6;
pub const TOTP_MAX_SKEW_STEPS: i64 = 1;
pub const TOTP_MAX_FAILURES: u32 = 5;
pub const TOTP_LOCKOUT_SECONDS: u64 = 300;
/// Touch ID quick unlock needs the master passphrase again after this long.
pub const QUICK_UNLOCK_MAX_AGE_SECONDS: u64 = 30 * 86_400;

pub const DEFAULT_PASSWORD_LENGTH: usize = 24;
pub const MIN_PASSWORD_LENGTH: usize = 12;
pub const MAX_PASSWORD_LENGTH: usize = 128;
pub const DEFAULT_PASSWORD_ALPHABET: &str =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const PASSPHRASE_WORDS: &[&str] = &[
    "acorn", "alder", "amber", "anchor", "apple", "arbor", "aspen", "atlas", "badge", "basalt",
    "beacon", "birch", "bison", "bloom", "breeze", "brook", "cairn", "canyon", "cedar", "chalk",
    "cinder", "citron", "cliff", "clover", "cobalt", "comet", "copper", "coral", "crane", "creek",
    "crest", "crown", "cypress", "dagger", "delta", "drift", "dune", "eagle", "ember", "falcon",
    "fennel", "fern", "field", "finch", "flint", "flora", "forge", "frost", "garden", "garnet",
    "glade", "granite", "grove", "harbor", "hazel", "hearth", "heron", "hollow", "indigo",
    "island", "ivory", "jasper", "juniper", "keel", "kelp", "kestrel", "lagoon", "lantern",
    "larch", "laurel", "ledge", "lichen", "linden", "lotus", "maple", "marble", "marsh", "meadow",
    "mesa", "mineral", "mistral", "moss", "nectar", "nettle", "nimbus", "nutmeg", "oasis", "ochre",
    "olive", "onyx", "orchid", "osprey", "otter", "pebble", "pelican", "pepper", "petrel",
    "pewter", "pine", "planet", "plover", "poplar", "prairie", "prism", "quartz", "quiver",
    "raven", "redwood", "reef", "ridge", "river", "robin", "rowan", "saffron", "sage", "salmon",
    "sandal", "sequoia", "shale", "shelter", "shore", "silver", "slate", "solstice", "sorrel",
    "sparrow", "spruce", "starling", "stone", "stream", "summit", "swallow", "sycamore",
    "tamarack", "thistle", "thrush", "thyme", "timber", "topaz", "torrent", "trillium", "tundra",
    "umber", "upland", "valley", "velvet", "verbena", "vernal", "violet", "walnut", "warbler",
    "willow", "wren", "yarrow", "zephyr",
];

/// Manages local credential settings, Path A external links, device pairings,
/// and the pure-Rust Path B encrypted vault outside `tablibrary.db`.
pub struct CredentialStore {
    data_dir: PathBuf,
    allow_test_kdf: bool,
    quick_unlock_keys: Arc<dyn QuickUnlockKeyStore>,
    session_monitor: Arc<dyn SessionMonitor>,
}

impl CredentialStore {
    /// A store for `data_dir` that follows the OS session and keeps
    /// quick-unlock keys in the OS keychain.
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
            allow_test_kdf: false,
            quick_unlock_keys: Arc::new(KeychainQuickUnlockKeys),
            session_monitor: Arc::new(OsSessionMonitor),
        }
    }

    /// Uses `monitor` to decide when screen locks or sleep end a session.
    pub fn with_session_monitor(mut self, monitor: Arc<dyn SessionMonitor>) -> Self {
        self.session_monitor = monitor;
        self
    }

    pub fn with_quick_unlock_keys(mut self, keys: Arc<dyn QuickUnlockKeyStore>) -> Self {
        self.quick_unlock_keys = keys;
        self
    }

    #[cfg(test)]
    pub fn with_test_kdf(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            allow_test_kdf: true,
            ..Self::new(data_dir)
        }
        .with_session_monitor(Arc::new(
            crate::presence::ControlledSessionMonitor::default(),
        ))
        .with_quick_unlock_keys(Arc::new(MemoryQuickUnlockKeys::default()))
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn vault_path(&self) -> PathBuf {
        self.data_dir.join(VAULT_FILE_NAME)
    }

    pub fn vault_page_links_path(&self) -> PathBuf {
        self.data_dir.join(VAULT_PAGE_LINKS_FILE_NAME)
    }

    pub fn settings_path(&self) -> PathBuf {
        self.data_dir.join(CREDENTIAL_SETTINGS_FILE_NAME)
    }

    pub fn external_links_path(&self) -> PathBuf {
        self.data_dir.join(EXTERNAL_LINKS_FILE_NAME)
    }

    pub fn pairings_path(&self) -> PathBuf {
        self.data_dir.join(PAIRINGS_FILE_NAME)
    }

    pub fn load_or_create_settings(&self) -> Result<CredentialSettings, LibraryError> {
        match fs::read(self.settings_path()) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(err) if err.kind() == ErrorKind::NotFound => {
                let _lock = self.lock_writes()?;
                self.settings_locked()
            }
            Err(err) => Err(err.into()),
        }
    }

    fn settings_locked(&self) -> Result<CredentialSettings, LibraryError> {
        let path = self.settings_path();
        match fs::read(&path) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(err) if err.kind() == ErrorKind::NotFound => {
                let settings = CredentialSettings::new_default();
                write_atomic_private(&path, &serde_json::to_vec_pretty(&settings)?)?;
                Ok(settings)
            }
            Err(err) => Err(err.into()),
        }
    }

    pub fn save_settings(&self, settings: &CredentialSettings) -> Result<(), LibraryError> {
        let _lock = self.lock_writes()?;
        let json = serde_json::to_vec_pretty(settings)?;
        write_atomic_private(&self.settings_path(), &json)
    }

    fn lock_writes(&self) -> Result<fs::File, LibraryError> {
        ensure_private_dir(&self.data_dir)?;
        let path = self.data_dir.join("credential-store.lock");
        create_private_file(&path)?;
        let lock = fs::OpenOptions::new().read(true).write(true).open(path)?;
        lock.lock()?;
        Ok(lock)
    }

    pub fn vault_exists(&self) -> bool {
        self.vault_path().is_file()
    }

    fn read_vault_file(&self) -> Result<VaultFile, LibraryError> {
        let bytes = read_bounded_file(&self.vault_path(), MAX_VAULT_FILE_BYTES)?;
        self.parse_vault(&bytes)
    }

    fn parse_vault(&self, bytes: &[u8]) -> Result<VaultFile, LibraryError> {
        let vf: VaultFile = serde_json::from_slice(bytes)
            .map_err(|_| LibraryError::Validation("Vault file is corrupt or unreadable.".into()))?;
        if vf.version != VAULT_FORMAT_VERSION {
            return Err(LibraryError::Validation(format!(
                "Unsupported vault format version {}.",
                vf.version
            )));
        }
        vf.kdf.validate(self.allow_test_kdf)?;
        Ok(vf)
    }

    fn write_vault_file(&self, vf: &VaultFile) -> Result<(), LibraryError> {
        let bytes = serde_json::to_vec_pretty(vf)?;
        check_vault_size(bytes.len(), MAX_VAULT_FILE_BYTES)?;
        write_atomic_private(&self.vault_path(), &bytes)
    }

    fn read_session_vault(&self, session: &mut VaultSession) -> Result<VaultFile, LibraryError> {
        let vf = self.read_vault_file()?;
        if !session.matches(&vf)? {
            session.lock();
            return Err(LibraryError::Conflict(
                "Vault changed in another process. Unlock it again.".into(),
            ));
        }
        session.ensure_active()?;
        Ok(vf)
    }

    pub(crate) fn session_is_current(
        &self,
        session: &mut VaultSession,
    ) -> Result<bool, LibraryError> {
        if !session.is_locked() && session.matches(&self.read_vault_file()?)? {
            return Ok(true);
        }
        session.lock();
        Ok(false)
    }
}
