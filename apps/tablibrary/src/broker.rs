// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::extension::BrowserTarget;
use crate::model::LibraryError;
use crate::vault::{
    CredentialEntry, CredentialStore, EntryKind, GeneratorPolicy, VaultSession, generate_secret,
    normalize_https_origin, origin_matches_approved,
};
use directories::BaseDirs;
use serde_json::{Value, json};
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

pub const NATIVE_HOST_NAME: &str = "com.nuewlabs.tablibrary.vault";
pub const DEFAULT_EXTENSION_ID: &str = "knamkfagnbeolkffeiphkomdbkncoebe";
pub const MAX_NATIVE_MESSAGE_BYTES: usize = 1024 * 1024;

pub fn native_host_manifest_path(browser: BrowserTarget) -> Result<PathBuf, LibraryError> {
    let base = BaseDirs::new()
        .ok_or_else(|| LibraryError::Other("Unable to determine user home directory.".into()))?;
    let home = base.home_dir();
    let dir = if cfg!(target_os = "macos") {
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

fn shell_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

pub fn write_native_host_launcher(
    data_dir: &Path,
    exe_path: &Path,
) -> Result<PathBuf, LibraryError> {
    fs::create_dir_all(data_dir)?;
    let launcher = data_dir.join("vault-host.sh");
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
    let manifest = render_native_host_manifest(&launcher, &[DEFAULT_EXTENSION_ID]);
    fs::write(&dest, serde_json::to_vec_pretty(&manifest)?)?;
    Ok(dest)
}

pub fn is_any_native_host_installed() -> bool {
    [
        BrowserTarget::Chrome,
        BrowserTarget::Edge,
        BrowserTarget::Brave,
        BrowserTarget::Arc,
    ]
    .iter()
    .any(|b| native_host_manifest_path(*b).is_ok_and(|p| p.is_file()))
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
}

impl VaultBroker {
    pub fn new(store: CredentialStore) -> Self {
        Self {
            store,
            session: None,
        }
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
            "pair" => self.op_pair(req),
            "unlock" => self.op_unlock(req),
            "lock" => {
                self.lock();
                Ok(json!({ "locked": true }))
            }
            "generate" => self.op_generate(req),
            "list_entries_for_origin" => self.op_list_entries_for_origin(req),
            "get_fill_secret" => self.op_get_fill_secret(req),
            "upsert_entry" => self.op_upsert_entry(req),
            "bind_page" => self.op_bind_page(req),
            "get_sensitive_note" => self.op_get_sensitive_note(req),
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
            "totpEnabled": self.store.has_totp_enabled().unwrap_or(false)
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
        let session = if let Some(rec) = req.get("recoveryKey").and_then(Value::as_str) {
            self.store.unlock_with_recovery_key(rec)?
        } else {
            let passphrase = req
                .get("passphrase")
                .and_then(Value::as_str)
                .ok_or_else(|| LibraryError::Validation("passphrase is required.".into()))?;
            let totp = req.get("totpCode").and_then(Value::as_str);
            self.store.unlock_with_passphrase(passphrase, totp)?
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
                    "tenantHint": e.tenant_hint,
                    "approvedOrigins": e.approved_origins
                })
            })
            .collect();
        Ok(json!({
            "origin": normalized,
            "entries": summaries
        }))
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
        Ok(json!({
            "entryId": entry.id,
            "origin": normalized,
            "username": entry.username,
            "password": entry.password
        }))
    }

    fn op_upsert_entry(&mut self, req: &Value) -> Result<Value, LibraryError> {
        self.require_paired(req)?;
        let entry_val = req
            .get("entry")
            .ok_or_else(|| LibraryError::Validation("entry object is required.".into()))?;
        let entry: CredentialEntry = serde_json::from_value(entry_val.clone())?;
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| LibraryError::Validation("Vault is locked.".into()))?;
        let saved = self.store.upsert_entry(session, entry)?;
        Ok(json!({
            "id": saved.id,
            "kind": saved.kind,
            "label": saved.label,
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
        let bindings = self.store.list_bindings(session)?;
        let entries = self.store.list_entries(session)?;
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

pub fn run_native_messaging_loop(store: CredentialStore) -> Result<(), LibraryError> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();
    let mut broker = VaultBroker::new(store);
    while let Some(frame) = read_native_frame(&mut reader)? {
        let reply = broker.handle_message(&frame);
        write_native_frame(&mut writer, &reply)?;
    }
    broker.lock();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::KdfParams;
    use tempfile::TempDir;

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
                    login_url: Some("https://login.acme.example/sign-in".into()),
                    approved_origins: vec![],
                    tenant_hint: Some("prod".into()),
                    secure_note: None,
                    created_at: String::new(),
                    updated_at: String::new(),
                },
            )
            .unwrap();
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
    fn native_host_launcher_and_manifest_pin_exact_extension_id() {
        let dir = TempDir::new().unwrap();
        let fake_exe = Path::new("/Applications/My Apps/tablibrary");
        let launcher = write_native_host_launcher(dir.path(), fake_exe).unwrap();
        let script = fs::read_to_string(&launcher).unwrap();
        assert!(script.contains("'/Applications/My Apps/tablibrary' vault-host"));

        let manifest = render_native_host_manifest(&launcher, &[DEFAULT_EXTENSION_ID]);
        assert_eq!(manifest["name"], NATIVE_HOST_NAME);
        assert_eq!(manifest["type"], "stdio");
        assert_eq!(
            manifest["allowed_origins"],
            json!([format!("chrome-extension://{DEFAULT_EXTENSION_ID}/")])
        );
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
}
