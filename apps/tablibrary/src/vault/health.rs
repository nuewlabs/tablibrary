// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Password health computed in an unlocked session. Findings carry only
//! entry ids and ratings; no password, hash, or length leaves this module.

use serde::Serialize;
use std::collections::HashMap;

use super::{CredentialEntry, EntryKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PasswordStrength {
    Weak,
    Fair,
    Strong,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryHealth {
    pub id: String,
    /// `None` for SSO logins and logins without a password.
    pub strength: Option<PasswordStrength>,
    /// Other entries that store the same password.
    pub reused_with: Vec<String>,
    pub has_totp: bool,
}

/// Estimated guessing effort below which a password is weak or fair.
const WEAK_BITS: f64 = 40.0;
const STRONG_BITS: f64 = 64.0;

/// Frequently leaked passwords and base words that make any variant weak.
const COMMON: &[&str] = &[
    "password",
    "passw0rd",
    "123456",
    "12345678",
    "123456789",
    "1234567890",
    "qwerty",
    "qwertyuiop",
    "abc123",
    "111111",
    "letmein",
    "welcome",
    "admin",
    "iloveyou",
    "monkey",
    "dragon",
    "football",
    "baseball",
    "sunshine",
    "princess",
    "master",
    "login",
    "secret",
    "changeme",
    "trustno1",
    "starwars",
    "superman",
    "whatever",
    "shadow",
    "michael",
];

pub fn password_health(entries: &[CredentialEntry]) -> Vec<EntryHealth> {
    let mut by_password: HashMap<&str, Vec<&str>> = HashMap::new();
    for e in entries {
        if let Some(p) = login_password(e) {
            by_password.entry(p).or_default().push(&e.id);
        }
    }
    entries
        .iter()
        .filter(|e| matches!(e.kind, EntryKind::Login | EntryKind::Sso))
        .map(|e| {
            let password = login_password(e);
            EntryHealth {
                id: e.id.clone(),
                strength: password.map(password_strength),
                reused_with: password
                    .and_then(|p| by_password.get(p))
                    .map(|ids| {
                        ids.iter()
                            .filter(|id| **id != e.id)
                            .map(|id| id.to_string())
                            .collect()
                    })
                    .unwrap_or_default(),
                has_totp: e.totp.is_some(),
            }
        })
        .collect()
}

fn login_password(entry: &CredentialEntry) -> Option<&str> {
    match (&entry.kind, entry.password.as_deref()) {
        (EntryKind::Login, Some(p)) if !p.is_empty() => Some(p),
        _ => None,
    }
}

/// Rates a password by estimated guessing effort: character-pool entropy
/// over the length, with repeats and keyboard or alphabet runs counted as a
/// fraction of a character, and common base words rated weak.
pub fn password_strength(password: &str) -> PasswordStrength {
    if is_common(password) {
        return PasswordStrength::Weak;
    }
    let (mut lower, mut upper, mut digit, mut symbol, mut other) =
        (false, false, false, false, false);
    let mut effective = 0.0;
    let mut prev: Option<char> = None;
    for c in password.chars() {
        match c {
            'a'..='z' => lower = true,
            'A'..='Z' => upper = true,
            '0'..='9' => digit = true,
            c if c.is_ascii() => symbol = true,
            _ => other = true,
        }
        let predictable = prev.is_some_and(|p| (c as i64 - p as i64).abs() <= 1);
        effective += if predictable { 0.25 } else { 1.0 };
        prev = Some(c);
    }
    let pool = [
        (lower, 26.0),
        (upper, 26.0),
        (digit, 10.0),
        (symbol, 33.0),
        (other, 100.0),
    ]
    .iter()
    .filter(|(present, _)| *present)
    .map(|(_, size)| size)
    .sum::<f64>()
    .max(1.0);
    let bits = effective * f64::log2(pool);
    if bits < WEAK_BITS {
        PasswordStrength::Weak
    } else if bits < STRONG_BITS {
        PasswordStrength::Fair
    } else {
        PasswordStrength::Strong
    }
}

/// True when the password, lowercased and stripped of trailing digits and
/// symbols, is a common password or base word.
fn is_common(password: &str) -> bool {
    let lower = password.to_lowercase();
    let base = lower.trim_end_matches(|c: char| !c.is_alphabetic());
    COMMON.contains(&lower.as_str()) || (!base.is_empty() && COMMON.contains(&base))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn login(id: &str, password: Option<&str>, totp: bool) -> CredentialEntry {
        CredentialEntry {
            id: id.into(),
            kind: EntryKind::Login,
            label: id.into(),
            username: None,
            password: password.map(Into::into),
            pending_password: None,
            previous_passwords: Vec::new(),
            login_url: None,
            approved_origins: Vec::new(),
            match_path_prefix: None,
            tenant_hint: None,
            secure_note: None,
            totp: totp.then(|| "otpauth://totp/?secret=X".into()),
            secret: None,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn strength_penalizes_common_words_runs_and_short_passwords() {
        for weak in [
            "Password123!",
            "letmein",
            "aaaaaaaaaaaaaaaa",
            "abcdefgh12345",
            "Tr0ub4",
        ] {
            assert_eq!(password_strength(weak), PasswordStrength::Weak, "{weak}");
        }
        assert_eq!(password_strength("Kq7#mZp2x"), PasswordStrength::Fair);
        for strong in [
            "correct horse battery staple",
            "v9$Lq2!rX7@pZ4&kM1^w",
            "Ügé-Ñø€-ß字-Ωπ",
        ] {
            assert_eq!(
                password_strength(strong),
                PasswordStrength::Strong,
                "{strong}"
            );
        }
    }

    #[test]
    fn health_reports_reuse_and_totp_without_secrets() {
        let entries = [
            login("a", Some("shared-Secret-9x"), true),
            login("b", Some("shared-Secret-9x"), false),
            login("c", Some("unique-Q8#vLm2!pZ"), false),
            login("d", None, false),
        ];
        let report = password_health(&entries);
        assert_eq!(report[0].reused_with, ["b"]);
        assert_eq!(report[1].reused_with, ["a"]);
        assert!(report[2].reused_with.is_empty());
        assert_eq!(report[3].strength, None);
        assert!(report[0].has_totp && !report[1].has_totp);
        let json = serde_json::to_string(&report).unwrap();
        assert!(!json.contains("shared-Secret"), "{json}");
    }
}
