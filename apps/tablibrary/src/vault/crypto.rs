// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Key derivation, authenticated encryption, recovery keys, and salts.

use crate::model::LibraryError;
use crate::presence::PRESENCE_NAME;
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use data_encoding::{BASE32_NOPAD, BASE64URL_NOPAD};
use hkdf::Hkdf;
use sha2::Sha256;
use zeroize::Zeroizing;

use super::{
    EncryptedBlob, KdfParams, MAX_PASSPHRASE_BYTES, MIN_PASSPHRASE_CHARS, VAULT_FORMAT_VERSION,
    VaultFile, fill_random,
};

pub(super) fn format_recovery_key(raw: &[u8; 32]) -> String {
    let b32 = BASE32_NOPAD.encode(raw);
    b32.as_bytes()
        .chunks(4)
        .map(|chunk| std::str::from_utf8(chunk).unwrap_or(""))
        .collect::<Vec<_>>()
        .join("-")
}

pub(super) fn parse_recovery_key(input: &str) -> Result<Zeroizing<[u8; 32]>, LibraryError> {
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

pub(super) fn derive_passphrase_kek(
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

pub(super) fn derive_hkdf_subkey(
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

pub(super) fn encrypt_aead(
    key: &[u8; 32],
    plaintext: &[u8],
    aad: &[u8],
) -> Result<EncryptedBlob, LibraryError> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| LibraryError::Other("Cipher init failed.".into()))?;
    let mut nonce_bytes = [0u8; 12];
    fill_random(&mut nonce_bytes)?;
    let nonce = Nonce::from(nonce_bytes);
    let ciphertext = cipher
        .encrypt(
            &nonce,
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

pub(super) fn decrypt_aead(
    key: &[u8; 32],
    blob: &EncryptedBlob,
    aad: &[u8],
) -> Result<Zeroizing<Vec<u8>>, LibraryError> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| LibraryError::Other("Cipher init failed.".into()))?;
    let nonce_bytes = BASE64URL_NOPAD
        .decode(blob.nonce.as_bytes())
        .map_err(|_| LibraryError::Validation("Corrupt vault nonce.".into()))?;
    let nonce = Nonce::try_from(nonce_bytes.as_slice())
        .map_err(|_| LibraryError::Validation("Invalid vault nonce length.".into()))?;
    let ct = BASE64URL_NOPAD
        .decode(blob.ciphertext.as_bytes())
        .map_err(|_| LibraryError::Validation("Corrupt vault ciphertext.".into()))?;
    let pt = cipher
        .decrypt(&nonce, Payload { msg: &ct, aad })
        .map_err(|_| {
            LibraryError::Validation(
                "Vault decryption failed (wrong key or corrupted data).".into(),
            )
        })?;
    Ok(Zeroizing::new(pt))
}

pub(super) fn validate_passphrase(passphrase: &str) -> Result<(), LibraryError> {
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

pub(super) fn unwrap_root_with_passphrase(
    vf: &VaultFile,
    salt: &[u8; 16],
    passphrase: &str,
) -> Result<Zeroizing<[u8; 32]>, LibraryError> {
    let kek = derive_passphrase_kek(passphrase, salt, vf.kdf)?;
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
    Ok(root_key)
}

pub(super) fn quick_unlock_aad(vault_id: &str, expires_epoch: u64) -> String {
    format!("tablibrary:vault:v{VAULT_FORMAT_VERSION}:{vault_id}:wrap:quick-unlock:{expires_epoch}")
}

pub(super) fn quick_unlock_needs_passphrase() -> LibraryError {
    LibraryError::Validation(format!(
        "Enter your master passphrase. {PRESENCE_NAME} unlock needs it at least every 30 days."
    ))
}

pub(super) fn decode_salt(raw: &str) -> Result<[u8; 16], LibraryError> {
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

pub(super) fn restore_library_mismatch() -> LibraryError {
    LibraryError::Conflict(
        "Backup links do not match this library. Restore the matching SQLite backup first or use --entries-only.".into()
    )
}
