// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! One-time code (TOTP) secrets stored on logins: parsing the setup key or
//! `otpauth://` URI a site provides, and computing the current code.

use crate::model::LibraryError;
use data_encoding::BASE32_NOPAD;
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;
use zeroize::Zeroizing;

use super::{TotpAlgorithm, totp_code_at};

/// Shortest secret accepted, in bytes (80 bits, the common legacy size).
const MIN_SECRET_BYTES: usize = 10;

pub struct LoginTotp {
    secret: Zeroizing<Vec<u8>>,
    digits: u32,
    period: u64,
    algorithm: TotpAlgorithm,
}

/// The current code and how many seconds it stays valid.
pub struct LoginTotpCode {
    pub code: String,
    pub period: u64,
    pub expires_in: u64,
}

impl LoginTotp {
    /// Parses a base32 setup key (spaces and padding allowed) or an
    /// `otpauth://totp/` URI.
    pub fn parse(input: &str) -> Result<Self, LibraryError> {
        let input = input.trim();
        if input
            .get(..10)
            .is_some_and(|p| p.eq_ignore_ascii_case("otpauth://"))
        {
            return Self::parse_uri(input);
        }
        Ok(Self {
            secret: decode_secret(input)?,
            digits: 6,
            period: 30,
            algorithm: TotpAlgorithm::Sha1,
        })
    }

    fn parse_uri(input: &str) -> Result<Self, LibraryError> {
        let invalid = || LibraryError::Validation("One-time code link is not valid.".into());
        let url = Url::parse(input).map_err(|_| invalid())?;
        if !url
            .host_str()
            .is_some_and(|h| h.eq_ignore_ascii_case("totp"))
        {
            return Err(LibraryError::Validation(
                "Only time-based one-time codes (TOTP) are supported.".into(),
            ));
        }
        let mut totp = Self {
            secret: Zeroizing::new(Vec::new()),
            digits: 6,
            period: 30,
            algorithm: TotpAlgorithm::Sha1,
        };
        let mut has_secret = false;
        for (key, value) in url.query_pairs() {
            match key.to_ascii_lowercase().as_str() {
                "secret" => {
                    totp.secret = decode_secret(&Zeroizing::new(value.into_owned()))?;
                    has_secret = true;
                }
                "digits" => {
                    totp.digits = value
                        .parse()
                        .ok()
                        .filter(|d| (6..=8).contains(d))
                        .ok_or_else(|| {
                            LibraryError::Validation(
                                "One-time codes must have 6 to 8 digits.".into(),
                            )
                        })?;
                }
                "period" => {
                    totp.period = value
                        .parse()
                        .ok()
                        .filter(|p| (1..=300).contains(p))
                        .ok_or_else(|| {
                            LibraryError::Validation(
                                "One-time code period must be 1 to 300 seconds.".into(),
                            )
                        })?;
                }
                "algorithm" => {
                    totp.algorithm = match value.to_ascii_uppercase().as_str() {
                        "SHA1" => TotpAlgorithm::Sha1,
                        "SHA256" => TotpAlgorithm::Sha256,
                        "SHA512" => TotpAlgorithm::Sha512,
                        _ => {
                            return Err(LibraryError::Validation(
                                "One-time code algorithm must be SHA1, SHA256, or SHA512.".into(),
                            ));
                        }
                    };
                }
                _ => {}
            }
        }
        if !has_secret {
            return Err(LibraryError::Validation(
                "One-time code link has no secret.".into(),
            ));
        }
        Ok(totp)
    }

    /// Stored form: secret and parameters only, without the issuer or account
    /// label, which the login already carries.
    pub fn canonical(&self) -> Zeroizing<String> {
        let algorithm = match self.algorithm {
            TotpAlgorithm::Sha1 => "SHA1",
            TotpAlgorithm::Sha256 => "SHA256",
            TotpAlgorithm::Sha512 => "SHA512",
        };
        let secret = Zeroizing::new(BASE32_NOPAD.encode(&self.secret));
        Zeroizing::new(format!(
            "otpauth://totp/?secret={}&algorithm={algorithm}&digits={}&period={}",
            *secret, self.digits, self.period
        ))
    }

    pub fn code_at(&self, unix_seconds: u64) -> Result<LoginTotpCode, LibraryError> {
        Ok(LoginTotpCode {
            code: totp_code_at(
                &self.secret,
                unix_seconds,
                self.period,
                self.digits,
                self.algorithm,
            )?,
            period: self.period,
            expires_in: self.period - unix_seconds % self.period,
        })
    }

    pub fn current_code(&self) -> Result<LoginTotpCode, LibraryError> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| LibraryError::Other("System clock is before 1970.".into()))?;
        self.code_at(now.as_secs())
    }
}

fn decode_secret(input: &str) -> Result<Zeroizing<Vec<u8>>, LibraryError> {
    let cleaned: Zeroizing<String> = Zeroizing::new(
        input
            .chars()
            .filter(|c| !c.is_whitespace() && *c != '-' && *c != '=')
            .map(|c| c.to_ascii_uppercase())
            .collect(),
    );
    let secret = BASE32_NOPAD
        .decode(cleaned.as_bytes())
        .map(Zeroizing::new)
        .map_err(|_| {
            LibraryError::Validation(
                "One-time code secret must be a base32 setup key or an otpauth:// link.".into(),
            )
        })?;
    if secret.len() < MIN_SECRET_BYTES {
        return Err(LibraryError::Validation(
            "One-time code secret is too short.".into(),
        ));
    }
    Ok(secret)
}

#[cfg(test)]
mod tests {
    use super::*;

    // RFC 6238 Appendix B test secret ("12345678901234567890").
    const RFC_SECRET_B32: &str = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

    #[test]
    fn setup_key_and_uri_produce_rfc_6238_codes() {
        let key = LoginTotp::parse("gezd gnbv gy3t qojq gezd gnbv gy3t qojq").unwrap();
        let code = key.code_at(59).unwrap();
        assert_eq!(code.code, "287082");
        assert_eq!(code.expires_in, 1);

        let uri = LoginTotp::parse(&format!(
            "otpauth://totp/Acme:alice?secret={RFC_SECRET_B32}&issuer=Acme&digits=8&period=30&algorithm=SHA1"
        ))
        .unwrap();
        assert_eq!(uri.code_at(1_111_111_109).unwrap().code, "07081804");
    }

    #[test]
    fn canonical_form_round_trips_parameters_without_labels() {
        let parsed = LoginTotp::parse(&format!(
            "OTPAUTH://totp/Acme:alice?secret={RFC_SECRET_B32}&issuer=Acme&digits=8&period=60&algorithm=sha256"
        ))
        .unwrap();
        let canonical = parsed.canonical();
        assert_eq!(
            canonical.as_str(),
            format!("otpauth://totp/?secret={RFC_SECRET_B32}&algorithm=SHA256&digits=8&period=60")
        );
        let again = LoginTotp::parse(&canonical).unwrap();
        assert_eq!(again.canonical().as_str(), canonical.as_str());
    }

    #[test]
    fn rejects_counter_codes_short_secrets_and_bad_parameters() {
        for (input, message) in [
            (
                format!("otpauth://hotp/x?secret={RFC_SECRET_B32}&counter=1"),
                "Only time-based",
            ),
            ("JBSWY3DP".to_string(), "too short"),
            ("not a key!".to_string(), "base32"),
            (
                format!("otpauth://totp/x?secret={RFC_SECRET_B32}&digits=4"),
                "6 to 8 digits",
            ),
            ("otpauth://totp/x?issuer=Acme".to_string(), "no secret"),
        ] {
            let error = LoginTotp::parse(&input).err().unwrap().to_string();
            assert!(error.contains(message), "{input}: {error}");
        }
    }
}
