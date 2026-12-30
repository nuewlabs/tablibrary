// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Breach check against Have I Been Pwned's Pwned Passwords range API. Only
//! the first five hex characters of each password's SHA-1 hash leave the
//! machine; the rest of the hash is compared locally, and every response is
//! padded so its size does not hint at the prefix.

use serde::Serialize;
use sha1::{Digest, Sha1};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use zeroize::Zeroizing;

use super::{CredentialEntry, EntryKind};

const RANGE_API: &str = "https://api.pwnedpasswords.com/range/";
const PREFIX_LEN: usize = 5;
const MAX_RESPONSE_BYTES: u64 = 2 * 1024 * 1024;
const PARALLEL_REQUESTS: usize = 4;
const UNREACHABLE: &str =
    "Could not reach Have I Been Pwned. Check your internet connection and try again.";

/// Fetches the hash suffixes that share a five-character prefix.
pub trait RangeSource: Sync {
    fn range(&self, prefix: &str) -> Result<String, String>;
}

/// The live Pwned Passwords API over HTTPS.
pub struct PwnedPasswordsApi {
    agent: ureq::Agent,
}

impl PwnedPasswordsApi {
    // ring keeps the build free of a C toolchain. rustls deprecates it for
    // lacking post-quantum key exchange, which matters little for a padded,
    // k-anonymous hash prefix (and.261229.breach-check.md).
    #[allow(deprecated)]
    pub fn new() -> Self {
        let tls = ureq::tls::TlsConfig::builder()
            .provider(ureq::tls::TlsProvider::Rustls)
            .root_certs(ureq::tls::RootCerts::WebPki)
            .unversioned_rustls_crypto_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .build();
        let agent = ureq::Agent::config_builder()
            .tls_config(tls)
            .https_only(true)
            .max_redirects(0)
            .timeout_global(Some(Duration::from_secs(20)))
            .user_agent("TabLibrary-breach-check")
            .build()
            .new_agent();
        Self { agent }
    }
}

impl Default for PwnedPasswordsApi {
    fn default() -> Self {
        Self::new()
    }
}

impl RangeSource for PwnedPasswordsApi {
    fn range(&self, prefix: &str) -> Result<String, String> {
        let mut response = self
            .agent
            .get(format!("{RANGE_API}{prefix}"))
            .header("Add-Padding", "true")
            .call()
            .map_err(|err| {
                eprintln!("Breach check request failed: {err}");
                UNREACHABLE.to_string()
            })?;
        response
            .body_mut()
            .with_config()
            .limit(MAX_RESPONSE_BYTES)
            .read_to_string()
            .map_err(|err| {
                eprintln!("Breach check response unreadable: {err}");
                UNREACHABLE.to_string()
            })
    }
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BreachFinding {
    pub id: String,
    /// Times the password appears in known breaches; 0 when it does not.
    pub breach_count: u64,
}

/// Hash suffixes of the vault's login passwords, grouped by the prefix sent
/// to the API. Built inside the unlocked session; holds no password.
pub struct BreachQuery {
    by_prefix: BTreeMap<String, Vec<(String, Zeroizing<String>)>>,
}

impl BreachQuery {
    pub fn new(entries: &[CredentialEntry]) -> Self {
        let mut by_prefix: BTreeMap<String, Vec<(String, Zeroizing<String>)>> = BTreeMap::new();
        for entry in entries {
            let Some(password) = entry.password.as_deref().filter(|p| !p.is_empty()) else {
                continue;
            };
            if entry.kind != EntryKind::Login {
                continue;
            }
            let digest = Sha1::digest(password.as_bytes());
            let hex = Zeroizing::new(data_encoding::HEXUPPER.encode(&digest));
            let (prefix, suffix) = hex.split_at(PREFIX_LEN);
            by_prefix
                .entry(prefix.to_string())
                .or_default()
                .push((entry.id.clone(), Zeroizing::new(suffix.to_string())));
        }
        Self { by_prefix }
    }

    pub fn login_count(&self) -> usize {
        self.by_prefix.values().map(Vec::len).sum()
    }

    /// Looks up every prefix, a few at a time, and reports each login. Any
    /// failed request fails the whole check rather than reporting a partial
    /// result as clean.
    pub fn run(&self, source: &dyn RangeSource) -> Result<Vec<BreachFinding>, String> {
        let prefixes: Vec<&String> = self.by_prefix.keys().collect();
        let next = AtomicUsize::new(0);
        let results: Mutex<Vec<BreachFinding>> = Mutex::new(Vec::new());
        let failure: Mutex<Option<String>> = Mutex::new(None);
        std::thread::scope(|scope| {
            for _ in 0..PARALLEL_REQUESTS.min(prefixes.len()) {
                scope.spawn(|| {
                    loop {
                        if failure.lock().map(|f| f.is_some()).unwrap_or(true) {
                            return;
                        }
                        let Some(prefix) = prefixes.get(next.fetch_add(1, Ordering::Relaxed))
                        else {
                            return;
                        };
                        match source.range(prefix) {
                            Ok(body) => {
                                let counts = suffix_counts(&body);
                                let found = self.by_prefix[*prefix].iter().map(|(id, suffix)| {
                                    BreachFinding {
                                        id: id.clone(),
                                        breach_count: counts
                                            .get(suffix.as_str())
                                            .copied()
                                            .unwrap_or(0),
                                    }
                                });
                                if let Ok(mut all) = results.lock() {
                                    all.extend(found);
                                }
                            }
                            Err(err) => {
                                if let Ok(mut slot) = failure.lock() {
                                    slot.get_or_insert(err);
                                }
                                return;
                            }
                        }
                    }
                });
            }
        });
        if let Some(err) = failure.into_inner().ok().flatten() {
            return Err(err);
        }
        let mut findings = results.into_inner().map_err(|_| UNREACHABLE.to_string())?;
        findings.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(findings)
    }
}

/// Parses `SUFFIX:COUNT` lines; padding lines carry a count of 0.
fn suffix_counts(body: &str) -> BTreeMap<String, u64> {
    body.lines()
        .filter_map(|line| {
            let (suffix, count) = line.trim().split_once(':')?;
            let count = count.trim().parse::<u64>().ok().filter(|c| *c > 0)?;
            Some((suffix.trim().to_ascii_uppercase(), count))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn login(id: &str, kind: EntryKind, password: Option<&str>) -> CredentialEntry {
        CredentialEntry {
            id: id.into(),
            kind,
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
            totp: None,
            secret: None,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    struct FakeRange {
        seen: Mutex<Vec<String>>,
        fail: bool,
    }

    impl RangeSource for FakeRange {
        fn range(&self, prefix: &str) -> Result<String, String> {
            self.seen.lock().unwrap().push(prefix.to_string());
            if self.fail {
                return Err(UNREACHABLE.into());
            }
            // SHA-1("password") = 5BAA6 1E4C9B93F3F0682250B6CF8331B7EE68FD8
            Ok(match prefix {
                "5BAA6" => "0018A45C4D1DEF81644B54AB7F969B88D65:0\r\n\
                            1e4c9b93f3f0682250b6cf8331b7ee68fd8:9659365\r\n"
                    .into(),
                _ => "0018A45C4D1DEF81644B54AB7F969B88D65:0\r\n".into(),
            })
        }
    }

    #[test]
    fn only_prefixes_leave_and_matches_are_counted() {
        let entries = [
            login("a", EntryKind::Login, Some("password")),
            login("b", EntryKind::Login, Some("password")),
            login("c", EntryKind::Login, Some("unique-Q8#vLm2!pZ")),
            login("d", EntryKind::Login, None),
            login("e", EntryKind::Sso, Some("password")),
            login("f", EntryKind::SensitiveNote, Some("password")),
        ];
        let query = BreachQuery::new(&entries);
        assert_eq!(query.login_count(), 3);
        let source = FakeRange {
            seen: Mutex::new(Vec::new()),
            fail: false,
        };
        let findings = query.run(&source).unwrap();
        let mut seen = source.seen.into_inner().unwrap();
        seen.sort();
        assert_eq!(seen.len(), 2, "one request per distinct prefix");
        assert!(seen.iter().all(|p| p.len() == 5));
        assert!(seen.contains(&"5BAA6".to_string()));
        assert_eq!(
            findings,
            [
                BreachFinding {
                    id: "a".into(),
                    breach_count: 9_659_365
                },
                BreachFinding {
                    id: "b".into(),
                    breach_count: 9_659_365
                },
                BreachFinding {
                    id: "c".into(),
                    breach_count: 0
                },
            ]
        );
    }

    #[test]
    fn a_failed_request_fails_the_whole_check() {
        let entries = [login("a", EntryKind::Login, Some("password"))];
        let source = FakeRange {
            seen: Mutex::new(Vec::new()),
            fail: true,
        };
        assert_eq!(
            BreachQuery::new(&entries).run(&source).unwrap_err(),
            UNREACHABLE
        );
    }

    /// Reaches the live API; run with `cargo test -- --ignored live_api`.
    #[test]
    #[ignore]
    fn live_api_reports_a_known_breached_password() {
        let entries = [login("a", EntryKind::Login, Some("password"))];
        let findings = BreachQuery::new(&entries)
            .run(&PwnedPasswordsApi::new())
            .unwrap();
        assert!(findings[0].breach_count > 1_000_000, "{findings:?}");
    }

    #[test]
    fn padding_and_malformed_lines_are_ignored() {
        let counts = suffix_counts("ABC:0\nDEF:12\nnot a line\nGHI:x\n");
        assert_eq!(counts.len(), 1);
        assert_eq!(counts["DEF"], 12);
    }
}
