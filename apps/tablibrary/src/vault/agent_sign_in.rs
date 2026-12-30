// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Sign-in requests from AI agents. The MCP server writes one owner-only file
//! per request; the browser extension's native host approves it with the OS
//! presence prompt, fills the page, and records the outcome. Files never hold
//! secrets, and one file per request keeps the two processes from racing on a
//! shared file.

use super::files::{now_unix_seconds, read_bounded_file, write_atomic_private};
use super::{
    CredentialProvider, CredentialStore, EntryKind, normalize_https_origin,
    origin_matches_approved, path_matches_prefix,
};
use crate::model::LibraryError;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::ErrorKind;
use std::path::PathBuf;
use uuid::Uuid;

pub const AGENT_SIGN_IN_DIR_NAME: &str = "agent-sign-in";
/// How long a request waits for the page to load and the user to approve.
pub const AGENT_SIGN_IN_TTL_SECONDS: u64 = 120;
/// Fills one approval covers, so a login split across a username page and a
/// password page needs one prompt.
pub const AGENT_SIGN_IN_MAX_FILLS: u32 = 3;
/// Marker the extension looks for in the URL it opens.
pub const AGENT_SIGN_IN_URL_MARKER: &str = "tablibrary-sign-in";
const MAX_REQUEST_FILE_BYTES: usize = 16 * 1024;
/// Finished or abandoned request files are removed after this long.
const PRUNE_AFTER_SECONDS: u64 = 600;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum AgentSignInStatus {
    Pending,
    Approved,
    SignedIn,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentSignInRequest {
    pub id: String,
    pub agent: String,
    pub page_id: String,
    pub page_title: String,
    pub entry_id: String,
    pub entry_label: String,
    pub url: String,
    pub created_at: u64,
    pub expires_at: u64,
    pub status: AgentSignInStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default)]
    pub fills: u32,
}

impl AgentSignInRequest {
    pub fn is_expired(&self, now: u64) -> bool {
        now >= self.expires_at
    }

    pub fn is_expired_now(&self) -> bool {
        self.is_expired(now_unix_seconds())
    }

    pub fn is_finished(&self) -> bool {
        matches!(
            self.status,
            AgentSignInStatus::SignedIn | AgentSignInStatus::Failed
        )
    }

    /// `url` with the marker the extension uses to find the tab.
    pub fn marked_url(&self) -> String {
        let base = self.url.split('#').next().unwrap_or(&self.url);
        format!("{base}#{AGENT_SIGN_IN_URL_MARKER}={}", self.id)
    }

    /// Text for the OS approval prompt, naming who asks for what.
    pub fn approval_reason(&self) -> String {
        format!(
            "let {} sign in to {} as {}",
            self.agent, self.page_title, self.entry_label
        )
    }
}

/// The login an agent may use on a page, found without unlocking the vault.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentSignInTarget {
    pub entry_id: String,
    pub entry_label: String,
    pub login_url: Option<String>,
    pub approved_origins: Vec<String>,
    pub match_path_prefix: Option<String>,
}

impl AgentSignInTarget {
    /// Whether the login may be filled at `page_url`, judged from its public
    /// summary so the broker can wait out redirects without prompting.
    pub fn fills_at(&self, page_url: &str) -> bool {
        normalize_https_origin(page_url)
            .is_ok_and(|origin| origin_matches_approved(&origin, &self.approved_origins))
            && path_matches_prefix(page_url, self.match_path_prefix.as_deref())
    }
}

pub struct NewAgentSignIn<'a> {
    pub agent: &'a str,
    pub page_id: &'a str,
    pub page_title: &'a str,
    pub target: &'a AgentSignInTarget,
    pub url: &'a str,
}

fn valid_request_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

impl CredentialStore {
    fn agent_sign_in_dir(&self) -> PathBuf {
        self.data_dir().join(AGENT_SIGN_IN_DIR_NAME)
    }

    fn agent_sign_in_path(&self, id: &str) -> Result<PathBuf, LibraryError> {
        if !valid_request_id(id) {
            return Err(LibraryError::Validation(
                "Invalid sign-in request id.".into(),
            ));
        }
        Ok(self.agent_sign_in_dir().join(format!("{id}.json")))
    }

    /// Checks that agents may sign in to the page and picks its login: the
    /// one named, else the preferred one, else the only one. Uses only data
    /// readable while the vault is locked.
    pub fn agent_sign_in_target(
        &self,
        workspace_id: &str,
        page_id: &str,
        entry_id: Option<&str>,
    ) -> Result<AgentSignInTarget, LibraryError> {
        let settings = self.load_or_create_settings()?;
        if settings.provider != CredentialProvider::BuiltIn || !self.vault_exists() {
            return Err(LibraryError::Validation(
                "Agent sign-in needs TabLibrary's Local Vault.".into(),
            ));
        }
        if !settings
            .agent_sign_in_workspaces
            .iter()
            .any(|id| id == workspace_id)
        {
            return Err(LibraryError::Validation(
                "Agent sign-in is off for this page's library. Turn it on in TabLibrary's Vault settings.".into(),
            ));
        }
        let logins: Vec<_> = self
            .public_page_entries()?
            .remove(page_id)
            .unwrap_or_default()
            .into_iter()
            .filter(|summary| summary.kind == EntryKind::Login)
            .collect();
        let chosen = match entry_id {
            Some(id) => logins.iter().find(|summary| summary.entry_id == id),
            None if logins.len() == 1 => logins.first(),
            None => logins.iter().find(|summary| summary.preferred),
        };
        if let Some(summary) = chosen {
            return Ok(AgentSignInTarget {
                entry_id: summary.entry_id.clone(),
                entry_label: summary.label.clone(),
                login_url: summary.login_url.clone(),
                approved_origins: summary.approved_origins.clone(),
                match_path_prefix: summary.match_path_prefix.clone(),
            });
        }
        if logins.is_empty() {
            return Err(LibraryError::NotFound(
                "This page has no linked login with a password.".into(),
            ));
        }
        if entry_id.is_some() {
            return Err(LibraryError::NotFound(
                "That login is not linked to this page.".into(),
            ));
        }
        let choices: Vec<String> = logins
            .iter()
            .map(|summary| format!("{} ({})", summary.label, summary.entry_id))
            .collect();
        Err(LibraryError::Validation(format!(
            "This page has several logins. Pass entryId with one of: {}.",
            choices.join(", ")
        )))
    }

    pub fn create_agent_sign_in(
        &self,
        new: NewAgentSignIn<'_>,
    ) -> Result<AgentSignInRequest, LibraryError> {
        self.prune_agent_sign_ins();
        let now = now_unix_seconds();
        let request = AgentSignInRequest {
            id: Uuid::new_v4().simple().to_string(),
            agent: new.agent.to_string(),
            page_id: new.page_id.to_string(),
            page_title: new.page_title.to_string(),
            entry_id: new.target.entry_id.clone(),
            entry_label: new.target.entry_label.clone(),
            url: new.url.to_string(),
            created_at: now,
            expires_at: now + AGENT_SIGN_IN_TTL_SECONDS,
            status: AgentSignInStatus::Pending,
            reason: None,
            fills: 0,
        };
        self.save_agent_sign_in(&request)?;
        Ok(request)
    }

    pub fn load_agent_sign_in(&self, id: &str) -> Result<AgentSignInRequest, LibraryError> {
        let path = self.agent_sign_in_path(id)?;
        let bytes = match read_bounded_file(&path, MAX_REQUEST_FILE_BYTES) {
            Ok(bytes) => bytes,
            Err(LibraryError::Io(err)) if err.kind() == ErrorKind::NotFound => {
                return Err(LibraryError::NotFound(
                    "This sign-in request no longer exists.".into(),
                ));
            }
            Err(err) => return Err(err),
        };
        let request: AgentSignInRequest = serde_json::from_slice(&bytes)?;
        if request.id != id {
            return Err(LibraryError::Validation(
                "Sign-in request file does not match its id.".into(),
            ));
        }
        Ok(request)
    }

    /// Saves the request and logs its state. The broker saves an approval
    /// before it releases the login, so no fill goes unlogged.
    pub fn save_agent_sign_in(&self, request: &AgentSignInRequest) -> Result<(), LibraryError> {
        let path = self.agent_sign_in_path(&request.id)?;
        self.record_agent_sign_in(request)?;
        write_atomic_private(&path, &serde_json::to_vec(request)?)
    }

    /// Marks a request finished, keeping the first outcome recorded.
    pub fn finish_agent_sign_in(
        &self,
        id: &str,
        signed_in: bool,
        reason: Option<&str>,
    ) -> Result<AgentSignInRequest, LibraryError> {
        let mut request = self.load_agent_sign_in(id)?;
        if request.is_finished() {
            return Ok(request);
        }
        request.status = if signed_in {
            AgentSignInStatus::SignedIn
        } else {
            AgentSignInStatus::Failed
        };
        request.reason = reason
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(|text| text.chars().take(300).collect());
        self.save_agent_sign_in(&request)?;
        Ok(request)
    }

    pub fn remove_agent_sign_in(&self, id: &str) -> Result<(), LibraryError> {
        match fs::remove_file(self.agent_sign_in_path(id)?) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err.into()),
        }
    }

    fn prune_agent_sign_ins(&self) {
        let Ok(dir) = fs::read_dir(self.agent_sign_in_dir()) else {
            return;
        };
        let cutoff = now_unix_seconds().saturating_sub(PRUNE_AFTER_SECONDS);
        for item in dir.flatten() {
            let path = item.path();
            let Some(id) = path
                .file_stem()
                .and_then(|stem| stem.to_str())
                .filter(|_| path.extension().is_some_and(|ext| ext == "json"))
            else {
                continue;
            };
            let stale = self
                .load_agent_sign_in(id)
                .map_or(true, |request| request.expires_at < cutoff);
            if stale {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::{CredentialEntry, KdfParams};
    use tempfile::TempDir;

    fn login(label: &str) -> CredentialEntry {
        CredentialEntry {
            id: String::new(),
            kind: EntryKind::Login,
            label: label.into(),
            username: Some("alice@acme.example".into()),
            password: Some("canary-agent-secret".into()),
            pending_password: None,
            previous_passwords: Vec::new(),
            login_url: Some("https://login.acme.example/sign-in".into()),
            approved_origins: vec![],
            match_path_prefix: None,
            tenant_hint: None,
            secure_note: None,
            totp: None,
            secret: None,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    fn enable_library(store: &CredentialStore, workspace_id: &str) {
        let mut settings = store.load_or_create_settings().unwrap();
        settings.agent_sign_in_workspaces = vec![workspace_id.into()];
        store.save_settings(&settings).unwrap();
    }

    #[test]
    fn target_requires_enabled_library_and_a_single_or_named_login() {
        let dir = TempDir::new().unwrap();
        let store = CredentialStore::with_test_kdf(dir.path());
        let (_, mut session) = store
            .init_vault(
                "agent-sign-in-passphrase",
                KdfParams {
                    memory_kib: 1024,
                    iterations: 1,
                    parallelism: 1,
                },
            )
            .unwrap();
        let work = store
            .upsert_entry_with_binding(&mut session, login("Work"), Some(("page-1", false)))
            .unwrap();
        session.lock();

        let off = store.agent_sign_in_target("ws-1", "page-1", None);
        assert!(off.unwrap_err().to_string().contains("off for this page"));

        enable_library(&store, "ws-1");
        let target = store.agent_sign_in_target("ws-1", "page-1", None).unwrap();
        assert_eq!(target.entry_id, work.id);
        assert_eq!(target.entry_label, "Work");
        assert!(store.agent_sign_in_target("ws-2", "page-1", None).is_err());
        assert!(
            store
                .agent_sign_in_target("ws-1", "page-none", None)
                .unwrap_err()
                .to_string()
                .contains("no linked login")
        );

        let mut session = store
            .unlock_with_passphrase("agent-sign-in-passphrase", None)
            .unwrap();
        let personal = store
            .upsert_entry_with_binding(&mut session, login("Personal"), Some(("page-1", false)))
            .unwrap();
        let several = store
            .agent_sign_in_target("ws-1", "page-1", None)
            .unwrap_err();
        assert!(several.to_string().contains(&personal.id));
        assert!(!several.to_string().contains("canary-agent-secret"));
        let named = store
            .agent_sign_in_target("ws-1", "page-1", Some(&personal.id))
            .unwrap();
        assert_eq!(named.entry_label, "Personal");
        assert!(
            store
                .agent_sign_in_target("ws-1", "page-1", Some("unknown"))
                .is_err()
        );
    }

    #[test]
    fn requests_round_trip_finish_once_and_reject_bad_ids() {
        let dir = TempDir::new().unwrap();
        let store = CredentialStore::with_test_kdf(dir.path());
        let target = AgentSignInTarget {
            entry_id: "entry-1".into(),
            entry_label: "Work".into(),
            login_url: None,
            approved_origins: vec!["https://login.acme.example".into()],
            match_path_prefix: None,
        };
        assert!(target.fills_at("https://login.acme.example/next"));
        assert!(!target.fills_at("https://sso.other.example/auth"));
        assert!(!target.fills_at("http://login.acme.example/next"));
        let request = store
            .create_agent_sign_in(NewAgentSignIn {
                agent: "Claude",
                page_id: "page-1",
                page_title: "Acme portal",
                target: &target,
                url: "https://login.acme.example/sign-in#old",
            })
            .unwrap();
        assert_eq!(request.status, AgentSignInStatus::Pending);
        assert_eq!(
            request.marked_url(),
            format!(
                "https://login.acme.example/sign-in#tablibrary-sign-in={}",
                request.id
            )
        );
        assert_eq!(
            request.approval_reason(),
            "let Claude sign in to Acme portal as Work"
        );
        assert_eq!(store.load_agent_sign_in(&request.id).unwrap(), request);

        let failed = store
            .finish_agent_sign_in(&request.id, false, Some("Declined."))
            .unwrap();
        assert_eq!(failed.status, AgentSignInStatus::Failed);
        let again = store.finish_agent_sign_in(&request.id, true, None).unwrap();
        assert_eq!(again.status, AgentSignInStatus::Failed);
        assert_eq!(again.reason.as_deref(), Some("Declined."));

        assert!(store.load_agent_sign_in("../credential-settings").is_err());
        store.remove_agent_sign_in(&request.id).unwrap();
        assert!(matches!(
            store.load_agent_sign_in(&request.id),
            Err(LibraryError::NotFound(_))
        ));
    }
}
