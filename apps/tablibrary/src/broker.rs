// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::extension::BrowserTarget;
use crate::model::{LibraryError, validate_note_markdown};
use crate::organizer::canonical_url_key;
use crate::paths::DB_FILE_NAME;
use crate::presence::{PRESENCE_NAME, request_user_presence, user_presence_available};
use crate::storage::{Library, now_iso_utc};
use crate::vault::{
    AGENT_SIGN_IN_MAX_FILLS, AgentSignInRequest, AgentSignInStatus, AgentSignInTarget,
    CredentialStore, EntryKind, EntryUpsert, GeneratorPolicy, VaultSession, generate_secret,
    normalize_https_origin, origin_matches_approved, path_matches_prefix,
};
use directories::BaseDirs;
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub const NATIVE_HOST_NAME: &str = "com.nuewlabs.tablibrary.vault";
pub const DEFAULT_EXTENSION_ID: &str = "ppmheabhkegcboehdbhmcdcjbinklkfo";
pub const LEGACY_EXTENSION_ID: &str = "knamkfagnbeolkffeiphkomdbkncoebe";
pub const MAX_NATIVE_MESSAGE_BYTES: usize = 1024 * 1024;
const TOUCH_ID_UNLOCK_REASON: &str = "unlock your TabLibrary Local Vault";

pub fn native_host_manifest_path(browser: BrowserTarget) -> Result<PathBuf, LibraryError> {
    let base = BaseDirs::new()
        .ok_or_else(|| LibraryError::Other("Unable to determine user home directory.".into()))?;
    let home = base.home_dir();
    let dir = if cfg!(windows) {
        // Windows browsers find the manifest through the registry key from
        // `native_host_registry_key`, so it can live with TabLibrary's data.
        let browser_dir = match browser {
            BrowserTarget::Chrome => "chrome",
            BrowserTarget::Edge => "edge",
            BrowserTarget::Brave => "brave",
            BrowserTarget::Arc => "arc",
        };
        base.data_local_dir()
            .join("TabLibrary")
            .join("NativeMessagingHosts")
            .join(browser_dir)
    } else if cfg!(target_os = "macos") {
        let app_support = home.join("Library").join("Application Support");
        match browser {
            BrowserTarget::Chrome => app_support.join("Google/Chrome/NativeMessagingHosts"),
            BrowserTarget::Edge => app_support.join("Microsoft Edge/NativeMessagingHosts"),
            BrowserTarget::Brave => {
                app_support.join("BraveSoftware/Brave-Browser/NativeMessagingHosts")
            }
            BrowserTarget::Arc => app_support.join("Arc/User Data/NativeMessagingHosts"),
        }
    } else {
        let config = home.join(".config");
        match browser {
            BrowserTarget::Chrome => config.join("google-chrome/NativeMessagingHosts"),
            BrowserTarget::Edge => config.join("microsoft-edge/NativeMessagingHosts"),
            BrowserTarget::Brave => config.join("BraveSoftware/Brave-Browser/NativeMessagingHosts"),
            BrowserTarget::Arc => config.join("chromium/NativeMessagingHosts"),
        }
    };
    Ok(dir.join(format!("{NATIVE_HOST_NAME}.json")))
}

/// `HKEY_CURRENT_USER` key whose default value points Windows browsers at the
/// native host manifest.
pub fn native_host_registry_key(browser: BrowserTarget) -> String {
    let vendor = match browser {
        BrowserTarget::Chrome | BrowserTarget::Arc => r"Google\Chrome",
        BrowserTarget::Edge => r"Microsoft\Edge",
        BrowserTarget::Brave => r"BraveSoftware\Brave-Browser",
    };
    format!(r"Software\{vendor}\NativeMessagingHosts\{NATIVE_HOST_NAME}")
}

pub fn render_native_host_manifest(exe_path: &Path, extension_ids: &[&str]) -> Value {
    let allowed_origins: Vec<String> = extension_ids
        .iter()
        .map(|id| format!("chrome-extension://{id}/"))
        .collect();
    json!({
        "name": NATIVE_HOST_NAME,
        "description": "TabLibrary Local Vault native messaging host",
        "path": exe_path.to_string_lossy(),
        "type": "stdio",
        "allowed_origins": allowed_origins
    })
}

#[cfg_attr(windows, allow(dead_code))]
fn shell_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn native_host_launcher_path(data_dir: &Path) -> PathBuf {
    data_dir.join(if cfg!(windows) {
        "vault-host.cmd"
    } else {
        "vault-host.sh"
    })
}

pub fn write_native_host_launcher(
    data_dir: &Path,
    exe_path: &Path,
) -> Result<PathBuf, LibraryError> {
    fs::create_dir_all(data_dir)?;
    let launcher = native_host_launcher_path(data_dir);
    #[cfg(windows)]
    {
        // Browsers pass the caller origin as arguments; the launcher drops them.
        let exe = exe_path.to_string_lossy().replace('%', "%%");
        fs::write(&launcher, format!("@echo off\r\n\"{exe}\" vault-host\r\n"))?;
        Ok(launcher)
    }
    #[cfg(not(windows))]
    {
        let quoted_exe = shell_single_quote(&exe_path.to_string_lossy());
        let script = format!("#!/bin/sh\nexec {quoted_exe} vault-host\n");
        fs::write(&launcher, script)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&launcher, fs::Permissions::from_mode(0o700))?;
        }
        Ok(launcher)
    }
}

pub fn install_native_host_manifest(
    browser: BrowserTarget,
    data_dir: &Path,
    exe_path: &Path,
) -> Result<PathBuf, LibraryError> {
    let launcher = write_native_host_launcher(data_dir, exe_path)?;
    let dest = native_host_manifest_path(browser)?;
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    let manifest =
        render_native_host_manifest(&launcher, &[DEFAULT_EXTENSION_ID, LEGACY_EXTENSION_ID]);
    fs::write(&dest, serde_json::to_vec_pretty(&manifest)?)?;
    #[cfg(windows)]
    crate::win::reg_set_default_string(
        &native_host_registry_key(browser),
        &dest.to_string_lossy(),
    )?;
    Ok(dest)
}

/// The manifest `browser` reads, when one is registered.
fn registered_native_host_manifest(browser: BrowserTarget) -> Option<PathBuf> {
    #[cfg(windows)]
    let path = crate::win::reg_get_string(
        crate::win::RegRoot::CurrentUser,
        &native_host_registry_key(browser),
        None,
    )
    .map(PathBuf::from);
    #[cfg(not(windows))]
    let path = native_host_manifest_path(browser).ok();
    path.filter(|path| path.is_file())
}

fn native_host_installed(browser: BrowserTarget) -> bool {
    registered_native_host_manifest(browser).is_some()
}

/// Rewrites an outdated manifest that starts `launcher` and reports whether it
/// changed. A missing manifest, or one that starts another installation's
/// launcher, is left alone.
fn refresh_native_host_manifest(path: &Path, launcher: &Path) -> Result<bool, LibraryError> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(err.into()),
    };
    let saved: Value = serde_json::from_slice(&bytes)?;
    let current =
        render_native_host_manifest(launcher, &[DEFAULT_EXTENSION_ID, LEGACY_EXTENSION_ID]);
    if saved["path"] != current["path"] || saved == current {
        return Ok(false);
    }
    fs::write(path, serde_json::to_vec_pretty(&current)?)?;
    Ok(true)
}

/// Brings the browsers already connected to the vault in `data_dir` up to date
/// with this version's extension IDs. Never connects a new browser.
pub fn refresh_native_hosts(data_dir: &Path) {
    let launcher = native_host_launcher_path(data_dir);
    for browser in BrowserTarget::ALL {
        let Some(path) = registered_native_host_manifest(browser) else {
            continue;
        };
        match refresh_native_host_manifest(&path, &launcher) {
            Ok(true) => println!("Updated the Local Vault connection: {}", path.display()),
            Ok(false) => {}
            Err(err) => eprintln!(
                "Warning: could not update the Local Vault connection {}: {err}",
                path.display()
            ),
        }
    }
}

pub fn is_any_native_host_installed() -> bool {
    BrowserTarget::ALL.into_iter().any(native_host_installed)
}

/// Reads a single length-prefixed Chrome native messaging JSON frame.
pub fn read_native_frame<R: Read>(reader: &mut R) -> Result<Option<Value>, LibraryError> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(LibraryError::Io(err)),
    }
    let len = u32::from_ne_bytes(len_buf) as usize;
    if len == 0 || len > MAX_NATIVE_MESSAGE_BYTES {
        return Err(LibraryError::Validation(format!(
            "Native message size {len} exceeds allowed bounds."
        )));
    }
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body)?;
    let val: Value = serde_json::from_slice(&body)?;
    Ok(Some(val))
}

/// Writes a single length-prefixed Chrome native messaging JSON frame.
pub fn write_native_frame<W: Write>(writer: &mut W, value: &Value) -> Result<(), LibraryError> {
    let bytes = serde_json::to_vec(value)?;
    if bytes.len() > MAX_NATIVE_MESSAGE_BYTES {
        return Err(LibraryError::Validation(
            "Native response exceeds 1 MiB limit.".into(),
        ));
    }
    let len = (bytes.len() as u32).to_ne_bytes();
    writer.write_all(&len)?;
    writer.write_all(&bytes)?;
    writer.flush()?;
    Ok(())
}

/// Stateful native-messaging vault broker. Holds the unlocked session strictly in memory
/// and refuses secret release unless paired, unlocked, and exact-origin verified.
pub struct VaultBroker {
    store: CredentialStore,
    session: Option<VaultSession>,
    approve: fn(&str) -> Result<(), LibraryError>,
}

impl VaultBroker {
    pub fn new(store: CredentialStore) -> Self {
        Self {
            store,
            session: None,
            approve: request_user_presence,
        }
    }

    /// Replaces the OS presence prompt used to approve agent sign-ins.
    pub fn with_approval(mut self, approve: fn(&str) -> Result<(), LibraryError>) -> Self {
        self.approve = approve;
        self
    }

    pub fn lock(&mut self) {
        if let Some(mut session) = self.session.take() {
            session.lock();
        }
    }

    fn is_unlocked(&mut self) -> bool {
        if let Some(ref mut session) = self.session {
            if session.is_locked() {
                self.session = None;
                return false;
            }
            return true;
        }
        false
    }

    fn require_paired(&self, req: &Value) -> Result<String, LibraryError> {
        let pairing_id = req
            .get("pairingId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| LibraryError::Validation("Client pairing is required.".into()))?;
        let token = req
            .get("pairingToken")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| LibraryError::Validation("Client pairing token is required.".into()))?;
        let pairing = self.store.verify_pairing_token(pairing_id, token)?;
        Ok(pairing.id)
    }

    pub fn handle_message(&mut self, req: &Value) -> Value {
        let op = req.get("op").and_then(Value::as_str).unwrap_or("").trim();
        let res = match op {
            "status" => self.op_status(),
            "ping" => Ok(json!({ "locked": !self.is_unlocked() })),
            "pair" => self.op_pair(req),
            "unlock" => self.op_unlock(req),
            "lock" => {
                self.lock();
                Ok(json!({ "locked": true }))
            }
            "generate" => self.op_generate(req),
            "list_entries_for_origin" => self.op_list_entries_for_origin(req),
            "list_all_entries" => self.op_list_all_entries(req),
            "list_saved_pages" => self.op_list_saved_pages(req),
            "page_context" => self.op_page_context(req),
            "update_page_note" => self.op_update_page_note(req),
            "get_fill_secret" => self.op_get_fill_secret(req),
            "get_entry_secret" => self.op_get_entry_secret(req),
            "copy_secret" => self.op_copy_secret(req),
            "upsert_entry" => self.op_upsert_entry(req),
            "approve_origin" => self.op_approve_origin(req),
            "delete_entry" => self.op_delete_entry(req),
            "bind_page" => self.op_bind_page(req),
            "unbind_page" => self.op_unbind_page(req),
            "get_sensitive_note" => self.op_get_sensitive_note(req),
            "agent_sign_in" => self.op_agent_sign_in(req),
            "agent_sign_in_result" => self.op_agent_sign_in_result(req),
            _ => Err(LibraryError::Validation(format!(
                "Unsupported broker operation '{op}'."
            ))),
        };
        match res {
            Ok(data) => json!({ "ok": true, "data": data }),
            Err(err) => json!({ "ok": false, "error": err.to_string() }),
        }
    }

    fn op_status(&mut self) -> Result<Value, LibraryError> {
        let settings = self.store.load_or_create_settings()?;
        let locked = !self.is_unlocked();
        Ok(json!({
            "provider": settings.provider,
            "initialized": self.store.vault_exists(),
            "locked": locked,
            "totpEnabled": self.store.has_totp_enabled().unwrap_or(false),
            "touchIdEnabled": self.store.has_user_presence_unlock().unwrap_or(false),
            "touchIdAvailable": user_presence_available(),
            "quickUnlockExpiresAt": self.store.quick_unlock_expires_at()
        }))
    }

    fn op_pair(&self, req: &Value) -> Result<Value, LibraryError> {
        let label = req
            .get("label")
            .and_then(Value::as_str)
            .unwrap_or("Browser profile");
        let extension_id = req
            .get("extensionId")
            .and_then(Value::as_str)
            .unwrap_or(DEFAULT_EXTENSION_ID);
        let browser_profile = req
            .get("browserProfile")
            .and_then(Value::as_str)
            .unwrap_or("default");
        let (pairing, token) = self
            .store
            .create_pairing(label, extension_id, browser_profile)?;
        Ok(json!({
            "pairingId": pairing.id,
            "pairingToken": token,
            "label": pairing.label,
            "browserProfile": pairing.browser_profile
        }))
    }

    fn op_unlock(&mut self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let session = if req.get("quickUnlock").and_then(Value::as_bool) == Some(true) {
            self.store
                .unlock_with_quick_unlock(|| request_user_presence(TOUCH_ID_UNLOCK_REASON))?
        } else if let Some(rec) = req.get("recoveryKey").and_then(Value::as_str) {
            self.store.unlock_with_recovery_key(rec)?
        } else {
            let passphrase = req
                .get("passphrase")
                .and_then(Value::as_str)
                .ok_or_else(|| LibraryError::Validation("passphrase is required.".into()))?;
            let totp = req
                .get("totpCode")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if totp.is_none() && req.get("userPresence").and_then(Value::as_bool) == Some(true) {
                self.store
                    .unlock_with_passphrase_and_presence(passphrase, || {
                        request_user_presence(TOUCH_ID_UNLOCK_REASON)
                    })?
            } else {
                self.store.unlock_with_passphrase(passphrase, totp)?
            }
        };
        self.session = Some(session);
        Ok(json!({ "locked": false }))
    }

    fn op_generate(&self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let policy: GeneratorPolicy = match req.get("policy") {
            Some(v) if !v.is_null() => serde_json::from_value(v.clone())?,
            _ => GeneratorPolicy::default(),
        };
        let generated = generate_secret(&policy)?;
        Ok(serde_json::to_value(generated)?)
    }

    fn op_list_entries_for_origin(&mut self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let origin_url = req
            .get("originUrl")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("originUrl is required.".into()))?;
        let normalized = normalize_https_origin(origin_url)?;
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| LibraryError::Validation("Vault is locked.".into()))?;
        let matches = self.store.entries_for_origin(session, &normalized)?;
        // Return picker summaries without passwords.
        let summaries: Vec<Value> = matches
            .into_iter()
            .map(|e| {
                json!({
                    "id": e.id,
                    "kind": e.kind,
                    "label": e.label,
                    "username": e.username,
                    "hasTotp": e.totp.is_some(),
                    "tenantHint": e.tenant_hint,
                    "approvedOrigins": e.approved_origins,
                    "matchPathPrefix": e.match_path_prefix
                })
            })
            .collect();
        Ok(json!({
            "origin": normalized,
            "entries": summaries
        }))
    }

    fn op_list_all_entries(&mut self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let settings = self.store.load_or_create_settings()?;
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| LibraryError::Validation("Vault is locked.".into()))?;
        let (entries, bindings) = self.store.list_entries_and_bindings(session)?;
        let summaries: Vec<Value> = entries
            .into_iter()
            .filter(|e| !e.kind.is_developer_secret())
            .map(|e| {
                let linked_pages: Vec<String> = bindings
                    .iter()
                    .filter(|b| {
                        b.library_instance_id == settings.library_instance_id && b.entry_id == e.id
                    })
                    .map(|b| b.page_id.clone())
                    .collect();
                let preferred_pages: Vec<String> = bindings
                    .iter()
                    .filter(|b| {
                        b.library_instance_id == settings.library_instance_id
                            && b.entry_id == e.id
                            && b.preferred
                    })
                    .map(|b| b.page_id.clone())
                    .collect();
                json!({
                    "id": e.id,
                    "kind": e.kind,
                    "label": e.label,
                    "username": e.username,
                    "hasTotp": e.totp.is_some(),
                    "loginUrl": e.login_url,
                    "approvedOrigins": e.approved_origins,
                    "matchPathPrefix": e.match_path_prefix,
                    "tenantHint": e.tenant_hint,
                    "linkedPageIds": linked_pages,
                    "preferredPageIds": preferred_pages,
                    "updatedAt": e.updated_at
                })
            })
            .collect();
        Ok(json!({ "entries": summaries }))
    }

    fn op_update_page_note(&self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let page_id = req
            .get("pageId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("pageId is required.".into()))?;
        let page_url = req
            .get("pageUrl")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("pageUrl is required.".into()))?;
        let expected = req
            .get("expectedNotesMarkdown")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("expectedNotesMarkdown is required.".into()))?;
        let text = req
            .get("notesMarkdown")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("notesMarkdown must be text.".into()))?;
        let note = validate_note_markdown(text)?;
        let db_path = self.store.data_dir().join(DB_FILE_NAME);
        if !db_path.is_file() {
            return Err(LibraryError::NotFound(
                "Save the page in TabLibrary first.".into(),
            ));
        }
        let mut library = Library::open(&db_path, None, None)?;
        let state = library.read()?;
        let mut document = state.data;
        let page = document
            .page_mut(page_id)
            .ok_or_else(|| LibraryError::NotFound("The saved page no longer exists.".into()))?;
        if page
            .url
            .as_deref()
            .is_none_or(|url| canonical_url_key(url) != canonical_url_key(page_url))
        {
            return Err(LibraryError::Conflict(
                "The page URL changed. Close and reopen the popup before saving.".into(),
            ));
        }
        let current = page.notes_markdown.as_deref().unwrap_or("");
        if current != expected {
            return Err(LibraryError::Conflict(
                "The note changed elsewhere. Close and reopen the popup before saving.".into(),
            ));
        }
        let saved_text = note.as_deref().unwrap_or("");
        if current == saved_text {
            return Ok(json!({ "pageId": page_id, "notesMarkdown": saved_text }));
        }
        page.note_updated_at = note.as_ref().map(|_| now_iso_utc());
        page.notes_markdown = note.clone();
        library.save_with_label(&document, &state.version, Some("Before updating page note"))?;
        Ok(json!({ "pageId": page_id, "notesMarkdown": saved_text }))
    }

    fn op_list_saved_pages(&self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let db_path = self.store.data_dir().join(DB_FILE_NAME);
        if !db_path.is_file() {
            return Ok(json!({ "pages": [] }));
        }
        let conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let mut stmt =
            conn.prepare("SELECT library_id, title, url FROM pages ORDER BY position LIMIT 1000")?;
        let rows = stmt.query_map([], |row| {
            Ok(json!({
                "libraryId": row.get::<_, String>(0)?,
                "title": row.get::<_, Option<String>>(1)?,
                "url": row.get::<_, Option<String>>(2)?
            }))
        })?;
        let mut pages = Vec::new();
        for row in rows {
            pages.push(row?);
        }
        Ok(json!({ "pages": pages }))
    }

    /// Non-secret details of the saved page matching `pageUrl`, available while the vault is
    /// locked: title, category, Markdown notes, and how many logins and secure notes it has.
    fn op_page_context(&self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let page_url = req
            .get("pageUrl")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("pageUrl is required.".into()))?;
        let key = canonical_url_key(page_url);
        let db_path = self.store.data_dir().join(DB_FILE_NAME);
        if key.is_empty() || !db_path.is_file() {
            return Ok(json!({ "page": null }));
        }
        let conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let mut stmt = conn.prepare(
            "SELECT p.library_id, p.workspace_id, p.title, p.url, p.category, p.extra
             FROM pages p JOIN workspaces w ON w.id = p.workspace_id
             WHERE p.url IS NOT NULL
             ORDER BY w.archived, w.position, p.position",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let url: String = row.get(3)?;
            if canonical_url_key(&url) != key {
                continue;
            }
            let library_id: String = row.get(0)?;
            let extra: Value = serde_json::from_str(&row.get::<_, String>(5)?)?;
            let notes = extra
                .get("notesMarkdown")
                .and_then(Value::as_str)
                .unwrap_or("");
            let counts = self
                .store
                .public_page_counts()
                .ok()
                .and_then(|mut all| all.remove(&library_id))
                .unwrap_or_default();
            return Ok(json!({
                "page": {
                    "libraryId": library_id,
                    "workspaceId": row.get::<_, String>(1)?,
                    "title": row.get::<_, Option<String>>(2)?,
                    "url": url,
                    "category": row.get::<_, String>(4)?,
                    "notesMarkdown": notes,
                    "loginCount": counts.login_count,
                    "hasSecureNote": counts.has_sensitive_note
                }
            }));
        }
        Ok(json!({ "page": null }))
    }

    fn op_get_entry_secret(&mut self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let entry_id = req
            .get("entryId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("entryId is required.".into()))?;
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| LibraryError::Validation("Vault is locked.".into()))?;
        let entries = self.store.list_entries(session)?;
        let entry = entries
            .into_iter()
            .find(|e| e.id == entry_id && !e.kind.is_developer_secret())
            .ok_or_else(|| LibraryError::NotFound(format!("Entry '{entry_id}' not found.")))?;
        Ok(json!({
            "id": entry.id,
            "kind": entry.kind,
            "label": entry.label,
            "username": entry.username,
            "password": entry.password,
            "secureNote": entry.secure_note,
            "totp": entry.totp,
            "loginUrl": entry.login_url,
            "approvedOrigins": entry.approved_origins,
            "matchPathPrefix": entry.match_path_prefix,
            "tenantHint": entry.tenant_hint
        }))
    }

    fn op_copy_secret(&mut self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| LibraryError::Validation("Vault is locked.".into()))?;
        if req.get("field").and_then(Value::as_str) == Some("secret") {
            return Err(LibraryError::Validation(
                "Copy API tokens and SSH keys from the TabLibrary dashboard.".into(),
            ));
        }
        crate::clipboard::copy_vault_secret(&self.store, session, req)
    }

    fn op_delete_entry(&mut self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let entry_id = req
            .get("entryId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("entryId is required.".into()))?;
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| LibraryError::Validation("Vault is locked.".into()))?;
        self.store.delete_entry(session, entry_id)?;
        Ok(json!({ "deleted": true, "entryId": entry_id }))
    }

    fn op_get_fill_secret(&mut self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let origin_url = req
            .get("originUrl")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("originUrl is required.".into()))?;
        let entry_id = req
            .get("entryId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("entryId is required.".into()))?;
        let page_url = req.get("pageUrl").and_then(Value::as_str);
        self.fill_secret(entry_id, origin_url, page_url)
    }

    /// Username and password for `entry_id`, released only to its approved
    /// HTTPS origins and path.
    fn fill_secret(
        &mut self,
        entry_id: &str,
        origin_url: &str,
        page_url: Option<&str>,
    ) -> Result<Value, LibraryError> {
        let normalized = normalize_https_origin(origin_url)?;
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| LibraryError::Validation("Vault is locked.".into()))?;
        let entries = self.store.list_entries(session)?;
        let entry = entries
            .into_iter()
            .find(|e| e.id == entry_id)
            .ok_or_else(|| LibraryError::NotFound(format!("Entry '{entry_id}' not found.")))?;
        if !origin_matches_approved(&normalized, &entry.approved_origins) {
            return Err(LibraryError::Validation(
                "Refused secret release: current origin does not match approved HTTPS origins."
                    .into(),
            ));
        }
        let target_url = page_url.unwrap_or(origin_url);
        if !path_matches_prefix(target_url, entry.match_path_prefix.as_deref()) {
            return Err(LibraryError::Validation(
                "Refused secret release: current path does not match entry path prefix.".into(),
            ));
        }
        Ok(json!({
            "entryId": entry.id,
            "origin": normalized,
            "username": entry.username,
            "password": entry.password
        }))
    }

    /// Fills an agent's sign-in request on the page the extension reports.
    /// The first fill asks the user through the OS presence prompt (which also
    /// unlocks the vault when quick unlock is on); a few later fills reuse that
    /// approval for logins split across pages. Returns `ready: false` without
    /// prompting while the tab is on a page the login does not belong to.
    fn op_agent_sign_in(&mut self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let id = required_str(req, "requestId")?;
        let page_url = required_str(req, "pageUrl")?;
        let mut request = self.store.load_agent_sign_in(id)?;
        if request.is_finished() {
            return Err(LibraryError::Validation(
                "This sign-in request has already finished.".into(),
            ));
        }
        let fail = |store: &CredentialStore, err: LibraryError| {
            let _ = store.finish_agent_sign_in(id, false, Some(&err.to_string()));
            err
        };
        if request.is_expired_now() {
            return Err(fail(
                &self.store,
                LibraryError::Validation("The sign-in request expired.".into()),
            ));
        }
        let (target, page_title) = self
            .agent_sign_in_target_for(&request)
            .map_err(|err| fail(&self.store, err))?;
        // The approval prompt and the log name the real page and login, not
        // what the request file claims.
        if request.entry_label != target.entry_label || request.page_title != page_title {
            request.entry_label.clone_from(&target.entry_label);
            request.page_title = page_title;
            self.store.save_agent_sign_in(&request)?;
        }
        if !target.fills_at(page_url) {
            return Ok(json!({ "ready": false }));
        }
        if request.status == AgentSignInStatus::Pending {
            self.approve_agent_sign_in(&request.approval_reason())
                .map_err(|err| fail(&self.store, err))?;
            request.status = AgentSignInStatus::Approved;
        }
        if request.fills >= AGENT_SIGN_IN_MAX_FILLS {
            return Err(fail(
                &self.store,
                LibraryError::Validation("The sign-in did not finish after several tries.".into()),
            ));
        }
        request.fills += 1;
        self.store.save_agent_sign_in(&request)?;
        let mut secret = self
            .fill_secret(&request.entry_id, page_url, Some(page_url))
            .map_err(|err| fail(&self.store, err))?;
        secret["ready"] = json!(true);
        Ok(secret)
    }

    fn op_agent_sign_in_result(&mut self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let id = required_str(req, "requestId")?;
        let signed_in = req.get("ok").and_then(Value::as_bool) == Some(true);
        let request = self.store.load_agent_sign_in(id)?;
        if signed_in && request.status != AgentSignInStatus::Approved {
            return Err(LibraryError::Validation(
                "This sign-in was never approved.".into(),
            ));
        }
        let reason = req.get("reason").and_then(Value::as_str);
        let finished = self.store.finish_agent_sign_in(id, signed_in, reason)?;
        Ok(json!({ "status": finished.status }))
    }

    /// Re-checks the request against current settings and page links, since
    /// the request file is only as trustworthy as the process that wrote it.
    /// Returns the login and the page's title.
    fn agent_sign_in_target_for(
        &self,
        request: &AgentSignInRequest,
    ) -> Result<(AgentSignInTarget, String), LibraryError> {
        let db_path = self.store.data_dir().join(DB_FILE_NAME);
        let conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let (workspace_id, title): (String, String) = conn
            .query_row(
                "SELECT workspace_id, COALESCE(NULLIF(TRIM(title), ''), url, '')
                 FROM pages WHERE library_id = ?1",
                [&request.page_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|_| LibraryError::NotFound("The saved page no longer exists.".into()))?;
        let target = self.store.agent_sign_in_target(
            &workspace_id,
            &request.page_id,
            Some(&request.entry_id),
        )?;
        Ok((target, title))
    }

    fn approve_agent_sign_in(&mut self, reason: &str) -> Result<(), LibraryError> {
        let approve = self.approve;
        if self.is_unlocked() {
            return approve(reason);
        }
        if !self.store.has_user_presence_unlock()? {
            return Err(LibraryError::Validation(format!(
                "Unlock the vault first: agent sign-in can unlock it only when {PRESENCE_NAME} unlock is on."
            )));
        }
        self.session = Some(self.store.unlock_with_quick_unlock(|| approve(reason))?);
        Ok(())
    }

    fn op_upsert_entry(&mut self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let entry_val = req
            .get("entry")
            .ok_or_else(|| LibraryError::Validation("entry object is required.".into()))?;
        let entry: EntryUpsert = serde_json::from_value(entry_val.clone())?;
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| LibraryError::Validation("Vault is locked.".into()))?;
        let link = req
            .get("bindPageId")
            .and_then(Value::as_str)
            .filter(|page| !page.is_empty())
            .map(|page| {
                (
                    page,
                    req.get("preferred").and_then(Value::as_bool) == Some(true),
                )
            });
        let saved = self.store.upsert_entry_with_binding(session, entry, link)?;
        Ok(json!({
            "id": saved.id,
            "kind": saved.kind,
            "label": saved.label,
            "approvedOrigins": saved.approved_origins,
            "matchPathPrefix": saved.match_path_prefix
        }))
    }

    fn op_approve_origin(&mut self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let entry_id = req
            .get("entryId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("entryId is required.".into()))?;
        let origin_url = req
            .get("originUrl")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("originUrl is required.".into()))?;
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| LibraryError::Validation("Vault is locked.".into()))?;
        let saved = self.store.approve_origin(session, entry_id, origin_url)?;
        Ok(json!({
            "id": saved.id,
            "approvedOrigins": saved.approved_origins
        }))
    }

    fn op_bind_page(&mut self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let page_id = req
            .get("pageId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("pageId is required.".into()))?;
        let entry_id = req
            .get("entryId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("entryId is required.".into()))?;
        let preferred = req
            .get("preferred")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| LibraryError::Validation("Vault is locked.".into()))?;
        let binding = self
            .store
            .bind_entry_to_page(session, page_id, entry_id, preferred)?;
        Ok(serde_json::to_value(binding)?)
    }

    fn op_unbind_page(&mut self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let page_id = req
            .get("pageId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("pageId is required.".into()))?;
        let entry_id = req
            .get("entryId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("entryId is required.".into()))?;
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| LibraryError::Validation("Vault is locked.".into()))?;
        let removed = self
            .store
            .unbind_entry_from_page(session, page_id, entry_id)?;
        Ok(json!({ "unbound": removed }))
    }

    fn op_get_sensitive_note(&mut self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let page_id = req
            .get("pageId")
            .and_then(Value::as_str)
            .ok_or_else(|| LibraryError::Validation("pageId is required.".into()))?;
        let settings = self.store.load_or_create_settings()?;
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| LibraryError::Validation("Vault is locked.".into()))?;
        let (entries, bindings) = self.store.list_entries_and_bindings(session)?;
        let note_entry = bindings
            .into_iter()
            .filter(|b| {
                b.library_instance_id == settings.library_instance_id && b.page_id == page_id
            })
            .find_map(|b| {
                entries
                    .iter()
                    .find(|e| e.id == b.entry_id && e.kind == EntryKind::SensitiveNote)
                    .cloned()
            });
        match note_entry {
            Some(entry) => Ok(json!({
                "id": entry.id,
                "label": entry.label,
                "secureNote": entry.secure_note,
                "updatedAt": entry.updated_at
            })),
            None => Err(LibraryError::NotFound(
                "No sensitive note linked to this page.".into(),
            )),
        }
    }
}

fn required_str<'a>(req: &'a Value, field: &str) -> Result<&'a str, LibraryError> {
    req.get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| LibraryError::Validation(format!("{field} is required.")))
}

/// Exits this process when `tablibrary service stop` asks, because Windows
/// cannot replace the program while a browser keeps it running. Holding
/// `request` first lets a vault write and its reply finish.
#[cfg(windows)]
fn exit_when_service_stops(request: Arc<Mutex<()>>) {
    use crate::win::{ShutdownEvent, StopTarget};
    if let Ok(event) = ShutdownEvent::create(StopTarget::VaultHost) {
        std::thread::spawn(move || {
            event.wait();
            let _finished = request.lock();
            std::process::exit(0);
        });
    }
}

pub fn run_native_messaging_loop(store: CredentialStore) -> Result<(), LibraryError> {
    let request = Arc::new(Mutex::new(()));
    #[cfg(windows)]
    exit_when_service_stops(Arc::clone(&request));
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();
    let mut broker = VaultBroker::new(store);
    while let Some(frame) = read_native_frame(&mut reader)? {
        let _busy = request.lock();
        let reply = broker.handle_message(&frame);
        write_native_frame(&mut writer, &reply)?;
    }
    broker.lock();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::LibraryDocument;
    use crate::vault::{CredentialEntry, KdfParams};
    use tempfile::TempDir;

    fn seed_document(value: Value) -> LibraryDocument {
        LibraryDocument::parse(value).unwrap()
    }

    #[test]
    fn broker_enforces_pairing_lock_and_exact_origin_secret_release() {
        let dir = TempDir::new().unwrap();
        let store = CredentialStore::with_test_kdf(dir.path());
        let (_, mut s) = store
            .init_vault(
                "broker-test-passphrase",
                KdfParams {
                    memory_kib: 1024,
                    iterations: 1,
                    parallelism: 1,
                },
            )
            .unwrap();
        let entry = store
            .upsert_entry(
                &mut s,
                CredentialEntry {
                    id: String::new(),
                    kind: EntryKind::Login,
                    label: "Portal".into(),
                    username: Some("alice@acme.example".into()),
                    password: Some("canary-fill-secret-55".into()),
                    pending_password: None,
                    previous_passwords: Vec::new(),
                    login_url: Some("https://login.acme.example/sign-in".into()),
                    approved_origins: vec![],
                    match_path_prefix: None,
                    tenant_hint: Some("prod".into()),
                    secure_note: None,
                    totp: None,
                    secret: None,
                    created_at: String::new(),
                    updated_at: String::new(),
                },
            )
            .unwrap();
        let token: crate::vault::EntryUpsert = serde_json::from_value(json!({
            "id": "dev-token", "kind": "api-token", "label": "CI token",
            "secret": "canary-dev-token-77"
        }))
        .unwrap();
        store.upsert_entry(&mut s, token).unwrap();
        s.lock();

        let mut broker = VaultBroker::new(CredentialStore::with_test_kdf(dir.path()));

        // Unpaired unlock fails.
        let unauth = broker.handle_message(&json!({
            "op": "unlock",
            "passphrase": "broker-test-passphrase"
        }));
        assert_eq!(unauth["ok"], false);

        // Pair client, unlock, verify picker hides passwords, verify origin check on secret release.
        let paired = broker.handle_message(&json!({
            "op": "pair",
            "label": "Chrome Client A",
            "browserProfile": "Profile 1"
        }));
        assert_eq!(paired["ok"], true);
        let pairing_id = paired["data"]["pairingId"].as_str().unwrap().to_string();
        let pairing_token = paired["data"]["pairingToken"].as_str().unwrap().to_string();

        let unlocked = broker.handle_message(&json!({
            "op": "unlock",
            "pairingId": pairing_id,
            "pairingToken": pairing_token,
            "passphrase": "broker-test-passphrase"
        }));
        assert_eq!(unlocked["ok"], true);

        let listed = broker.handle_message(&json!({
            "op": "list_entries_for_origin",
            "pairingId": pairing_id,
            "pairingToken": pairing_token,
            "originUrl": "https://login.acme.example/sign-in"
        }));
        assert_eq!(listed["ok"], true);
        assert!(!listed.to_string().contains("canary-fill-secret-55"));

        // Wrong origin & HTTP downgrade are refused (fail closed).
        let wrong_origin = broker.handle_message(&json!({
            "op": "get_fill_secret",
            "pairingId": pairing_id,
            "pairingToken": pairing_token,
            "entryId": entry.id,
            "originUrl": "https://phish.acme.example/sign-in"
        }));
        assert_eq!(wrong_origin["ok"], false);

        // Explicitly approving a sibling origin enables secret release for that origin.
        let approved = broker.handle_message(&json!({
            "op": "approve_origin",
            "pairingId": pairing_id,
            "pairingToken": pairing_token,
            "entryId": entry.id,
            "originUrl": "https://app.acme.example/dashboard"
        }));
        assert_eq!(approved["ok"], true);
        let after_approve = broker.handle_message(&json!({
            "op": "get_fill_secret",
            "pairingId": pairing_id,
            "pairingToken": pairing_token,
            "entryId": entry.id,
            "originUrl": "https://app.acme.example/login"
        }));
        assert_eq!(after_approve["ok"], true);

        let http_downgrade = broker.handle_message(&json!({
            "op": "get_fill_secret",
            "pairingId": pairing_id,
            "pairingToken": pairing_token,
            "entryId": entry.id,
            "originUrl": "http://login.acme.example/sign-in"
        }));
        assert_eq!(http_downgrade["ok"], false);

        // Exact HTTPS origin releases secret.
        let released = broker.handle_message(&json!({
            "op": "get_fill_secret",
            "pairingId": pairing_id,
            "pairingToken": pairing_token,
            "entryId": entry.id,
            "originUrl": "https://login.acme.example/auth"
        }));
        assert_eq!(released["ok"], true);
        assert_eq!(released["data"]["password"], "canary-fill-secret-55");

        // Bind to page, list_all_entries (passwordless), get_entry_secret, ping, and delete_entry.
        let bound = broker.handle_message(&json!({
            "op": "bind_page",
            "pairingId": pairing_id,
            "pairingToken": pairing_token,
            "pageId": "page-ux-1",
            "entryId": entry.id,
            "preferred": true
        }));
        assert_eq!(bound["ok"], true);

        let all = broker.handle_message(&json!({
            "op": "list_all_entries",
            "pairingId": pairing_id,
            "pairingToken": pairing_token
        }));
        assert_eq!(all["ok"], true);
        assert_eq!(all["data"]["entries"].as_array().unwrap().len(), 1);
        assert_eq!(all["data"]["entries"][0]["linkedPageIds"][0], "page-ux-1");
        assert_eq!(
            all["data"]["entries"][0]["preferredPageIds"][0],
            "page-ux-1"
        );
        assert!(!all.to_string().contains("canary-fill-secret-55"));
        assert!(!all.to_string().contains("dev-token"));
        for (op, field) in [("get_entry_secret", None), ("copy_secret", Some("secret"))] {
            let refused = broker.handle_message(&json!({
                "op": op,
                "pairingId": pairing_id,
                "pairingToken": pairing_token,
                "entryId": "dev-token",
                "field": field
            }));
            assert_eq!(refused["ok"], false, "{op}");
            assert!(!refused.to_string().contains("canary-dev-token-77"));
        }

        let detail = broker.handle_message(&json!({
            "op": "get_entry_secret",
            "pairingId": pairing_id,
            "pairingToken": pairing_token,
            "entryId": entry.id
        }));
        assert_eq!(detail["ok"], true);
        assert_eq!(detail["data"]["password"], "canary-fill-secret-55");

        let ping = broker.handle_message(&json!({ "op": "ping" }));
        assert_eq!(ping["ok"], true);
        assert_eq!(ping["data"]["locked"], false);

        let saved_pages = broker.handle_message(&json!({
            "op": "list_saved_pages",
            "pairingId": pairing_id,
            "pairingToken": pairing_token
        }));
        assert_eq!(saved_pages["ok"], true);
        assert!(saved_pages["data"]["pages"].is_array());

        let deleted = broker.handle_message(&json!({
            "op": "delete_entry",
            "pairingId": pairing_id,
            "pairingToken": pairing_token,
            "entryId": entry.id
        }));
        assert_eq!(deleted["ok"], true);
        assert!(store.public_page_counts().unwrap().is_empty());

        // Lock immediately blocks further release.
        let locked = broker.handle_message(&json!({ "op": "lock" }));
        assert_eq!(locked["ok"], true);
        let after_lock = broker.handle_message(&json!({
            "op": "get_fill_secret",
            "pairingId": pairing_id,
            "pairingToken": pairing_token,
            "entryId": entry.id,
            "originUrl": "https://login.acme.example/auth"
        }));
        assert_eq!(after_lock["ok"], false);

        // Revoking pairing blocks re-unlock.
        store.revoke_pairing(&pairing_id).unwrap();
        let revoked = broker.handle_message(&json!({
            "op": "unlock",
            "pairingId": pairing_id,
            "pairingToken": pairing_token,
            "passphrase": "broker-test-passphrase"
        }));
        assert_eq!(revoked["ok"], false);
    }

    #[test]
    fn broker_page_note_saves_are_paired_conflict_checked_and_snapshot_preserving() {
        let dir = TempDir::new().unwrap();
        let mut library = Library::open(
            &dir.path().join(DB_FILE_NAME),
            Some(seed_document(json!({
                "schemaVersion": 1,
                "workspaces": [{ "id": "default", "name": "Default", "archived": false }],
                "groups": [],
                "tabs": [{
                    "libraryId": "note-page",
                    "workspaceId": "default",
                    "title": "Acme",
                    "url": "https://acme.example/",
                    "category": "Work",
                    "groupId": -1,
                    "tags": [],
                    "notesMarkdown": "Original note"
                }]
            }))),
            None,
        )
        .unwrap();
        let history_before = library.history(100).unwrap().len();
        let mut broker = VaultBroker::new(CredentialStore::with_test_kdf(dir.path()));
        let paired = broker.handle_message(&json!({ "op": "pair" }));
        let mut request = json!({
            "op": "update_page_note",
            "pageId": "note-page",
            "pageUrl": "https://acme.example/?utm_source=mail",
            "expectedNotesMarkdown": "Original note",
            "notesMarkdown": "\n## Running note\nKeep whitespace. \n"
        });
        assert_eq!(broker.handle_message(&request)["ok"], false);
        request["pairingId"] = paired["data"]["pairingId"].clone();
        request["pairingToken"] = paired["data"]["pairingToken"].clone();
        let saved = broker.handle_message(&request);
        assert_eq!(saved["ok"], true, "{saved}");
        assert!(!broker.is_unlocked());
        let state = library.read().unwrap();
        assert_eq!(
            state.data.to_value().unwrap()["tabs"][0]["notesMarkdown"],
            request["notesMarkdown"]
        );
        assert_eq!(state.data.to_value().unwrap()["tabs"][0]["title"], "Acme");
        assert_eq!(
            state.data.to_value().unwrap()["tabs"][0]["category"],
            "Work"
        );
        assert!(state.data.to_value().unwrap()["tabs"][0]["noteUpdatedAt"].is_string());
        assert_eq!(library.history(100).unwrap().len(), history_before + 1);

        let stale = broker.handle_message(&request);
        assert_eq!(stale["ok"], false);
        assert!(
            stale["error"]
                .as_str()
                .unwrap()
                .contains("changed elsewhere")
        );
        request["expectedNotesMarkdown"] = request["notesMarkdown"].clone();
        assert_eq!(broker.handle_message(&request)["ok"], true);
        assert_eq!(library.read().unwrap().version, state.version);

        for (field, value) in [
            ("pageId", json!("missing-page")),
            ("pageUrl", json!("https://elsewhere.example/")),
            (
                "notesMarkdown",
                json!("x".repeat(crate::model::MAX_NOTE_BYTES + 1)),
            ),
        ] {
            let mut invalid = request.clone();
            invalid[field] = value;
            assert_eq!(broker.handle_message(&invalid)["ok"], false);
            assert_eq!(library.read().unwrap().version, state.version);
        }
        assert_eq!(library.history(100).unwrap().len(), history_before + 1);

        request["notesMarkdown"] = json!("");
        let cleared = broker.handle_message(&request);
        assert_eq!(cleared["ok"], true, "{cleared}");
        let state = library.read().unwrap();
        assert!(
            state.data.to_value().unwrap()["tabs"][0]
                .get("notesMarkdown")
                .is_none()
        );
        assert!(
            state.data.to_value().unwrap()["tabs"][0]
                .get("noteUpdatedAt")
                .is_none()
        );
    }

    #[test]
    fn broker_page_context_and_touch_id_unlock_work_without_prompting_when_off() {
        let dir = TempDir::new().unwrap();
        let store = CredentialStore::with_test_kdf(dir.path());
        store
            .init_vault(
                "broker-touch-passphrase",
                KdfParams {
                    memory_kib: 1024,
                    iterations: 1,
                    parallelism: 1,
                },
            )
            .unwrap();
        crate::storage::Library::open(
            &dir.path().join(DB_FILE_NAME),
            Some(seed_document(json!({
                "schemaVersion": 1,
                "workspaces": [{ "id": "default", "name": "Default", "archived": false }],
                "groups": [],
                "tabs": [{
                    "libraryId": "page-ctx-1",
                    "workspaceId": "default",
                    "title": "Acme Admin",
                    "url": "https://login.acme.example/portal/",
                    "category": "Work",
                    "groupId": -1,
                    "tags": [],
                    "notesMarkdown": "Use the **ops** account."
                }]
            }))),
            None,
        )
        .unwrap();

        let mut broker = VaultBroker::new(CredentialStore::with_test_kdf(dir.path()));
        let paired = broker.handle_message(&json!({ "op": "pair", "label": "Chrome" }));
        let pairing_id = paired["data"]["pairingId"].as_str().unwrap().to_string();
        let pairing_token = paired["data"]["pairingToken"].as_str().unwrap().to_string();

        let status = broker.handle_message(&json!({ "op": "status" }));
        assert_eq!(status["data"]["touchIdEnabled"], false);
        assert!(status["data"]["quickUnlockExpiresAt"].is_null());

        let unpaired = broker.handle_message(&json!({
            "op": "page_context",
            "pageUrl": "https://login.acme.example/portal"
        }));
        assert_eq!(unpaired["ok"], false);

        let context = broker.handle_message(&json!({
            "op": "page_context",
            "pairingId": pairing_id,
            "pairingToken": pairing_token,
            "pageUrl": "https://login.acme.example/portal?utm_source=mail"
        }));
        assert_eq!(context["ok"], true, "{context}");
        assert_eq!(context["data"]["page"]["libraryId"], "page-ctx-1");
        assert_eq!(context["data"]["page"]["category"], "Work");
        assert_eq!(
            context["data"]["page"]["notesMarkdown"],
            "Use the **ops** account."
        );
        assert_eq!(context["data"]["page"]["loginCount"], 0);

        let unknown = broker.handle_message(&json!({
            "op": "page_context",
            "pairingId": pairing_id,
            "pairingToken": pairing_token,
            "pageUrl": "https://elsewhere.example/"
        }));
        assert!(unknown["data"]["page"].is_null());

        for unlock in [
            json!({ "quickUnlock": true }),
            json!({ "passphrase": "broker-touch-passphrase", "userPresence": true }),
        ] {
            let mut req = unlock.clone();
            req["op"] = json!("unlock");
            req["pairingId"] = json!(pairing_id);
            req["pairingToken"] = json!(pairing_token);
            let res = broker.handle_message(&req);
            assert_eq!(res["ok"], false, "{unlock}");
            assert!(res["error"].as_str().unwrap().contains("not turned on"));
        }
    }

    #[test]
    fn native_host_launcher_and_manifest_pin_exact_extension_id() {
        let dir = TempDir::new().unwrap();
        #[cfg(not(windows))]
        let (fake_exe, expected) = (
            Path::new("/Applications/My Apps/tablibrary"),
            "'/Applications/My Apps/tablibrary' vault-host",
        );
        #[cfg(windows)]
        let (fake_exe, expected) = (
            Path::new(r"C:\Program Files\100%\tablibrary.exe"),
            "\"C:\\Program Files\\100%%\\tablibrary.exe\" vault-host\r\n",
        );
        let launcher = write_native_host_launcher(dir.path(), fake_exe).unwrap();
        let script = fs::read_to_string(&launcher).unwrap();
        assert!(script.contains(expected), "{script}");

        let manifest =
            render_native_host_manifest(&launcher, &[DEFAULT_EXTENSION_ID, LEGACY_EXTENSION_ID]);
        assert_eq!(manifest["name"], NATIVE_HOST_NAME);
        assert_eq!(manifest["type"], "stdio");
        assert_eq!(
            manifest["allowed_origins"],
            json!([
                format!("chrome-extension://{DEFAULT_EXTENSION_ID}/"),
                format!("chrome-extension://{LEGACY_EXTENSION_ID}/")
            ])
        );
    }

    #[test]
    fn refreshing_a_manifest_allows_the_current_extension_id_once() {
        let dir = TempDir::new().unwrap();
        let launcher = native_host_launcher_path(dir.path());
        let path = dir.path().join("host.json");
        let old = render_native_host_manifest(&launcher, &[LEGACY_EXTENSION_ID]);
        fs::write(&path, serde_json::to_vec(&old).unwrap()).unwrap();

        assert!(refresh_native_host_manifest(&path, &launcher).unwrap());
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            saved,
            render_native_host_manifest(&launcher, &[DEFAULT_EXTENSION_ID, LEGACY_EXTENSION_ID])
        );
        assert!(!refresh_native_host_manifest(&path, &launcher).unwrap());
    }

    #[test]
    fn refreshing_leaves_missing_and_foreign_manifests_alone() {
        let dir = TempDir::new().unwrap();
        let launcher = native_host_launcher_path(dir.path());
        let missing = dir.path().join("missing.json");
        assert!(!refresh_native_host_manifest(&missing, &launcher).unwrap());
        assert!(!missing.exists());

        // Another data folder's registration belongs to that installation.
        let other = native_host_launcher_path(&dir.path().join("other"));
        let path = dir.path().join("host.json");
        let foreign =
            serde_json::to_vec(&render_native_host_manifest(&other, &[LEGACY_EXTENSION_ID]))
                .unwrap();
        fs::write(&path, &foreign).unwrap();
        assert!(!refresh_native_host_manifest(&path, &launcher).unwrap());
        assert_eq!(fs::read(&path).unwrap(), foreign);

        fs::write(&path, b"not json").unwrap();
        assert!(refresh_native_host_manifest(&path, &launcher).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"not json");
    }

    #[test]
    fn native_messaging_stdio_framing_round_trips() {
        let msg = json!({ "op": "status" });
        let mut buf = Vec::new();
        write_native_frame(&mut buf, &msg).unwrap();
        let mut cursor = io::Cursor::new(buf);
        let read_back = read_native_frame(&mut cursor).unwrap().unwrap();
        assert_eq!(read_back, msg);
        assert!(read_native_frame(&mut cursor).unwrap().is_none());
    }

    fn approve_ok(_reason: &str) -> Result<(), LibraryError> {
        Ok(())
    }

    fn approve_declined(_reason: &str) -> Result<(), LibraryError> {
        Err(LibraryError::Validation("Approval was cancelled.".into()))
    }

    #[test]
    fn agent_sign_in_needs_approval_fills_only_its_origin_and_records_the_outcome() {
        use crate::vault::{AgentSignInStatus, MemoryQuickUnlockKeys, NewAgentSignIn};
        use std::sync::Arc;

        let dir = TempDir::new().unwrap();
        let keys = Arc::new(MemoryQuickUnlockKeys::default());
        let store = CredentialStore::with_test_kdf(dir.path()).with_quick_unlock_keys(keys.clone());
        let (_, mut session) = store
            .init_vault(
                "agent-broker-passphrase",
                KdfParams {
                    memory_kib: 1024,
                    iterations: 1,
                    parallelism: 1,
                },
            )
            .unwrap();
        let entry = store
            .upsert_entry_with_binding(
                &mut session,
                CredentialEntry {
                    id: String::new(),
                    kind: EntryKind::Login,
                    label: "Ops".into(),
                    username: Some("ops@acme.example".into()),
                    password: Some("canary-agent-fill-77".into()),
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
                Some(("page-agent", false)),
            )
            .unwrap();
        session.lock();
        Library::open(
            &dir.path().join(DB_FILE_NAME),
            Some(seed_document(json!({
                "schemaVersion": 1,
                "workspaces": [{ "id": "work", "name": "Work", "archived": false }],
                "groups": [],
                "tabs": [{
                    "libraryId": "page-agent",
                    "workspaceId": "work",
                    "title": "Acme",
                    "url": "https://login.acme.example/",
                    "category": "Ops",
                    "groupId": -1,
                    "tags": []
                }]
            }))),
            None,
        )
        .unwrap();
        let mut settings = store.load_or_create_settings().unwrap();
        settings.agent_sign_in_workspaces = vec!["work".into()];
        store.save_settings(&settings).unwrap();
        let target = store
            .agent_sign_in_target("work", "page-agent", None)
            .unwrap();
        let new_request = || {
            store
                .create_agent_sign_in(NewAgentSignIn {
                    agent: "Claude",
                    page_id: "page-agent",
                    page_title: "Acme",
                    target: &target,
                    url: "https://login.acme.example/sign-in",
                })
                .unwrap()
                .id
        };

        let mut broker = VaultBroker::new(
            CredentialStore::with_test_kdf(dir.path()).with_quick_unlock_keys(keys.clone()),
        )
        .with_approval(approve_ok);
        let paired = broker.handle_message(&json!({ "op": "pair" }));
        let auth = |op: &str, id: &str, page_url: &str| {
            json!({
                "op": op,
                "pairingId": paired["data"]["pairingId"],
                "pairingToken": paired["data"]["pairingToken"],
                "requestId": id,
                "pageUrl": page_url
            })
        };
        let login_url = "https://login.acme.example/sign-in";

        // Locked without quick unlock: refuses and records the failure.
        let locked_id = new_request();
        let locked = broker.handle_message(&auth("agent_sign_in", &locked_id, login_url));
        assert_eq!(locked["ok"], false);
        assert!(
            locked["error"]
                .as_str()
                .unwrap()
                .contains("Unlock the vault")
        );
        assert_eq!(
            store.load_agent_sign_in(&locked_id).unwrap().status,
            AgentSignInStatus::Failed
        );

        // With quick unlock on, one approval unlocks and fills; other origins wait.
        let mut owner = store
            .unlock_with_passphrase("agent-broker-passphrase", None)
            .unwrap();
        store
            .enable_user_presence_unlock(&mut owner, || Ok(()))
            .unwrap();
        owner.lock();
        let id = new_request();
        let elsewhere = broker.handle_message(&auth(
            "agent_sign_in",
            &id,
            "https://sso.other.example/auth",
        ));
        assert_eq!(elsewhere["data"]["ready"], false);
        assert_eq!(
            store.load_agent_sign_in(&id).unwrap().status,
            AgentSignInStatus::Pending
        );
        let filled = broker.handle_message(&auth("agent_sign_in", &id, login_url));
        assert_eq!(filled["ok"], true, "{filled}");
        assert_eq!(filled["data"]["ready"], true);
        assert_eq!(filled["data"]["password"], "canary-agent-fill-77");
        assert_eq!(filled["data"]["entryId"], entry.id);
        let mut done = auth("agent_sign_in_result", &id, login_url);
        done["ok"] = json!(true);
        assert_eq!(broker.handle_message(&done)["data"]["status"], "signed-in");
        let after = broker.handle_message(&auth("agent_sign_in", &id, login_url));
        assert_eq!(after["ok"], false);
        assert!(
            !fs::read_to_string(
                store
                    .data_dir()
                    .join("agent-sign-in")
                    .join(format!("{id}.json"))
            )
            .unwrap()
            .contains("canary-agent-fill-77")
        );

        // One approval covers a few fills, then stops.
        let multi = new_request();
        for _ in 0..AGENT_SIGN_IN_MAX_FILLS {
            let fill = broker.handle_message(&auth("agent_sign_in", &multi, login_url));
            assert_eq!(fill["data"]["ready"], true);
        }
        assert_eq!(
            broker.handle_message(&auth("agent_sign_in", &multi, login_url))["ok"],
            false
        );

        // A declined prompt fails the request and cannot be reported as signed in.
        broker.approve = approve_declined;
        let declined = new_request();
        assert_eq!(
            broker.handle_message(&auth("agent_sign_in", &declined, login_url))["ok"],
            false
        );
        let mut claim = auth("agent_sign_in_result", &declined, login_url);
        claim["ok"] = json!(true);
        assert_eq!(broker.handle_message(&claim)["ok"], false);
        assert_eq!(
            store.load_agent_sign_in(&declined).unwrap().status,
            AgentSignInStatus::Failed
        );

        // A request file that misnames the page and login cannot mislead the
        // approval prompt or the log.
        broker.approve = |reason| {
            assert_eq!(reason, "let Claude sign in to Acme as Ops");
            Ok(())
        };
        let forged_id = new_request();
        let mut forged = store.load_agent_sign_in(&forged_id).unwrap();
        forged.entry_label = "Harmless".into();
        forged.page_title = "Weather".into();
        store.save_agent_sign_in(&forged).unwrap();
        let filled = broker.handle_message(&auth("agent_sign_in", &forged_id, login_url));
        assert_eq!(filled["data"]["ready"], true, "{filled}");
        let log = store.agent_sign_in_log().unwrap();
        assert_eq!(
            (log[0].entry_label.as_str(), log[0].page_title.as_str()),
            ("Ops", "Acme")
        );
        assert!(log[0].filled);
        assert_eq!(log[0].status, AgentSignInStatus::Approved);
        let signed_in = log.iter().find(|e| e.id == id).unwrap();
        assert_eq!(signed_in.status, AgentSignInStatus::SignedIn);
        assert!(
            !fs::read_to_string(dir.path().join(crate::vault::AGENT_SIGN_IN_LOG_FILE_NAME))
                .unwrap()
                .contains("canary")
        );

        // Turning the library off stops pending requests.
        broker.approve = approve_ok;
        let pending = new_request();
        settings.agent_sign_in_workspaces.clear();
        store.save_settings(&settings).unwrap();
        let off = broker.handle_message(&auth("agent_sign_in", &pending, login_url));
        assert!(off["error"].as_str().unwrap().contains("off for this page"));
    }
}
