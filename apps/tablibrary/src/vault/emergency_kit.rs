// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! The emergency kit: every vault entry encrypted under a separate kit
//! passphrase inside one HTML file that a trusted person opens offline in any
//! browser. The browser decrypts it with Web Crypto (PBKDF2-SHA256 and
//! AES-256-GCM), so the file needs neither TabLibrary nor a network.

use crate::model::LibraryError;
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use data_encoding::BASE64;
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use super::secrets::fill_random;
use super::{CredentialEntry, CredentialStore, EntryKind, MAX_PASSPHRASE_BYTES, VaultSession};

/// OWASP's 2023 minimum for PBKDF2-HMAC-SHA256; browsers offer no Argon2.
pub const EMERGENCY_KIT_ITERATIONS: u32 = 600_000;
pub const MIN_KIT_PASSPHRASE_CHARS: usize = 12;
const KIT_AAD: &[u8] = b"tablibrary:emergency-kit:v1";
const TEMPLATE: &str = include_str!("emergency_kit.html");
const STYLE_SLOT: (&str, &str) = ("<style>", "</style>");
const SCRIPT_SLOT: (&str, &str) = ("<script>", "</script>");

/// The finished kit file and how many entries it holds.
pub struct EmergencyKit {
    pub filename: String,
    pub html: Zeroizing<String>,
    pub entries: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct KitEntry<'a> {
    kind: &'a EntryKind,
    label: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    username: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    password: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    totp: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    secret: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<&'a str>,
}

impl<'a> From<&'a CredentialEntry> for KitEntry<'a> {
    fn from(e: &'a CredentialEntry) -> Self {
        Self {
            kind: &e.kind,
            label: &e.label,
            username: e.username.as_deref(),
            password: e.password.as_deref(),
            url: e
                .login_url
                .as_deref()
                .or_else(|| e.approved_origins.first().map(String::as_str)),
            totp: e.totp.as_deref(),
            secret: e.secret.as_deref(),
            note: e.secure_note.as_deref(),
        }
    }
}

pub fn validate_kit_passphrase(passphrase: &str) -> Result<(), LibraryError> {
    if passphrase.chars().count() < MIN_KIT_PASSPHRASE_CHARS {
        return Err(LibraryError::Validation(format!(
            "The kit passphrase must be at least {MIN_KIT_PASSPHRASE_CHARS} characters."
        )));
    }
    if passphrase.len() > MAX_PASSPHRASE_BYTES {
        return Err(LibraryError::Validation(
            "The kit passphrase is too long.".into(),
        ));
    }
    Ok(())
}

fn derive_kit_key(passphrase: &str, salt: &[u8], iterations: u32) -> Zeroizing<[u8; 32]> {
    let mut key = Zeroizing::new([0u8; 32]);
    pbkdf2::pbkdf2_hmac::<Sha256>(passphrase.as_bytes(), salt, iterations, &mut *key);
    key
}

fn csp_hash(source: &str) -> String {
    format!(
        "'sha256-{}'",
        BASE64.encode(&Sha256::digest(source.as_bytes()))
    )
}

fn slot_body<'t>(template: &'t str, (open, close): (&str, &str)) -> &'t str {
    let start = template.find(open).expect("template slot opens") + open.len();
    let end = start + template[start..].find(close).expect("template slot closes");
    &template[start..end]
}

/// Encrypts `entries` under `passphrase` and returns the kit's HTML.
pub(super) fn build_kit_html(
    entries: &[CredentialEntry],
    passphrase: &str,
    created_at: &str,
    iterations: u32,
) -> Result<Zeroizing<String>, LibraryError> {
    validate_kit_passphrase(passphrase)?;
    let kit_entries: Vec<KitEntry> = entries.iter().map(KitEntry::from).collect();
    let plaintext = Zeroizing::new(serde_json::to_vec(&json!({
        "createdAt": created_at,
        "entries": kit_entries,
    }))?);
    let mut salt = [0u8; 16];
    fill_random(&mut salt)?;
    let mut iv = [0u8; 12];
    fill_random(&mut iv)?;
    let key = derive_kit_key(passphrase, &salt, iterations);
    let ciphertext = Aes256Gcm::new_from_slice(&*key)
        .map_err(|_| LibraryError::Other("Cipher init failed.".into()))?
        .encrypt(
            &Nonce::from(iv),
            Payload {
                msg: &plaintext,
                aad: KIT_AAD,
            },
        )
        .map_err(|_| LibraryError::Other("Encryption failed.".into()))?;
    let envelope = json!({
        "v": 1,
        "kdf": "PBKDF2-SHA256",
        "iterations": iterations,
        "salt": BASE64.encode(&salt),
        "iv": BASE64.encode(&iv),
        "aad": String::from_utf8_lossy(KIT_AAD),
        "ciphertext": BASE64.encode(&ciphertext),
        "createdAt": created_at,
    });
    // Browsers hash script and style text after the HTML parser turns CRLF
    // into LF, so a CRLF checkout must not change the hashed bytes.
    let template = TEMPLATE.replace("\r\n", "\n");
    // The envelope holds only base64 and an ISO date, so it cannot close the
    // surrounding script element.
    let csp = format!(
        "default-src 'none'; script-src {}; style-src {}; base-uri 'none'; form-action 'none'",
        csp_hash(slot_body(&template, SCRIPT_SLOT)),
        csp_hash(slot_body(&template, STYLE_SLOT)),
    );
    Ok(Zeroizing::new(
        template
            .replace("{{CSP}}", &csp)
            .replace("{{CREATED}}", &created_at[..created_at.len().min(10)])
            .replace("{{KIT}}", &envelope.to_string()),
    ))
}

impl CredentialStore {
    /// Builds an emergency kit with every entry in the unlocked vault. The
    /// kit passphrase must differ from the master passphrase.
    pub fn create_emergency_kit(
        &self,
        session: &mut VaultSession,
        kit_passphrase: &str,
        created_at: &str,
    ) -> Result<EmergencyKit, LibraryError> {
        validate_kit_passphrase(kit_passphrase)?;
        if self.verify_passphrase(kit_passphrase).is_ok() {
            return Err(LibraryError::Validation(
                "Choose a kit passphrase that differs from your master passphrase.".into(),
            ));
        }
        let entries = self.list_entries(session)?;
        let html = build_kit_html(
            &entries,
            kit_passphrase,
            created_at,
            EMERGENCY_KIT_ITERATIONS,
        )?;
        Ok(EmergencyKit {
            filename: format!(
                "tablibrary-emergency-kit-{}.html",
                &created_at[..created_at.len().min(10)]
            ),
            html,
            entries: entries.len(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(kind: EntryKind, label: &str) -> CredentialEntry {
        let mut e = CredentialEntry {
            id: label.into(),
            kind,
            label: label.into(),
            username: Some("ada".into()),
            password: Some("canary-kit-password".into()),
            pending_password: None,
            previous_passwords: Vec::new(),
            login_url: Some("https://example.com/login".into()),
            approved_origins: vec!["https://example.com".into()],
            match_path_prefix: None,
            tenant_hint: None,
            secure_note: None,
            totp: None,
            secret: None,
            created_at: String::new(),
            updated_at: String::new(),
        };
        if e.kind == EntryKind::ApiToken {
            e.password = None;
            e.secret = Some("canary-kit-token".into());
        }
        e
    }

    fn envelope(html: &str) -> serde_json::Value {
        let start = html.find("id=\"kit\">").unwrap() + "id=\"kit\">".len();
        let end = start + html[start..].find("</script>").unwrap();
        serde_json::from_str(&html[start..end]).unwrap()
    }

    #[test]
    fn kit_decrypts_with_its_passphrase_and_hides_every_secret() {
        let entries = [
            entry(EntryKind::Login, "Example"),
            entry(EntryKind::ApiToken, "CI token"),
        ];
        let html = build_kit_html(
            &entries,
            "correct horse battery",
            "2026-12-29T10:00:00Z",
            1_000,
        )
        .unwrap();
        assert!(!html.contains("canary-kit"), "secrets are encrypted");
        assert!(!html.contains("Example"), "labels are encrypted too");
        assert!(html.contains("default-src 'none'"));
        assert!(!html.contains("{{"), "every placeholder is filled");

        let env = envelope(&html);
        let decode = |k: &str| BASE64.decode(env[k].as_str().unwrap().as_bytes()).unwrap();
        let key = derive_kit_key("correct horse battery", &decode("salt"), 1_000);
        let iv: [u8; 12] = decode("iv").try_into().unwrap();
        let cipher = Aes256Gcm::new_from_slice(&*key).unwrap();
        let ct = decode("ciphertext");
        let plain = cipher
            .decrypt(
                &Nonce::from(iv),
                Payload {
                    msg: &ct,
                    aad: KIT_AAD,
                },
            )
            .unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&plain).unwrap();
        assert_eq!(payload["entries"][0]["password"], "canary-kit-password");
        assert_eq!(payload["entries"][1]["kind"], "api-token");
        assert_eq!(payload["entries"][1]["secret"], "canary-kit-token");

        let wrong = derive_kit_key("wrong horse battery", &decode("salt"), 1_000);
        let wrong_cipher = Aes256Gcm::new_from_slice(&*wrong).unwrap();
        assert!(
            wrong_cipher
                .decrypt(
                    &Nonce::from(iv),
                    Payload {
                        msg: &ct,
                        aad: KIT_AAD
                    }
                )
                .is_err()
        );
    }

    #[test]
    fn kit_csp_allows_only_its_own_script_and_style() {
        let html = build_kit_html(&[], "correct horse battery", "2026-12-29", 1_000).unwrap();
        assert!(!html.contains('\r'));
        let template = TEMPLATE.replace("\r\n", "\n");
        let script = slot_body(&template, SCRIPT_SLOT);
        let style = slot_body(&template, STYLE_SLOT);
        assert!(html.contains(&csp_hash(script)));
        assert!(html.contains(&csp_hash(style)));
        assert!(script.contains("crypto.subtle"));
    }

    #[test]
    fn kit_passphrase_must_be_long_enough() {
        assert!(build_kit_html(&[], "short", "2026-12-29", 1_000).is_err());
    }
}
