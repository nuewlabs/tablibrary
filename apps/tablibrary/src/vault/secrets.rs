// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Random secrets: generated passwords, TOTP codes and QR images, and ephemeral tokens.

use crate::model::LibraryError;
use data_encoding::{BASE32_NOPAD, BASE64URL_NOPAD};
use hmac::{Hmac, Mac};
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha512};
use zeroize::{Zeroize, Zeroizing};

use super::{
    DEFAULT_PASSWORD_ALPHABET, GeneratedSecret, GeneratorMode, GeneratorPolicy,
    MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, PASSPHRASE_WORDS, TOTP_DIGITS, TOTP_PERIOD_SECONDS,
    TotpAlgorithm,
};

/// Mints a 256-bit OS-CSPRNG ephemeral session token and its SHA-256 digest.
pub fn mint_ephemeral_token() -> Result<(String, [u8; 32]), LibraryError> {
    let mut raw = [0u8; 32];
    fill_random(&mut raw)?;
    let token = BASE64URL_NOPAD.encode(&raw);
    let hash = hash_token_sha256(&token);
    raw.zeroize();
    Ok((token, hash))
}

/// Computes the SHA-256 digest of a bearer token for constant-time verification.
pub fn hash_token_sha256(token: &str) -> [u8; 32] {
    let digest = Sha256::digest(token.as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

pub(super) fn fill_random(buf: &mut [u8]) -> Result<(), LibraryError> {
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
            let mut mac = <Hmac<Sha1> as hmac::KeyInit>::new_from_slice(secret)
                .map_err(|_| LibraryError::Other("TOTP HMAC init failed.".into()))?;
            mac.update(&msg);
            mac.finalize().into_bytes().to_vec()
        }
        TotpAlgorithm::Sha256 => {
            let mut mac = <Hmac<Sha256> as hmac::KeyInit>::new_from_slice(secret)
                .map_err(|_| LibraryError::Other("TOTP HMAC init failed.".into()))?;
            mac.update(&msg);
            mac.finalize().into_bytes().to_vec()
        }
        TotpAlgorithm::Sha512 => {
            let mut mac = <Hmac<Sha512> as hmac::KeyInit>::new_from_slice(secret)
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

/// QR code for `data` as an SVG path in module units with a 4-module quiet zone.
/// Returns the full side length (including the quiet zone) and the path data.
pub fn qr_svg_path(data: &str) -> Result<(usize, String), LibraryError> {
    const QUIET: usize = 4;
    let code = qrcode::QrCode::with_error_correction_level(data, qrcode::EcLevel::M)
        .map_err(|e| LibraryError::Other(format!("QR encoding failed: {e}")))?;
    let width = code.width();
    let mut path = String::new();
    for (i, color) in code.to_colors().iter().enumerate() {
        if *color == qrcode::Color::Dark {
            let x = i % width + QUIET;
            let y = i / width + QUIET;
            path.push_str(&format!("M{x} {y}h1v1h-1z"));
        }
    }
    Ok((width + QUIET * 2, path))
}
