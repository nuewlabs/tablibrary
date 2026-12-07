// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::model::LibraryError;
use crate::storage::{now_iso_utc, set_private_file_perms};
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use data_encoding::{BASE32_NOPAD, BASE64URL_NOPAD};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha512};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;
use url::Url;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

pub const VAULT_FORMAT_VERSION: u32 = 1;
pub const VAULT_FILE_NAME: &str = "tablibrary.vault";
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
}

fn default_idle_lock_seconds() -> u64 {
    DEFAULT_IDLE_LOCK_SECONDS
}

impl CredentialSettings {
    pub fn new_default() -> Self {
        Self {
            provider: CredentialProvider::BuiltIn,
            external_manager: ExternalManager::Keepassxc,
            library_instance_id: Uuid::new_v4().to_string(),
            idle_lock_seconds: DEFAULT_IDLE_LOCK_SECONDS,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum EntryKind {
    Login,
    Sso,
    SensitiveNote,
}

/// Non-secret page summary used only to show generic row/tab counts while locked.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PageCredentialCount {
    pub login_count: usize,
    pub has_sensitive_note: bool,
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
struct ExternalLinksFile {
    version: u32,
    links: Vec<ExternalLink>,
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
struct PairingsFile {
    version: u32,
    pairings: Vec<ClientPairing>,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EncryptedBlob {
    nonce: String,
    ciphertext: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EncryptedRecord {
    id: String,
    nonce: String,
    ciphertext: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TotpRateLimitState {
    #[serde(default)]
    last_accepted_step: Option<u64>,
    #[serde(default)]
    failed_attempts: u32,
    #[serde(default)]
    locked_until_epoch: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultFile {
    version: u32,
    vault_id: String,
    salt: String,
    kdf: KdfParams,
    passphrase_envelope: EncryptedBlob,
    recovery_envelope: EncryptedBlob,
    #[serde(default)]
    entries: Vec<EncryptedRecord>,
    #[serde(default)]
    bindings: Vec<EncryptedRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    totp_envelope: Option<EncryptedBlob>,
    #[serde(default)]
    totp_state: TotpRateLimitState,
    /// Non-secret page counts only (no usernames, titles, or origins).
    #[serde(default)]
    page_counts: BTreeMap<String, PageCredentialCount>,
    updated_at: String,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_url: Option<String>,
    #[serde(default)]
    pub approved_origins: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tenant_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secure_note: Option<String>,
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
struct TotpSecretConfig {
    secret_b32: String,
    digits: u32,
    period: u64,
    algorithm: String,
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

/// Validates and normalizes an exact HTTPS origin (`https://host[:non-default-port]`).
/// Rejects HTTP, non-HTTPS schemes, wildcards, and embedded credentials.
pub fn normalize_https_origin(raw: &str) -> Result<String, LibraryError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(LibraryError::Validation("Origin is required.".into()));
    }
    if trimmed.contains('*') {
        return Err(LibraryError::Validation(
            "Wildcard origins are not allowed; approve exact HTTPS origins.".into(),
        ));
    }
    let parsed = Url::parse(trimmed)
        .map_err(|_| LibraryError::Validation("Origin must be a valid HTTPS URL.".into()))?;
    if parsed.scheme() != "https" {
        return Err(LibraryError::Validation(
            "Only https:// origins are permitted for credential filling.".into(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(LibraryError::Validation(
            "URLs must not embed credentials.".into(),
        ));
    }
    let host = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| LibraryError::Validation("HTTPS origin requires a hostname.".into()))?
        .to_ascii_lowercase();
    let effective_port = parsed.port_or_known_default().unwrap_or(443);
    if effective_port == 443 {
        Ok(format!("https://{host}"))
    } else {
        Ok(format!("https://{host}:{effective_port}"))
    }
}

/// Validates an exact HTTPS login destination URL (no embedded credentials).
pub fn normalize_https_login_url(raw: &str) -> Result<(String, String), LibraryError> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed)
        .map_err(|_| LibraryError::Validation("Login URL must be a valid HTTPS URL.".into()))?;
    if parsed.scheme() != "https" {
        return Err(LibraryError::Validation(
            "Login destination URL must use https://.".into(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(LibraryError::Validation(
            "Login destination URL must not contain embedded credentials.".into(),
        ));
    }
    let origin = normalize_https_origin(trimmed)?;
    Ok((parsed.to_string(), origin))
}

/// Exact-origin match check: scheme, normalized hostname, and effective port must match.
pub fn origin_matches_approved(current_url: &str, approved_origins: &[String]) -> bool {
    let Ok(current) = normalize_https_origin(current_url) else {
        return false;
    };
    approved_origins
        .iter()
        .any(|approved| normalize_https_origin(approved).is_ok_and(|norm| norm == current))
}

/// Validates a documented external manager launch URI (rejecting dangerous schemes or embedded secrets).
pub fn validate_manager_item_uri(
    manager: ExternalManager,
    raw: &str,
) -> Result<String, LibraryError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err(LibraryError::Validation(
            "Manager item link must be 1 to 2048 characters.".into(),
        ));
    }
    let parsed = Url::parse(trimmed)
        .map_err(|_| LibraryError::Validation("Manager item link must be a valid URI.".into()))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(LibraryError::Validation(
            "Manager item link must not contain embedded credentials.".into(),
        ));
    }
    let allowed: &[&str] = match manager {
        ExternalManager::Keepassxc => &["keepassxc", "https"],
        ExternalManager::OnePassword => &["onepassword", "https"],
        ExternalManager::Bitwarden => &["bitwarden", "https"],
        ExternalManager::Custom => &["https"],
    };
    if !allowed.contains(&parsed.scheme()) {
        return Err(LibraryError::Validation(format!(
            "Unsupported URI scheme '{}' for {}.",
            parsed.scheme(),
            manager.display_name()
        )));
    }
    Ok(parsed.to_string())
}

fn fill_random(buf: &mut [u8]) -> Result<(), LibraryError> {
    getrandom::fill(buf)
        .map_err(|err| LibraryError::Other(format!("OS entropy source failed: {err}")))
}

/// Uniform unbiased integer in `[0, upper)` via OS CSPRNG rejection sampling.
fn csprng_uniform_usize(upper: usize) -> Result<usize, LibraryError> {
    if upper == 0 {
        return Err(LibraryError::Validation(
            "Empty generation alphabet.".into(),
        ));
    }
    if upper == 1 {
        return Ok(0);
    }
    let upper_u64 = upper as u64;
    let limit = u64::MAX - (u64::MAX % upper_u64);
    let mut bytes = [0u8; 8];
    loop {
        fill_random(&mut bytes)?;
        let value = u64::from_le_bytes(bytes);
        if value < limit {
            return Ok((value % upper_u64) as usize);
        }
    }
}

pub fn generate_secret(policy: &GeneratorPolicy) -> Result<GeneratedSecret, LibraryError> {
    match policy.mode {
        GeneratorMode::Random => {
            if policy.length < MIN_PASSWORD_LENGTH || policy.length > MAX_PASSWORD_LENGTH {
                return Err(LibraryError::Validation(format!(
                    "Password length must be between {MIN_PASSWORD_LENGTH} and {MAX_PASSWORD_LENGTH} characters."
                )));
            }
            let alphabet: Vec<u8> = DEFAULT_PASSWORD_ALPHABET.bytes().collect();
            let alpha_len = alphabet.len();
            // Reject nonconforming candidates rather than fixing positions.
            for _ in 0..10_000 {
                let mut out = String::with_capacity(policy.length);
                for _ in 0..policy.length {
                    let idx = csprng_uniform_usize(alpha_len)?;
                    out.push(alphabet[idx] as char);
                }
                let ok_upper = !policy.require_upper || out.bytes().any(|b| b.is_ascii_uppercase());
                let ok_lower = !policy.require_lower || out.bytes().any(|b| b.is_ascii_lowercase());
                let ok_digit = !policy.require_digit || out.bytes().any(|b| b.is_ascii_digit());
                let ok_sym = !policy.require_symbol || out.bytes().any(|b| b == b'-' || b == b'_');
                if ok_upper && ok_lower && ok_digit && ok_sym {
                    let entropy = (policy.length as f64) * (alpha_len as f64).log2();
                    let below = entropy < 128.0;
                    return Ok(GeneratedSecret {
                        value: out,
                        entropy_bits: (entropy * 10.0).round() / 10.0,
                        below_recommended_floor: below,
                        warning: if below {
                            Some(
                                "Generated password is below the recommended 128-bit default target."
                                    .into(),
                            )
                        } else {
                            None
                        },
                    });
                }
            }
            Err(LibraryError::Other(
                "Could not satisfy password constraints within safe sampling bounds.".into(),
            ))
        }
        GeneratorMode::Passphrase => {
            if policy.words < 4 || policy.words > 12 {
                return Err(LibraryError::Validation(
                    "Passphrase word count must be between 4 and 12.".into(),
                ));
            }
            let mut chosen = Vec::with_capacity(policy.words);
            for _ in 0..policy.words {
                let idx = csprng_uniform_usize(PASSPHRASE_WORDS.len())?;
                chosen.push(PASSPHRASE_WORDS[idx]);
            }
            let entropy = (policy.words as f64) * (PASSPHRASE_WORDS.len() as f64).log2();
            let below = entropy < 70.0;
            Ok(GeneratedSecret {
                value: chosen.join("-"),
                entropy_bits: (entropy * 10.0).round() / 10.0,
                below_recommended_floor: below,
                warning: if below {
                    Some(
                        "Increase passphrase length for higher resistance against offline cracking."
                            .into(),
                    )
                } else {
                    None
                },
            })
        }
    }
}

/// Computes an RFC 6238 TOTP code for a secret and UNIX timestamp.
pub fn totp_code_at(
    secret: &[u8],
    unix_seconds: u64,
    period: u64,
    digits: u32,
    algorithm: TotpAlgorithm,
) -> Result<String, LibraryError> {
    if period == 0 || !(6..=8).contains(&digits) {
        return Err(LibraryError::Validation("Invalid TOTP parameters.".into()));
    }
    let counter = unix_seconds / period;
    let msg = counter.to_be_bytes();
    let digest: Vec<u8> = match algorithm {
        TotpAlgorithm::Sha1 => {
            let mut mac = <Hmac<Sha1> as Mac>::new_from_slice(secret)
                .map_err(|_| LibraryError::Other("TOTP HMAC init failed.".into()))?;
            mac.update(&msg);
            mac.finalize().into_bytes().to_vec()
        }
        TotpAlgorithm::Sha256 => {
            let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(secret)
                .map_err(|_| LibraryError::Other("TOTP HMAC init failed.".into()))?;
            mac.update(&msg);
            mac.finalize().into_bytes().to_vec()
        }
        TotpAlgorithm::Sha512 => {
            let mut mac = <Hmac<Sha512> as Mac>::new_from_slice(secret)
                .map_err(|_| LibraryError::Other("TOTP HMAC init failed.".into()))?;
            mac.update(&msg);
            mac.finalize().into_bytes().to_vec()
        }
    };
    let offset = (digest[digest.len() - 1] & 0x0f) as usize;
    let binary = (((digest[offset] & 0x7f) as u32) << 24)
        | ((digest[offset + 1] as u32) << 16)
        | ((digest[offset + 2] as u32) << 8)
        | (digest[offset + 3] as u32);
    let modulo = 10u32.pow(digits);
    let code = binary % modulo;
    Ok(format!("{code:0width$}", width = digits as usize))
}

pub fn generate_totp_secret_b32() -> Result<String, LibraryError> {
    let mut raw = Zeroizing::new([0u8; 20]);
    fill_random(&mut *raw)?;
    Ok(BASE32_NOPAD.encode(&*raw))
}

pub fn totp_otpauth_uri(secret_b32: &str, account_label: &str) -> String {
    let label = account_label.trim().replace([':', '/', '?'], "-");
    format!(
        "otpauth://totp/TabLibrary:{label}?secret={secret_b32}&issuer=TabLibrary&algorithm=SHA1&digits={TOTP_DIGITS}&period={TOTP_PERIOD_SECONDS}"
    )
}

fn format_recovery_key(raw: &[u8; 32]) -> String {
    let b32 = BASE32_NOPAD.encode(raw);
    b32.as_bytes()
        .chunks(4)
        .map(|chunk| std::str::from_utf8(chunk).unwrap_or(""))
        .collect::<Vec<_>>()
        .join("-")
}

fn parse_recovery_key(input: &str) -> Result<Zeroizing<[u8; 32]>, LibraryError> {
    let compact: String = input
        .chars()
        .filter(|c| !matches!(c, '-' | ' ' | '\t' | '\n' | '\r'))
        .map(|c| c.to_ascii_uppercase())
        .collect();
    let decoded = BASE32_NOPAD
        .decode(compact.as_bytes())
        .map_err(|_| LibraryError::Validation("Invalid recovery key format.".into()))?;
    if decoded.len() != 32 {
        return Err(LibraryError::Validation(
            "Invalid recovery key length.".into(),
        ));
    }
    let mut out = Zeroizing::new([0u8; 32]);
    out.copy_from_slice(&decoded);
    Ok(out)
}

fn derive_passphrase_kek(
    passphrase: &str,
    salt: &[u8],
    kdf: KdfParams,
) -> Result<Zeroizing<[u8; 32]>, LibraryError> {
    let params = Params::new(kdf.memory_kib, kdf.iterations, kdf.parallelism, Some(32))
        .map_err(|err| LibraryError::Validation(format!("Invalid KDF parameters: {err}")))?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut kek = Zeroizing::new([0u8; 32]);
    argon
        .hash_password_into(passphrase.as_bytes(), salt, &mut *kek)
        .map_err(|err| LibraryError::Other(format!("Key derivation failed: {err}")))?;
    Ok(kek)
}

fn derive_hkdf_subkey(
    ikm: &[u8],
    salt: &[u8],
    info: &[u8],
) -> Result<Zeroizing<[u8; 32]>, LibraryError> {
    let hk = Hkdf::<Sha256>::new(Some(salt), ikm);
    let mut key = Zeroizing::new([0u8; 32]);
    hk.expand(info, &mut *key)
        .map_err(|_| LibraryError::Other("HKDF expansion failed.".into()))?;
    Ok(key)
}

fn encrypt_aead(
    key: &[u8; 32],
    plaintext: &[u8],
    aad: &[u8],
) -> Result<EncryptedBlob, LibraryError> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| LibraryError::Other("Cipher init failed.".into()))?;
    let mut nonce_bytes = [0u8; 12];
    fill_random(&mut nonce_bytes)?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ciphertext = cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| LibraryError::Other("Encryption failed.".into()))?;
    Ok(EncryptedBlob {
        nonce: BASE64URL_NOPAD.encode(&nonce_bytes),
        ciphertext: BASE64URL_NOPAD.encode(&ciphertext),
    })
}

fn decrypt_aead(
    key: &[u8; 32],
    blob: &EncryptedBlob,
    aad: &[u8],
) -> Result<Zeroizing<Vec<u8>>, LibraryError> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| LibraryError::Other("Cipher init failed.".into()))?;
    let nonce_bytes = BASE64URL_NOPAD
        .decode(blob.nonce.as_bytes())
        .map_err(|_| LibraryError::Validation("Corrupt vault nonce.".into()))?;
    if nonce_bytes.len() != 12 {
        return Err(LibraryError::Validation(
            "Invalid vault nonce length.".into(),
        ));
    }
    let ct = BASE64URL_NOPAD
        .decode(blob.ciphertext.as_bytes())
        .map_err(|_| LibraryError::Validation("Corrupt vault ciphertext.".into()))?;
    let pt = cipher
        .decrypt(Nonce::from_slice(&nonce_bytes), Payload { msg: &ct, aad })
        .map_err(|_| {
            LibraryError::Validation(
                "Vault decryption failed (wrong key or corrupted data).".into(),
            )
        })?;
    Ok(Zeroizing::new(pt))
}

fn write_atomic_private(path: &Path, bytes: &[u8]) -> Result<(), LibraryError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("tmp.{}", Uuid::new_v4()));
    fs::write(&tmp, bytes)?;
    set_private_file_perms(&tmp)?;
    fs::rename(&tmp, path)?;
    set_private_file_perms(path)?;
    Ok(())
}

fn read_bounded_file(path: &Path, max_bytes: usize) -> Result<Vec<u8>, LibraryError> {
    let meta = fs::metadata(path)?;
    if meta.len() as usize > max_bytes {
        return Err(LibraryError::Validation(
            "Vault file exceeds maximum allowed size.".into(),
        ));
    }
    Ok(fs::read(path)?)
}

fn now_unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// Manages local credential settings, Path A external links, device pairings,
/// and the pure-Rust Path B encrypted vault outside `tablibrary.db`.
pub struct CredentialStore {
    data_dir: PathBuf,
    allow_test_kdf: bool,
}

impl CredentialStore {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
            allow_test_kdf: false,
        }
    }

    #[cfg(test)]
    pub fn with_test_kdf(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
            allow_test_kdf: true,
        }
    }

    pub fn vault_path(&self) -> PathBuf {
        self.data_dir.join(VAULT_FILE_NAME)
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
        let path = self.settings_path();
        if path.is_file() {
            let raw = fs::read_to_string(&path)?;
            let parsed: CredentialSettings = serde_json::from_str(&raw)?;
            return Ok(parsed);
        }
        let settings = CredentialSettings::new_default();
        self.save_settings(&settings)?;
        Ok(settings)
    }

    pub fn save_settings(&self, settings: &CredentialSettings) -> Result<(), LibraryError> {
        let json = serde_json::to_vec_pretty(settings)?;
        write_atomic_private(&self.settings_path(), &json)
    }

    pub fn vault_exists(&self) -> bool {
        self.vault_path().is_file()
    }

    fn read_vault_file(&self) -> Result<VaultFile, LibraryError> {
        let bytes = read_bounded_file(&self.vault_path(), MAX_VAULT_FILE_BYTES)?;
        let vf: VaultFile = serde_json::from_slice(&bytes)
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
        write_atomic_private(&self.vault_path(), &bytes)
    }

    /// Initializes a new encrypted vault, returning the one-time offline recovery key.
    pub fn init_vault(
        &self,
        passphrase: &str,
        kdf: KdfParams,
    ) -> Result<(String, VaultSession), LibraryError> {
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

        let vf = VaultFile {
            version: VAULT_FORMAT_VERSION,
            vault_id: vault_id.clone(),
            salt: BASE64URL_NOPAD.encode(&salt),
            kdf,
            passphrase_envelope,
            recovery_envelope,
            entries: Vec::new(),
            bindings: Vec::new(),
            totp_envelope: None,
            totp_state: TotpRateLimitState::default(),
            page_counts: BTreeMap::new(),
            updated_at: now_iso_utc(),
        };
        self.write_vault_file(&vf)?;
        let settings = self.load_or_create_settings()?;
        let session = VaultSession::open(
            vault_id,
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
        let mut vf = self.read_vault_file()?;
        let salt = decode_salt(&vf.salt)?;
        let kek = derive_passphrase_kek(passphrase, &salt, vf.kdf)?;
        let aad = format!(
            "tablibrary:vault:v{VAULT_FORMAT_VERSION}:{}:wrap:passphrase",
            vf.vault_id
        );
        let root_vec = decrypt_aead(&kek, &vf.passphrase_envelope, aad.as_bytes())?;
        if root_vec.len() != 32 {
            return Err(LibraryError::Validation("Corrupt root key length.".into()));
        }
        let mut root_key = Zeroizing::new([0u8; 32]);
        root_key.copy_from_slice(&root_vec);

        if let Some(totp_blob) = vf.totp_envelope.clone() {
            self.verify_totp_gate(&mut vf, &root_key, &salt, &totp_blob, totp_code, now_epoch)?;
        }

        let settings = self.load_or_create_settings()?;
        Ok(VaultSession::open(
            vf.vault_id,
            salt,
            root_key,
            Duration::from_secs(settings.idle_lock_seconds),
        ))
    }

    fn verify_totp_gate(
        &self,
        vf: &mut VaultFile,
        root_key: &[u8; 32],
        salt: &[u8; 16],
        totp_blob: &EncryptedBlob,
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

        let totp_key = derive_hkdf_subkey(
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
        let pt = decrypt_aead(&totp_key, totp_blob, aad.as_bytes())?;
        let cfg: TotpSecretConfig = serde_json::from_slice(&pt)?;
        let secret = BASE32_NOPAD
            .decode(cfg.secret_b32.as_bytes())
            .map_err(|_| LibraryError::Validation("Corrupt TOTP verifier seed.".into()))?;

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
        let settings = self.load_or_create_settings()?;
        Ok(VaultSession::open(
            vf.vault_id,
            salt,
            root_key,
            Duration::from_secs(settings.idle_lock_seconds),
        ))
    }

    /// Changes the master passphrase by atomically rewrapping the root key under a fresh salt.
    pub fn change_passphrase(
        &self,
        session: &mut VaultSession,
        new_passphrase: &str,
        new_kdf: KdfParams,
    ) -> Result<String, LibraryError> {
        session.ensure_active()?;
        validate_passphrase(new_passphrase)?;
        new_kdf.validate(self.allow_test_kdf)?;
        let mut vf = self.read_vault_file()?;
        let root_key = session.root_key_copy()?;
        let old_salt = decode_salt(&vf.salt)?;
        let entries = self.decrypt_entries_with(&vf, &root_key, &old_salt)?;
        let bindings = self.decrypt_bindings_with(&vf, &root_key, &old_salt)?;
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
        vf.totp_envelope = match old_totp {
            Some(cfg) => Some(self.encrypt_totp_with(&vf.vault_id, &root_key, &new_salt, &cfg)?),
            None => None,
        };
        vf.updated_at = now_iso_utc();
        self.write_vault_file(&vf)?;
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
        session.ensure_active()?;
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
        let mut vf = self.read_vault_file()?;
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

    pub fn has_totp_enabled(&self) -> Result<bool, LibraryError> {
        if !self.vault_exists() {
            return Ok(false);
        }
        Ok(self.read_vault_file()?.totp_envelope.is_some())
    }

    pub fn list_entries(
        &self,
        session: &mut VaultSession,
    ) -> Result<Vec<CredentialEntry>, LibraryError> {
        session.ensure_active()?;
        let vf = self.read_vault_file()?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = session.root_key_copy()?;
        self.decrypt_entries_with(&vf, &root_key, &salt)
    }

    pub fn list_bindings(
        &self,
        session: &mut VaultSession,
    ) -> Result<Vec<PageBinding>, LibraryError> {
        session.ensure_active()?;
        let vf = self.read_vault_file()?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = session.root_key_copy()?;
        self.decrypt_bindings_with(&vf, &root_key, &salt)
    }

    pub fn upsert_entry(
        &self,
        session: &mut VaultSession,
        mut entry: CredentialEntry,
    ) -> Result<CredentialEntry, LibraryError> {
        session.ensure_active()?;
        if entry.label.trim().is_empty() || entry.label.chars().count() > 160 {
            return Err(LibraryError::Validation(
                "Credential label must be 1 to 160 characters.".into(),
            ));
        }
        entry.label = entry.label.trim().to_string();
        let mut normalized_origins = Vec::new();
        for origin in &entry.approved_origins {
            let norm = normalize_https_origin(origin)?;
            if !normalized_origins.contains(&norm) {
                normalized_origins.push(norm);
            }
        }
        if let Some(ref raw_login) = entry.login_url {
            let (norm_url, origin) = normalize_https_login_url(raw_login)?;
            entry.login_url = Some(norm_url);
            if !normalized_origins.contains(&origin) {
                normalized_origins.push(origin);
            }
        }
        entry.approved_origins = normalized_origins;
        if entry.id.trim().is_empty() {
            entry.id = Uuid::new_v4().to_string();
        }
        let now = now_iso_utc();
        if entry.created_at.is_empty() {
            entry.created_at = now.clone();
        }
        entry.updated_at = now;

        let mut vf = self.read_vault_file()?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = session.root_key_copy()?;
        let mut entries = self.decrypt_entries_with(&vf, &root_key, &salt)?;
        let bindings = self.decrypt_bindings_with(&vf, &root_key, &salt)?;
        if let Some(existing) = entries.iter_mut().find(|e| e.id == entry.id) {
            *existing = entry.clone();
        } else {
            entries.push(entry.clone());
        }
        vf.entries = self.encrypt_entries_with(&vf.vault_id, &root_key, &salt, &entries)?;
        vf.page_counts = rebuild_page_counts(&entries, &bindings);
        vf.updated_at = now_iso_utc();
        self.write_vault_file(&vf)?;
        Ok(entry)
    }

    pub fn bind_entry_to_page(
        &self,
        session: &mut VaultSession,
        page_id: &str,
        entry_id: &str,
        preferred: bool,
    ) -> Result<PageBinding, LibraryError> {
        session.ensure_active()?;
        let settings = self.load_or_create_settings()?;
        let mut vf = self.read_vault_file()?;
        let salt = decode_salt(&vf.salt)?;
        let root_key = session.root_key_copy()?;
        let entries = self.decrypt_entries_with(&vf, &root_key, &salt)?;
        if !entries.iter().any(|e| e.id == entry_id) {
            return Err(LibraryError::NotFound(format!(
                "Credential entry '{entry_id}' not found."
            )));
        }
        let mut bindings = self.decrypt_bindings_with(&vf, &root_key, &salt)?;
        if preferred {
            for b in &mut bindings {
                if b.library_instance_id == settings.library_instance_id && b.page_id == page_id {
                    b.preferred = false;
                }
            }
        }
        let binding = if let Some(existing) = bindings.iter_mut().find(|b| {
            b.library_instance_id == settings.library_instance_id
                && b.page_id == page_id
                && b.entry_id == entry_id
        }) {
            existing.preferred = preferred;
            existing.clone()
        } else {
            let b = PageBinding {
                id: Uuid::new_v4().to_string(),
                library_instance_id: settings.library_instance_id.clone(),
                page_id: page_id.to_string(),
                entry_id: entry_id.to_string(),
                preferred,
                created_at: now_iso_utc(),
            };
            bindings.push(b.clone());
            b
        };
        vf.bindings = self.encrypt_bindings_with(&vf.vault_id, &root_key, &salt, &bindings)?;
        vf.page_counts = rebuild_page_counts(&entries, &bindings);
        vf.updated_at = now_iso_utc();
        self.write_vault_file(&vf)?;
        Ok(binding)
    }

    pub fn entries_for_origin(
        &self,
        session: &mut VaultSession,
        current_url: &str,
    ) -> Result<Vec<CredentialEntry>, LibraryError> {
        session.ensure_active()?;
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

    pub fn export_encrypted_backup(&self, dest: &Path) -> Result<(), LibraryError> {
        // Validate integrity/version before exporting.
        let _ = self.read_vault_file()?;
        let bytes = read_bounded_file(&self.vault_path(), MAX_VAULT_FILE_BYTES)?;
        write_atomic_private(dest, &bytes)
    }

    pub fn restore_encrypted_backup(
        &self,
        src: &Path,
        verify_passphrase: Option<&str>,
    ) -> Result<(), LibraryError> {
        let bytes = read_bounded_file(src, MAX_VAULT_FILE_BYTES)?;
        let vf: VaultFile = serde_json::from_slice(&bytes)
            .map_err(|_| LibraryError::Validation("Backup file is corrupt or invalid.".into()))?;
        if vf.version != VAULT_FORMAT_VERSION {
            return Err(LibraryError::Validation(format!(
                "Unsupported vault backup version {}.",
                vf.version
            )));
        }
        vf.kdf.validate(self.allow_test_kdf)?;
        if let Some(pass) = verify_passphrase {
            let salt = decode_salt(&vf.salt)?;
            let kek = derive_passphrase_kek(pass, &salt, vf.kdf)?;
            let aad = format!(
                "tablibrary:vault:v{VAULT_FORMAT_VERSION}:{}:wrap:passphrase",
                vf.vault_id
            );
            let _ = decrypt_aead(&kek, &vf.passphrase_envelope, aad.as_bytes())?;
        }
        write_atomic_private(&self.vault_path(), &bytes)
    }

    pub fn public_page_counts(
        &self,
    ) -> Result<BTreeMap<String, PageCredentialCount>, LibraryError> {
        let settings = self.load_or_create_settings()?;
        match settings.provider {
            CredentialProvider::BuiltIn => {
                if !self.vault_exists() {
                    return Ok(BTreeMap::new());
                }
                Ok(self.read_vault_file()?.page_counts)
            }
            CredentialProvider::External => {
                let links = self.list_external_links(None)?;
                let mut counts: BTreeMap<String, PageCredentialCount> = BTreeMap::new();
                for link in links {
                    if link.library_instance_id != settings.library_instance_id {
                        continue;
                    }
                    let entry = counts.entry(link.page_id).or_default();
                    match link.kind {
                        EntryKind::Login | EntryKind::Sso => entry.login_count += 1,
                        EntryKind::SensitiveNote => entry.has_sensitive_note = true,
                    }
                }
                Ok(counts)
            }
        }
    }

    // --- Path A: External Password Manager local associations ---

    fn read_external_links_file(&self) -> Result<ExternalLinksFile, LibraryError> {
        let path = self.external_links_path();
        if !path.is_file() {
            return Ok(ExternalLinksFile {
                version: 1,
                links: Vec::new(),
            });
        }
        let bytes = read_bounded_file(&path, 4 * 1024 * 1024)?;
        let parsed: ExternalLinksFile = serde_json::from_slice(&bytes)?;
        Ok(parsed)
    }

    fn write_external_links_file(&self, file: &ExternalLinksFile) -> Result<(), LibraryError> {
        let bytes = serde_json::to_vec_pretty(file)?;
        write_atomic_private(&self.external_links_path(), &bytes)
    }

    pub fn list_external_links(
        &self,
        page_id: Option<&str>,
    ) -> Result<Vec<ExternalLink>, LibraryError> {
        let settings = self.load_or_create_settings()?;
        let file = self.read_external_links_file()?;
        Ok(file
            .links
            .into_iter()
            .filter(|l| {
                l.library_instance_id == settings.library_instance_id
                    && page_id.is_none_or(|pid| l.page_id == pid)
            })
            .collect())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn add_external_link(
        &self,
        page_id: &str,
        kind: EntryKind,
        manager: ExternalManager,
        label: &str,
        login_url: Option<&str>,
        manager_item_uri: Option<&str>,
        preferred: bool,
    ) -> Result<ExternalLink, LibraryError> {
        let page_id = page_id.trim();
        let label = label.trim();
        if page_id.is_empty() || page_id.len() > 128 {
            return Err(LibraryError::Validation("Valid pageId is required.".into()));
        }
        if label.is_empty() || label.chars().count() > 160 {
            return Err(LibraryError::Validation(
                "Label must be 1 to 160 characters.".into(),
            ));
        }
        let (norm_login_url, approved_origin) =
            match login_url.map(str::trim).filter(|s| !s.is_empty()) {
                Some(raw) => {
                    let (u, o) = normalize_https_login_url(raw)?;
                    (Some(u), Some(o))
                }
                None => (None, None),
            };
        let norm_item_uri = match manager_item_uri.map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => Some(validate_manager_item_uri(manager, raw)?),
            None => None,
        };
        if matches!(kind, EntryKind::Login | EntryKind::Sso) && norm_login_url.is_none() {
            return Err(LibraryError::Validation(
                "An HTTPS login destination URL is required for login links.".into(),
            ));
        }

        let settings = self.load_or_create_settings()?;
        let mut file = self.read_external_links_file()?;
        if file.links.len() >= MAX_EXTERNAL_LINKS {
            return Err(LibraryError::Validation(
                "Maximum number of external manager links reached.".into(),
            ));
        }
        if preferred {
            for link in &mut file.links {
                if link.library_instance_id == settings.library_instance_id
                    && link.page_id == page_id
                    && link.kind == kind
                {
                    link.preferred = false;
                }
            }
        }
        let now = now_iso_utc();
        let link = ExternalLink {
            id: Uuid::new_v4().to_string(),
            library_instance_id: settings.library_instance_id,
            page_id: page_id.to_string(),
            kind,
            manager,
            label: label.to_string(),
            login_url: norm_login_url,
            approved_origin,
            manager_item_uri: norm_item_uri,
            preferred,
            created_at: now.clone(),
            updated_at: now,
        };
        file.links.push(link.clone());
        self.write_external_links_file(&file)?;
        Ok(link)
    }

    pub fn remove_external_link(&self, link_id: &str) -> Result<(), LibraryError> {
        let mut file = self.read_external_links_file()?;
        let before = file.links.len();
        file.links.retain(|l| l.id != link_id);
        if file.links.len() == before {
            return Err(LibraryError::NotFound(format!(
                "External link '{link_id}' not found."
            )));
        }
        self.write_external_links_file(&file)
    }

    // --- Device-local revocable client pairings ---

    fn read_pairings_file(&self) -> Result<PairingsFile, LibraryError> {
        let path = self.pairings_path();
        if !path.is_file() {
            return Ok(PairingsFile {
                version: 1,
                pairings: Vec::new(),
            });
        }
        let bytes = read_bounded_file(&path, 512 * 1024)?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    fn write_pairings_file(&self, file: &PairingsFile) -> Result<(), LibraryError> {
        let bytes = serde_json::to_vec_pretty(file)?;
        write_atomic_private(&self.pairings_path(), &bytes)
    }

    pub fn create_pairing(
        &self,
        label: &str,
        extension_id: &str,
        browser_profile: &str,
    ) -> Result<(ClientPairing, String), LibraryError> {
        let mut raw = Zeroizing::new([0u8; 32]);
        fill_random(&mut *raw)?;
        let token = BASE64URL_NOPAD.encode(&*raw);
        let pairing = ClientPairing {
            id: Uuid::new_v4().to_string(),
            label: label.trim().to_string(),
            extension_id: extension_id.trim().to_string(),
            browser_profile: browser_profile.trim().to_string(),
            token_sha256: sha256_hex(&token),
            created_at: now_iso_utc(),
            revoked_at: None,
        };
        let mut file = self.read_pairings_file()?;
        file.pairings.push(pairing.clone());
        self.write_pairings_file(&file)?;
        Ok((pairing, token))
    }

    pub fn list_pairings(&self) -> Result<Vec<ClientPairing>, LibraryError> {
        Ok(self.read_pairings_file()?.pairings)
    }

    pub fn verify_pairing_token(
        &self,
        pairing_id: &str,
        token: &str,
    ) -> Result<ClientPairing, LibraryError> {
        let file = self.read_pairings_file()?;
        let computed = sha256_hex(token);
        let found = file
            .pairings
            .into_iter()
            .find(|p| p.id == pairing_id && p.revoked_at.is_none())
            .ok_or_else(|| LibraryError::Validation("Unknown or revoked client pairing.".into()))?;
        if !bool::from(found.token_sha256.as_bytes().ct_eq(computed.as_bytes())) {
            return Err(LibraryError::Validation(
                "Invalid pairing credential.".into(),
            ));
        }
        Ok(found)
    }

    pub fn revoke_pairing(&self, pairing_id: &str) -> Result<(), LibraryError> {
        let mut file = self.read_pairings_file()?;
        let target = file
            .pairings
            .iter_mut()
            .find(|p| p.id == pairing_id)
            .ok_or_else(|| LibraryError::NotFound(format!("Pairing '{pairing_id}' not found.")))?;
        target.revoked_at = Some(now_iso_utc());
        self.write_pairings_file(&file)
    }

    // --- Internal encryption helpers ---

    fn encrypt_entries_with(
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

    fn decrypt_entries_with(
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
            out.push(entry);
        }
        Ok(out)
    }

    fn encrypt_bindings_with(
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

    fn decrypt_bindings_with(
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
            out.push(binding);
        }
        Ok(out)
    }

    fn encrypt_totp_with(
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

    fn decrypt_totp_with(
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

/// In-memory unlocked vault session. Zeroizes the root key immediately on lock or Drop.
pub struct VaultSession {
    vault_id: String,
    salt: [u8; 16],
    root_key: Option<Zeroizing<[u8; 32]>>,
    idle_timeout: Duration,
    last_activity: Instant,
}

impl VaultSession {
    fn open(
        vault_id: String,
        salt: [u8; 16],
        root_key: Zeroizing<[u8; 32]>,
        idle_timeout: Duration,
    ) -> Self {
        Self {
            vault_id,
            salt,
            root_key: Some(root_key),
            idle_timeout,
            last_activity: Instant::now(),
        }
    }

    pub fn vault_id(&self) -> &str {
        &self.vault_id
    }

    pub fn is_locked(&mut self) -> bool {
        if self.root_key.is_none() {
            return true;
        }
        if self.last_activity.elapsed() >= self.idle_timeout {
            self.lock();
            return true;
        }
        false
    }

    /// Touch activity ONLY on explicit user secret operations, never on passive status polling.
    pub fn touch(&mut self) {
        if self.root_key.is_some() {
            self.last_activity = Instant::now();
        }
    }

    pub fn lock(&mut self) {
        self.root_key = None;
        self.salt.zeroize();
    }

    fn update_salt(&mut self, next: [u8; 16]) {
        self.salt = next;
    }

    fn ensure_active(&mut self) -> Result<(), LibraryError> {
        if self.is_locked() {
            return Err(LibraryError::Validation("Vault is locked.".into()));
        }
        self.touch();
        Ok(())
    }

    fn root_key_copy(&self) -> Result<Zeroizing<[u8; 32]>, LibraryError> {
        self.root_key
            .as_ref()
            .map(|k| Zeroizing::new(**k))
            .ok_or_else(|| LibraryError::Validation("Vault is locked.".into()))
    }
}

impl Drop for VaultSession {
    fn drop(&mut self) {
        self.lock();
    }
}

fn validate_passphrase(passphrase: &str) -> Result<(), LibraryError> {
    if passphrase.chars().count() < MIN_PASSPHRASE_CHARS {
        return Err(LibraryError::Validation(format!(
            "Master passphrase must be at least {MIN_PASSPHRASE_CHARS} characters."
        )));
    }
    if passphrase.len() > MAX_PASSPHRASE_BYTES {
        return Err(LibraryError::Validation(
            "Master passphrase is too long.".into(),
        ));
    }
    Ok(())
}

fn decode_salt(raw: &str) -> Result<[u8; 16], LibraryError> {
    let bytes = BASE64URL_NOPAD
        .decode(raw.as_bytes())
        .map_err(|_| LibraryError::Validation("Corrupt vault salt.".into()))?;
    if bytes.len() != 16 {
        return Err(LibraryError::Validation(
            "Invalid vault salt length.".into(),
        ));
    }
    let mut out = [0u8; 16];
    out.copy_from_slice(&bytes);
    Ok(out)
}

fn rebuild_page_counts(
    entries: &[CredentialEntry],
    bindings: &[PageBinding],
) -> BTreeMap<String, PageCredentialCount> {
    let by_id: HashMap<&str, EntryKind> = entries
        .iter()
        .map(|e| (e.id.as_str(), e.kind.clone()))
        .collect();
    let mut counts: BTreeMap<String, PageCredentialCount> = BTreeMap::new();
    for binding in bindings {
        let Some(kind) = by_id.get(binding.entry_id.as_str()) else {
            continue;
        };
        let entry = counts.entry(binding.page_id.clone()).or_default();
        match kind {
            EntryKind::Login | EntryKind::Sso => entry.login_count += 1,
            EntryKind::SensitiveNote => entry.has_sensitive_note = true,
        }
    }
    counts
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn fast_kdf() -> KdfParams {
        KdfParams {
            memory_kib: 1024,
            iterations: 1,
            parallelism: 1,
        }
    }

    #[test]
    fn rfc6238_appendix_b_totp_test_vectors() {
        // Official RFC 6238 Appendix B test secrets & vectors (8 digits, 30s period).
        let secret_sha1 = b"12345678901234567890";
        let secret_sha256 = b"12345678901234567890123456789012";
        let secret_sha512 = b"1234567890123456789012345678901234567890123456789012345678901234";

        assert_eq!(
            totp_code_at(secret_sha1, 59, 30, 8, TotpAlgorithm::Sha1).unwrap(),
            "94287082"
        );
        assert_eq!(
            totp_code_at(secret_sha256, 59, 30, 8, TotpAlgorithm::Sha256).unwrap(),
            "46119246"
        );
        assert_eq!(
            totp_code_at(secret_sha512, 59, 30, 8, TotpAlgorithm::Sha512).unwrap(),
            "90693936"
        );
        assert_eq!(
            totp_code_at(secret_sha1, 1_111_111_109, 30, 8, TotpAlgorithm::Sha1).unwrap(),
            "07081804"
        );
        assert_eq!(
            totp_code_at(secret_sha1, 1_234_567_890, 30, 8, TotpAlgorithm::Sha1).unwrap(),
            "89005924"
        );
    }

    #[test]
    fn exact_https_origin_policy_rejects_http_wildcards_and_subdomains() {
        assert_eq!(
            normalize_https_origin("https://Login.Example.TEST:443/auth").unwrap(),
            "https://login.example.test"
        );
        assert_eq!(
            normalize_https_origin("https://login.example.test:8443/auth").unwrap(),
            "https://login.example.test:8443"
        );
        assert!(normalize_https_origin("http://login.example.test").is_err());
        assert!(normalize_https_origin("https://*.example.test").is_err());
        assert!(normalize_https_origin("https://user:pass@login.example.test").is_err());

        let approved = vec!["https://login.example.test".to_string()];
        assert!(origin_matches_approved(
            "https://login.example.test/sign-in",
            &approved
        ));
        assert!(!origin_matches_approved(
            "http://login.example.test/sign-in",
            &approved
        ));
        assert!(!origin_matches_approved(
            "https://sub.login.example.test/sign-in",
            &approved
        ));
        assert!(!origin_matches_approved(
            "https://login.example.test:8443/sign-in",
            &approved
        ));
    }

    #[test]
    fn generator_enforces_144_bit_default_and_constraints() {
        let default_pw = generate_secret(&GeneratorPolicy::default()).unwrap();
        assert_eq!(default_pw.value.len(), 24);
        assert_eq!(default_pw.entropy_bits, 144.0);
        assert!(!default_pw.below_recommended_floor);

        let constrained = generate_secret(&GeneratorPolicy {
            mode: GeneratorMode::Random,
            length: 16,
            require_upper: true,
            require_lower: true,
            require_digit: true,
            require_symbol: true,
            words: 6,
        })
        .unwrap();
        assert_eq!(constrained.value.len(), 16);
        assert!(constrained.below_recommended_floor);
        assert!(constrained.warning.is_some());
        assert!(constrained.value.bytes().any(|b| b.is_ascii_uppercase()));
        assert!(constrained.value.bytes().any(|b| b.is_ascii_lowercase()));
        assert!(constrained.value.bytes().any(|b| b.is_ascii_digit()));
        assert!(constrained.value.bytes().any(|b| b == b'-' || b == b'_'));

        let phrase = generate_secret(&GeneratorPolicy {
            mode: GeneratorMode::Passphrase,
            words: 6,
            ..GeneratorPolicy::default()
        })
        .unwrap();
        assert_eq!(phrase.value.split('-').count(), 6);
    }

    #[test]
    fn vault_encrypts_at_rest_supports_recovery_totp_replay_and_backup_restore() {
        let dir = TempDir::new().unwrap();
        let store = CredentialStore::with_test_kdf(dir.path());
        let (recovery_key, mut session) = store
            .init_vault("correct-horse-local-pass", fast_kdf())
            .unwrap();

        let created = store
            .upsert_entry(
                &mut session,
                CredentialEntry {
                    id: String::new(),
                    kind: EntryKind::Login,
                    label: "Acme Prod Admin".into(),
                    username: Some("ops-admin@acme.example".into()),
                    password: Some("canary-vault-secret-991".into()),
                    pending_password: None,
                    login_url: Some("https://login.acme.example/auth".into()),
                    approved_origins: vec![],
                    tenant_hint: Some("prod-us".into()),
                    secure_note: Some("canary-sensitive-note-772".into()),
                    created_at: String::new(),
                    updated_at: String::new(),
                },
            )
            .unwrap();
        store
            .bind_entry_to_page(&mut session, "page-1", &created.id, true)
            .unwrap();

        // Raw vault file on disk must NEVER contain plaintext secrets or usernames.
        let disk_raw = fs::read_to_string(store.vault_path()).unwrap();
        assert!(!disk_raw.contains("canary-vault-secret-991"));
        assert!(!disk_raw.contains("canary-sensitive-note-772"));
        assert!(!disk_raw.contains("ops-admin@acme.example"));
        assert!(!disk_raw.contains("Acme Prod Admin"));

        // Public counts are available even without an unlocked session.
        let counts = store.public_page_counts().unwrap();
        assert_eq!(counts["page-1"].login_count, 1);

        // Enable TOTP, test valid code, replay rejection, wrong code, and recovery unlock.
        let totp_secret = generate_totp_secret_b32().unwrap();
        let raw_secret = BASE32_NOPAD.decode(totp_secret.as_bytes()).unwrap();
        let t0 = 1_700_000_010u64;
        let code0 = totp_code_at(&raw_secret, t0, 30, 6, TotpAlgorithm::Sha1).unwrap();
        store
            .enable_totp(&mut session, &totp_secret, &code0, t0)
            .unwrap();
        session.lock();
        assert!(session.is_locked());

        // Reusing the enrollment step fails (replay protection).
        assert!(
            store
                .unlock_with_passphrase_at("correct-horse-local-pass", Some(&code0), t0)
                .is_err()
        );

        // Next 30s step unlocks cleanly.
        let t1 = t0 + 30;
        let code1 = totp_code_at(&raw_secret, t1, 30, 6, TotpAlgorithm::Sha1).unwrap();
        let mut unlocked = store
            .unlock_with_passphrase_at("correct-horse-local-pass", Some(&code1), t1)
            .unwrap();
        let matches = store
            .entries_for_origin(&mut unlocked, "https://login.acme.example/sign-in")
            .unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(
            matches[0].password.as_deref(),
            Some("canary-vault-secret-991")
        );

        // Export encrypted backup and restore into a clean directory.
        let backup_path = dir.path().join("tablibrary-backup.vault");
        store.export_encrypted_backup(&backup_path).unwrap();
        let clean_dir = TempDir::new().unwrap();
        let clean_store = CredentialStore::with_test_kdf(clean_dir.path());
        assert!(
            clean_store
                .restore_encrypted_backup(&backup_path, Some("wrong-passphrase"))
                .is_err()
        );
        clean_store
            .restore_encrypted_backup(&backup_path, Some("correct-horse-local-pass"))
            .unwrap();
        let mut recovered = clean_store.unlock_with_recovery_key(&recovery_key).unwrap();
        assert_eq!(clean_store.list_entries(&mut recovered).unwrap().len(), 1);
    }
}
