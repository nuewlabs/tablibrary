// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! The MCP half of agent sign-in: checks the request, opens the page in the
//! browser with a marker the extension recognizes, and waits for the outcome
//! the extension records. Secrets never pass through this process.

use crate::browsers::{self, OpenTarget};
use crate::document::{LibraryDocument, Page, Workspace};
use crate::model::LibraryError;
use crate::presence::{PRESENCE_NAME, user_presence_available};
use crate::vault::{AgentSignInRequest, AgentSignInStatus, CredentialStore, NewAgentSignIn};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use url::Url;

/// Longest a single tool call waits before handing back a request id, kept
/// under common MCP client timeouts.
pub const WAIT_PER_CALL: Duration = Duration::from_secs(45);
const POLL_INTERVAL: Duration = Duration::from_millis(500);

pub type UrlOpener = fn(&str, Option<&OpenTarget>, Option<&Path>) -> Result<(), String>;

pub struct AgentSignIn {
    store: CredentialStore,
    config_path: Option<PathBuf>,
    open: UrlOpener,
    presence_available: fn() -> bool,
}

impl AgentSignIn {
    pub fn new(store: CredentialStore, config_path: Option<PathBuf>) -> Self {
        Self {
            store,
            config_path,
            open: open_in_browser,
            presence_available: user_presence_available,
        }
    }

    /// Replaces the browser launcher and presence check, for tests.
    pub fn with_platform(mut self, open: UrlOpener, presence_available: fn() -> bool) -> Self {
        self.open = open;
        self.presence_available = presence_available;
        self
    }

    pub fn start(
        &self,
        doc: &LibraryDocument,
        agent: &str,
        page_id: &str,
        entry_id: Option<&str>,
        wait: Duration,
    ) -> Result<Value, LibraryError> {
        let page = doc
            .page(page_id)
            .ok_or_else(|| LibraryError::NotFound(format!("Page '{page_id}' not found.")))?;
        let workspace = doc.workspace(&page.workspace_id)?;
        let target = self
            .store
            .agent_sign_in_target(&workspace.id, page_id, entry_id)?;
        if !(self.presence_available)() {
            return Err(LibraryError::Validation(format!(
                "Agent sign-in needs {PRESENCE_NAME} on this computer so the user can approve each sign-in."
            )));
        }
        let url = target
            .login_url
            .as_deref()
            .filter(|url| !url.is_empty())
            .unwrap_or(page.url());
        if Url::parse(url).map_or(true, |parsed| parsed.scheme() != "https") {
            return Err(LibraryError::Validation(
                "Agents can sign in only to https pages.".into(),
            ));
        }
        let request = self.store.create_agent_sign_in(NewAgentSignIn {
            agent,
            page_id,
            page_title: page_title(page),
            target: &target,
            url,
        })?;
        let marked = request.marked_url();
        let open_target = resolve_open_target(page, workspace);
        let opened = (self.open)(&marked, open_target.as_ref(), self.config_path.as_deref())
            .or_else(|err| match open_target {
                Some(_) => (self.open)(&marked, None, None),
                None => Err(err),
            });
        if let Err(err) = opened {
            let _ = self.store.remove_agent_sign_in(&request.id);
            return Err(LibraryError::Other(format!(
                "Could not open the page: {err}"
            )));
        }
        self.wait(&request.id, wait)
    }

    /// Refuses a request for a page that `doc` no longer shows to agents.
    pub fn check_visible(
        &self,
        doc: &LibraryDocument,
        request_id: &str,
    ) -> Result<(), LibraryError> {
        let request = self.store.load_agent_sign_in(request_id)?;
        if doc.page(&request.page_id).is_none() {
            let _ = self.store.remove_agent_sign_in(request_id);
            return Err(LibraryError::NotFound(
                "This sign-in request no longer exists.".into(),
            ));
        }
        Ok(())
    }

    /// Waits up to `limit` for the request to finish, removing it once it has.
    pub fn wait(&self, request_id: &str, limit: Duration) -> Result<Value, LibraryError> {
        let deadline = Instant::now() + limit;
        loop {
            let request = self.store.load_agent_sign_in(request_id)?;
            if request.is_finished() || request.is_expired_now() {
                let _ = self.store.remove_agent_sign_in(request_id);
                return Ok(outcome(&request));
            }
            if Instant::now() >= deadline {
                return Ok(outcome(&request));
            }
            std::thread::sleep(POLL_INTERVAL);
        }
    }
}

fn page_title(page: &Page) -> &str {
    Some(page.title())
        .filter(|title| !title.trim().is_empty())
        .unwrap_or(page.url())
}

fn outcome(request: &AgentSignInRequest) -> Value {
    let (signed_in, status, message) = match request.status {
        AgentSignInStatus::SignedIn => (
            true,
            "signed-in",
            format!(
                "Signed in to {} as {}. The page is open in the user's browser.",
                request.page_title, request.entry_label
            ),
        ),
        AgentSignInStatus::Failed => (
            false,
            "failed",
            request
                .reason
                .clone()
                .unwrap_or_else(|| "The sign-in did not finish.".into()),
        ),
        _ if request.is_expired_now() => (
            false,
            "expired",
            "No approval arrived in time. Check that the TabLibrary extension is paired in the browser that opened the page and has Detect sign-ins turned on.".into(),
        ),
        AgentSignInStatus::Approved => (
            false,
            "pending",
            "Approved and filling. Call get_sign_in_status with this requestId to wait for the result.".into(),
        ),
        AgentSignInStatus::Pending => (
            false,
            "pending",
            format!(
                "Waiting for the user to approve with {PRESENCE_NAME} in the browser. Call get_sign_in_status with this requestId to keep waiting."
            ),
        ),
    };
    json!({
        "signedIn": signed_in,
        "status": status,
        "requestId": request.id,
        "message": message
    })
}

/// Where the dashboard would open the page: its own setting, then its
/// category's, then its library's, else the system default browser.
fn resolve_open_target(page: &Page, workspace: &Workspace) -> Option<OpenTarget> {
    let category = workspace
        .extra
        .get("categoryOpenTargets")
        .and_then(|targets| targets.get(&page.category));
    for setting in [
        page.extra.get("openTarget"),
        category,
        workspace.extra.get("openTarget"),
    ]
    .into_iter()
    .flatten()
    {
        if setting.as_str() == Some("system") {
            return None;
        }
        if let Ok(Some(target)) = browsers::parse_open_target(Some(setting)) {
            return Some(target);
        }
    }
    None
}

fn open_in_browser(
    url: &str,
    target: Option<&OpenTarget>,
    config_path: Option<&Path>,
) -> Result<(), String> {
    browsers::launch_urls_with_target(&[url.to_string()], false, target, config_path)
        .map(|_| ())
        .map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_target_follows_page_then_category_then_library() {
        let doc = LibraryDocument::parse(json!({
            "schemaVersion": 1,
            "workspaces": [{
                "id": "work",
                "name": "Work",
                "archived": false,
                "openTarget": { "browserId": "chrome", "profileId": "Profile 2" },
                "categoryOpenTargets": { "Personal": "system" }
            }],
            "groups": [],
            "tabs": [
                { "libraryId": "a", "workspaceId": "work", "title": "A", "url": "https://a.example/",
                  "category": "Ops", "groupId": -1, "tags": [] },
                { "libraryId": "b", "workspaceId": "work", "title": "B", "url": "https://b.example/",
                  "category": "Personal", "groupId": -1, "tags": [] },
                { "libraryId": "c", "workspaceId": "work", "title": "C", "url": "https://c.example/",
                  "category": "Personal", "groupId": -1, "tags": [], "openTarget": { "browserId": "edge" } }
            ]
        }))
        .unwrap();
        let ws = doc.workspace("work").unwrap();
        let target = |id: &str| resolve_open_target(doc.page(id).unwrap(), ws);
        assert_eq!(
            target("a"),
            Some(OpenTarget {
                browser_id: "chrome".into(),
                profile_id: Some("Profile 2".into()),
                workspace_id: None,
            })
        );
        assert_eq!(target("b"), None);
        assert_eq!(target("c").unwrap().browser_id, "edge");
    }

    static OPENED: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

    fn record_open(url: &str, _: Option<&OpenTarget>, _: Option<&Path>) -> Result<(), String> {
        OPENED.lock().unwrap().push(url.to_string());
        Ok(())
    }

    fn fail_open(_: &str, _: Option<&OpenTarget>, _: Option<&Path>) -> Result<(), String> {
        Err("no browser".into())
    }

    fn present() -> bool {
        true
    }

    fn absent() -> bool {
        false
    }

    fn library_with_login(dir: &Path) -> (LibraryDocument, CredentialStore) {
        use crate::vault::{CredentialEntry, EntryKind, KdfParams};
        let doc = LibraryDocument::parse(json!({
            "schemaVersion": 1,
            "workspaces": [{ "id": "work", "name": "Work", "archived": false }],
            "groups": [],
            "tabs": [
                { "libraryId": "portal", "workspaceId": "work", "title": "Acme portal",
                  "url": "https://acme.example/home", "category": "Ops", "groupId": -1, "tags": [] }
            ]
        }))
        .unwrap();
        let store = CredentialStore::with_test_kdf(dir);
        let (_, mut session) = store
            .init_vault(
                "agent-mcp-passphrase",
                KdfParams {
                    memory_kib: 1024,
                    iterations: 1,
                    parallelism: 1,
                },
            )
            .unwrap();
        store
            .upsert_entry_with_binding(
                &mut session,
                CredentialEntry {
                    id: String::new(),
                    kind: EntryKind::Login,
                    label: "Work".into(),
                    username: Some("alice@acme.example".into()),
                    password: Some("canary-mcp-secret".into()),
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
                },
                Some(("portal", false)),
            )
            .unwrap();
        session.lock();
        let mut settings = store.load_or_create_settings().unwrap();
        settings.agent_sign_in_workspaces = vec!["work".into()];
        store.save_settings(&settings).unwrap();
        (doc, store)
    }

    #[test]
    fn start_opens_the_marked_login_url_and_reports_the_extension_outcome() {
        let dir = tempfile::TempDir::new().unwrap();
        let (doc, store) = library_with_login(dir.path());
        let reader = CredentialStore::with_test_kdf(dir.path());

        let no_presence = AgentSignIn::new(CredentialStore::with_test_kdf(dir.path()), None)
            .with_platform(record_open, absent);
        let err = no_presence
            .start(&doc, "Claude", "portal", None, Duration::ZERO)
            .unwrap_err();
        assert!(err.to_string().contains(PRESENCE_NAME));

        let no_browser = AgentSignIn::new(CredentialStore::with_test_kdf(dir.path()), None)
            .with_platform(fail_open, present);
        assert!(
            no_browser
                .start(&doc, "Claude", "portal", None, Duration::ZERO)
                .is_err()
        );
        assert!(OPENED.lock().unwrap().is_empty());

        let agent = AgentSignIn::new(store, None).with_platform(record_open, present);
        let pending = agent
            .start(&doc, "Claude", "portal", None, Duration::ZERO)
            .unwrap();
        assert_eq!(pending["status"], "pending");
        assert!(!pending.to_string().contains("canary-mcp-secret"));
        let id = pending["requestId"].as_str().unwrap().to_string();
        assert_eq!(
            OPENED.lock().unwrap().as_slice(),
            [format!(
                "https://login.acme.example/sign-in#tablibrary-sign-in={id}"
            )]
        );
        let request = reader.load_agent_sign_in(&id).unwrap();
        assert_eq!(request.agent, "Claude");
        assert_eq!(request.page_title, "Acme portal");

        reader.finish_agent_sign_in(&id, true, None).unwrap();
        let done = agent.wait(&id, Duration::ZERO).unwrap();
        assert_eq!(done["signedIn"], true);
        assert_eq!(done["status"], "signed-in");
        assert!(reader.load_agent_sign_in(&id).is_err());

        let missing = agent.start(&doc, "Claude", "nowhere", None, Duration::ZERO);
        assert!(missing.is_err());

        // Keeping the library out of AI ends open requests and refuses new ones.
        let open = agent
            .start(&doc, "Claude", "portal", None, Duration::ZERO)
            .unwrap();
        let open_id = open["requestId"].as_str().unwrap();
        agent.check_visible(&doc, open_id).unwrap();
        let mut hidden = doc.clone();
        hidden.workspaces[0].keep_out_of_ai = true;
        let hidden = hidden.visible_to_ai();
        assert!(agent.check_visible(&hidden, open_id).is_err());
        assert!(reader.load_agent_sign_in(open_id).is_err());
        assert!(
            agent
                .start(&hidden, "Claude", "portal", None, Duration::ZERO)
                .is_err()
        );
    }
}
