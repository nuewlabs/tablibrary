// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! What AI agents asked to sign in to and how it ended, kept after the
//! short-lived request files are gone. Holds names and times, never secrets,
//! so it can be read while the vault is locked.

use super::files::{now_unix_seconds, read_bounded_file, write_atomic_private};
use super::{AgentSignInRequest, AgentSignInStatus, CredentialStore, normalize_https_origin};
use crate::model::LibraryError;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::ErrorKind;
use std::path::PathBuf;

pub const AGENT_SIGN_IN_LOG_FILE_NAME: &str = "agent-sign-in-log.json";
const RETENTION_SECONDS: u64 = 90 * 86_400;
const MAX_ENTRIES: usize = 500;
const MAX_LOG_BYTES: usize = 2 * 1024 * 1024;
const MAX_TEXT_CHARS: usize = 300;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentSignInLogEntry {
    pub id: String,
    pub agent: String,
    pub page_title: String,
    pub entry_id: String,
    pub entry_label: String,
    /// The site alone; a full address can carry private details.
    pub origin: String,
    pub started_epoch: u64,
    pub expires_epoch: u64,
    pub status: AgentSignInStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Whether the login was handed to the page, even if the outcome is unknown.
    pub filled: bool,
}

fn clip(text: &str) -> String {
    text.chars().take(MAX_TEXT_CHARS).collect()
}

impl From<&AgentSignInRequest> for AgentSignInLogEntry {
    fn from(request: &AgentSignInRequest) -> Self {
        Self {
            id: request.id.clone(),
            agent: clip(&request.agent),
            page_title: clip(&request.page_title),
            entry_id: clip(&request.entry_id),
            entry_label: clip(&request.entry_label),
            origin: normalize_https_origin(&request.url).unwrap_or_default(),
            started_epoch: request.created_at,
            expires_epoch: request.expires_at,
            status: request.status,
            reason: request.reason.as_deref().map(clip),
            filled: request.fills > 0,
        }
    }
}

/// Drops entries past the retention period, then the oldest ones over the
/// limit. Requests that never reached a login go first, so an agent cannot
/// push out its real sign-ins by making many requests.
fn trim(entries: &mut Vec<AgentSignInLogEntry>, now: u64, max: usize) {
    let cutoff = now.saturating_sub(RETENTION_SECONDS);
    entries.retain(|e| e.started_epoch >= cutoff);
    while entries.len() > max {
        let at = entries.iter().position(|e| !e.filled).unwrap_or(0);
        entries.remove(at);
    }
}

impl CredentialStore {
    fn agent_sign_in_log_path(&self) -> PathBuf {
        self.data_dir().join(AGENT_SIGN_IN_LOG_FILE_NAME)
    }

    fn read_agent_sign_in_log(&self) -> Result<Vec<AgentSignInLogEntry>, LibraryError> {
        match read_bounded_file(&self.agent_sign_in_log_path(), MAX_LOG_BYTES) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(LibraryError::Io(err)) if err.kind() == ErrorKind::NotFound => Ok(Vec::new()),
            Err(err) => Err(err),
        }
    }

    /// Sign-ins of the last 90 days, newest first.
    pub fn agent_sign_in_log(&self) -> Result<Vec<AgentSignInLogEntry>, LibraryError> {
        let mut entries = self.read_agent_sign_in_log()?;
        trim(&mut entries, now_unix_seconds(), MAX_ENTRIES);
        entries.reverse();
        Ok(entries)
    }

    /// Adds the request, or updates the entry it already has.
    pub(super) fn record_agent_sign_in(
        &self,
        request: &AgentSignInRequest,
    ) -> Result<(), LibraryError> {
        let _lock = self.lock_writes()?;
        let path = self.agent_sign_in_log_path();
        let mut entries = match self.read_agent_sign_in_log() {
            Ok(entries) => entries,
            // Set a damaged log aside so it neither blocks sign-ins nor is lost.
            Err(LibraryError::Json(_) | LibraryError::Validation(_)) => {
                fs::rename(&path, path.with_extension("damaged.json"))?;
                Vec::new()
            }
            Err(err) => return Err(err),
        };
        let entry = AgentSignInLogEntry::from(request);
        match entries.iter_mut().find(|e| e.id == entry.id) {
            Some(saved) => *saved = entry,
            None => entries.push(entry),
        }
        trim(&mut entries, now_unix_seconds(), MAX_ENTRIES);
        write_atomic_private(&path, &serde_json::to_vec(&entries)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::{AgentSignInTarget, NewAgentSignIn};
    use tempfile::TempDir;

    fn request(store: &CredentialStore, agent: &str) -> AgentSignInRequest {
        store
            .create_agent_sign_in(NewAgentSignIn {
                agent,
                page_id: "page-1",
                page_title: "Acme portal",
                target: &AgentSignInTarget {
                    entry_id: "entry-1".into(),
                    entry_label: "Work".into(),
                    login_url: None,
                    approved_origins: vec![],
                    match_path_prefix: None,
                },
                url: "https://login.acme.example/sign-in?session=private",
            })
            .unwrap()
    }

    #[test]
    fn keeps_one_updated_entry_per_request_after_its_file_is_gone() {
        let dir = TempDir::new().unwrap();
        let store = CredentialStore::with_test_kdf(dir.path());
        assert!(store.agent_sign_in_log().unwrap().is_empty());
        let first = request(&store, "Claude");
        let mut second = request(&store, "Cursor");
        store
            .finish_agent_sign_in(&first.id, false, Some("Declined."))
            .unwrap();
        second.status = AgentSignInStatus::Approved;
        second.fills = 1;
        store.save_agent_sign_in(&second).unwrap();
        store.remove_agent_sign_in(&first.id).unwrap();
        store.remove_agent_sign_in(&second.id).unwrap();

        let log = store.agent_sign_in_log().unwrap();
        let summary: Vec<_> = log
            .iter()
            .map(|e| (e.agent.as_str(), e.status, e.filled, e.reason.as_deref()))
            .collect();
        assert_eq!(
            summary,
            [
                ("Cursor", AgentSignInStatus::Approved, true, None),
                (
                    "Claude",
                    AgentSignInStatus::Failed,
                    false,
                    Some("Declined.")
                ),
            ]
        );
        assert_eq!(log[0].origin, "https://login.acme.example");
        let saved = fs::read_to_string(dir.path().join(AGENT_SIGN_IN_LOG_FILE_NAME)).unwrap();
        assert!(!saved.contains("private"), "{saved}");
    }

    #[test]
    fn a_damaged_log_is_set_aside_rather_than_overwritten() {
        let dir = TempDir::new().unwrap();
        let store = CredentialStore::with_test_kdf(dir.path());
        fs::write(dir.path().join(AGENT_SIGN_IN_LOG_FILE_NAME), "not json").unwrap();
        assert!(store.agent_sign_in_log().is_err());
        request(&store, "Claude");
        assert_eq!(store.agent_sign_in_log().unwrap().len(), 1);
        assert_eq!(
            fs::read_to_string(dir.path().join("agent-sign-in-log.damaged.json")).unwrap(),
            "not json"
        );
    }

    #[test]
    fn trimming_drops_old_entries_and_unfilled_requests_first() {
        let dir = TempDir::new().unwrap();
        let store = CredentialStore::with_test_kdf(dir.path());
        let base = AgentSignInLogEntry::from(&request(&store, "Claude"));
        let now = base.started_epoch;
        let entry = |id: &str, started_epoch, filled| AgentSignInLogEntry {
            id: id.into(),
            started_epoch,
            filled,
            ..base.clone()
        };
        let mut entries = vec![
            entry("expired", now - RETENTION_SECONDS - 1, true),
            entry("filled", now - 50, true),
            entry("asked-1", now - 40, false),
            entry("asked-2", now - 30, false),
        ];
        trim(&mut entries, now, 2);
        let ids: Vec<_> = entries.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(ids, ["filled", "asked-2"]);
    }
}
