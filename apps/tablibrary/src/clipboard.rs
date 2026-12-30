// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Copies vault secrets to the system clipboard and clears them after a
//! timeout, unless something else has been copied since. Only a marker of the
//! copy is kept, never the secret.

use crate::model::LibraryError;
use crate::vault::{CredentialStore, EntryKind, LoginTotp, VaultSession};
use serde_json::{Value, json};
use std::ops::RangeInclusive;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::Duration;
use zeroize::Zeroizing;

pub const DEFAULT_CLEAR_SECONDS: u64 = 30;
pub const CLEAR_SECONDS_RANGE: RangeInclusive<u64> = 10..=120;

/// Copies `text` and clears it after `clear_after` if the clipboard still
/// holds it. A later copy replaces the pending clear.
pub fn copy_secret(text: &str, clear_after: Duration) -> Result<(), LibraryError> {
    let generation = TRACKER.copy(&SystemClipboard, text)?;
    thread::spawn(move || {
        thread::sleep(clear_after);
        TRACKER.expire(&SystemClipboard, generation);
    });
    Ok(())
}

/// Clears a pending secret now, if the clipboard still holds it. Called when
/// the vault locks or the process that copied it exits.
pub fn clear_now() {
    TRACKER.clear_now(&SystemClipboard);
}

trait Backend {
    /// Writes `text` and returns a marker identifying this clipboard content.
    fn write(&self, text: &str) -> Result<u64, LibraryError>;
    fn holds(&self, marker: u64) -> bool;
    fn clear(&self);
}

#[derive(Clone, Copy)]
struct Pending {
    generation: u64,
    marker: u64,
}

struct Tracker {
    pending: Mutex<Option<Pending>>,
    next: AtomicU64,
}

static TRACKER: Tracker = Tracker::new();

impl Tracker {
    const fn new() -> Self {
        Self {
            pending: Mutex::new(None),
            next: AtomicU64::new(0),
        }
    }

    fn copy(&self, backend: &impl Backend, text: &str) -> Result<u64, LibraryError> {
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        let marker = backend.write(text)?;
        let generation = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        *pending = Some(Pending { generation, marker });
        Ok(generation)
    }

    fn expire(&self, backend: &impl Backend, generation: u64) {
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(p) = *pending
            && p.generation == generation
        {
            *pending = None;
            if backend.holds(p.marker) {
                backend.clear();
            }
        }
    }

    fn clear_now(&self, backend: &impl Backend) {
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(p) = pending.take()
            && backend.holds(p.marker)
        {
            backend.clear();
        }
    }
}

struct SystemClipboard;

#[cfg(windows)]
impl Backend for SystemClipboard {
    fn write(&self, text: &str) -> Result<u64, LibraryError> {
        crate::win::set_secret_clipboard_text(text)
            .map(u64::from)
            .ok_or_else(|| LibraryError::Other("Could not copy to the clipboard.".into()))
    }

    fn holds(&self, marker: u64) -> bool {
        u64::from(crate::win::clipboard_sequence_number()) == marker
    }

    fn clear(&self) {
        crate::win::empty_clipboard();
    }
}

#[cfg(target_os = "macos")]
impl Backend for SystemClipboard {
    fn write(&self, text: &str) -> Result<u64, LibraryError> {
        if mac::pbcopy(text.as_bytes()) {
            Ok(mac::marker(text.as_bytes()))
        } else {
            Err(LibraryError::Other(
                "Could not copy to the clipboard.".into(),
            ))
        }
    }

    fn holds(&self, marker: u64) -> bool {
        mac::pbpaste().is_some_and(|current| mac::marker(&current) == marker)
    }

    fn clear(&self) {
        mac::pbcopy(b"");
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use sha2::{Digest, Sha256};
    use std::io::Write;
    use std::process::{Command, Stdio};
    use zeroize::Zeroizing;

    pub(super) fn marker(bytes: &[u8]) -> u64 {
        let digest = Sha256::digest(bytes);
        let mut prefix = [0u8; 8];
        prefix.copy_from_slice(&digest[..8]);
        u64::from_le_bytes(prefix)
    }

    pub(super) fn pbcopy(bytes: &[u8]) -> bool {
        let Ok(mut child) = Command::new("pbcopy")
            .env("LANG", "en_US.UTF-8")
            .stdin(Stdio::piped())
            .spawn()
        else {
            return false;
        };
        if let Some(mut stdin) = child.stdin.take()
            && stdin.write_all(bytes).is_err()
        {
            let _ = child.wait();
            return false;
        }
        child.wait().is_ok_and(|s| s.success())
    }

    pub(super) fn pbpaste() -> Option<Zeroizing<Vec<u8>>> {
        let output = Command::new("pbpaste")
            .env("LANG", "en_US.UTF-8")
            .stderr(Stdio::null())
            .output()
            .ok()?;
        let stdout = Zeroizing::new(output.stdout);
        output.status.success().then_some(stdout)
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
impl Backend for SystemClipboard {
    fn write(&self, _text: &str) -> Result<u64, LibraryError> {
        Err(LibraryError::Validation(
            "Copying secrets to the clipboard isn't supported on this platform.".into(),
        ))
    }

    fn holds(&self, _marker: u64) -> bool {
        false
    }

    fn clear(&self) {}
}

const MAX_COPY_TEXT_BYTES: usize = 128 * 1024;

/// Handles a dashboard or extension copy request in an unlocked session.
/// `request` names an `entryId` and a `field` (`password`, `previousPassword`
/// with its `previousId`, `secureNote`, `secret`, or `totp`, which copies the current one-time code), or carries `text` from a
/// secure-note editor that may not be saved yet.
pub fn copy_vault_secret(
    store: &CredentialStore,
    session: &mut VaultSession,
    request: &Value,
) -> Result<Value, LibraryError> {
    let text = match request.get("text") {
        Some(text) => {
            let text = text
                .as_str()
                .ok_or_else(|| LibraryError::Validation("text must be a string.".into()))?;
            if text.len() > MAX_COPY_TEXT_BYTES {
                return Err(LibraryError::Validation(
                    "Text is too large to copy.".into(),
                ));
            }
            if !store.session_is_current(session)? {
                return Err(LibraryError::Validation("Vault is locked.".into()));
            }
            Zeroizing::new(text.to_owned())
        }
        None => entry_secret(store, session, request)?,
    };
    if text.is_empty() {
        return Err(LibraryError::Validation("Nothing to copy.".into()));
    }
    let clear_after = store.load_or_create_settings()?.clipboard_clear_after();
    copy_secret(&text, clear_after)?;
    Ok(json!({ "copied": true, "clearAfterSeconds": clear_after.as_secs() }))
}

fn entry_secret(
    store: &CredentialStore,
    session: &mut VaultSession,
    request: &Value,
) -> Result<Zeroizing<String>, LibraryError> {
    let entry_id = request
        .get("entryId")
        .and_then(Value::as_str)
        .ok_or_else(|| LibraryError::Validation("entryId is required.".into()))?;
    let field = request.get("field").and_then(Value::as_str).unwrap_or("");
    let mut entry = store
        .list_entries(session)?
        .into_iter()
        .find(|e| e.id == entry_id)
        .ok_or_else(|| LibraryError::NotFound(format!("Entry '{entry_id}' not found.")))?;
    let (value, name) = match field {
        "password" => (entry.password.take(), "password"),
        "previousPassword" => {
            let id = request.get("previousId").and_then(Value::as_str);
            let previous = entry
                .previous_passwords
                .iter()
                .find(|p| Some(p.id.as_str()) == id)
                .map(|p| p.password.clone());
            (previous, "previous password")
        }
        "secureNote" => (entry.secure_note.take(), "secure note"),
        "secret" if entry.kind == EntryKind::SshKey => (entry.secret.take(), "SSH key"),
        "secret" => (entry.secret.take(), "API token"),
        "totp" => {
            let seed = entry
                .totp
                .take()
                .map(Zeroizing::new)
                .ok_or_else(|| LibraryError::Validation("No one-time code saved.".into()))?;
            let code = LoginTotp::parse(&seed)?.current_code()?;
            return Ok(Zeroizing::new(code.code));
        }
        _ => {
            return Err(LibraryError::Validation(
                "field must be 'password', 'previousPassword', 'secureNote', 'secret', or 'totp'."
                    .into(),
            ));
        }
    };
    value
        .filter(|v| !v.is_empty())
        .map(Zeroizing::new)
        .ok_or_else(|| LibraryError::Validation(format!("No {name} saved.")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Default)]
    struct FakeClipboard {
        content: RefCell<String>,
        writes: RefCell<u64>,
    }

    impl FakeClipboard {
        fn user_copies(&self, text: &str) {
            *self.content.borrow_mut() = text.into();
            *self.writes.borrow_mut() += 1;
        }
    }

    impl Backend for FakeClipboard {
        fn write(&self, text: &str) -> Result<u64, LibraryError> {
            self.user_copies(text);
            Ok(*self.writes.borrow())
        }

        fn holds(&self, marker: u64) -> bool {
            *self.writes.borrow() == marker
        }

        fn clear(&self) {
            self.user_copies("");
        }
    }

    #[test]
    fn copy_request_rejects_unknown_fields_empty_secrets_and_locked_sessions() {
        use crate::vault::{CredentialEntry, EntryKind, KdfParams};

        let dir = tempfile::TempDir::new().unwrap();
        let store = CredentialStore::with_test_kdf(dir.path());
        let (_, mut session) = store
            .init_vault(
                "clipboard-test-passphrase",
                KdfParams {
                    memory_kib: 1024,
                    iterations: 1,
                    parallelism: 1,
                },
            )
            .unwrap();
        let entry = store
            .upsert_entry(
                &mut session,
                CredentialEntry {
                    id: String::new(),
                    kind: EntryKind::Login,
                    label: "Portal".into(),
                    username: Some("alice@acme.example".into()),
                    password: None,
                    pending_password: None,
                    previous_passwords: Vec::new(),
                    login_url: Some("https://login.acme.example/".into()),
                    approved_origins: vec![],
                    match_path_prefix: None,
                    tenant_hint: None,
                    secure_note: None,
                    totp: None,
                    secret: None,
                    created_at: String::new(),
                    updated_at: String::new(),
                },
            )
            .unwrap();

        let error = |request: Value, session: &mut VaultSession| {
            copy_vault_secret(&store, session, &request)
                .unwrap_err()
                .to_string()
        };
        assert_eq!(
            error(
                json!({ "entryId": entry.id, "field": "username" }),
                &mut session
            ),
            "field must be 'password', 'previousPassword', 'secureNote', 'secret', or 'totp'."
        );
        assert_eq!(
            error(
                json!({ "entryId": entry.id, "field": "previousPassword", "previousId": "none" }),
                &mut session
            ),
            "No previous password saved."
        );
        assert_eq!(
            error(
                json!({ "entryId": entry.id, "field": "password" }),
                &mut session
            ),
            "No password saved."
        );
        assert_eq!(
            error(json!({ "text": "" }), &mut session),
            "Nothing to copy."
        );

        session.lock();
        assert_eq!(
            error(json!({ "text": "secret" }), &mut session),
            "Vault is locked."
        );
    }

    #[test]
    fn expiry_clears_only_the_latest_unchanged_copy() {
        let tracker = Tracker::new();
        let clipboard = FakeClipboard::default();

        let first = tracker.copy(&clipboard, "first-secret").unwrap();
        let second = tracker.copy(&clipboard, "second-secret").unwrap();
        tracker.expire(&clipboard, first);
        assert_eq!(*clipboard.content.borrow(), "second-secret");

        tracker.expire(&clipboard, second);
        assert_eq!(*clipboard.content.borrow(), "");
    }

    #[test]
    fn expiry_and_clear_now_keep_what_the_user_copied_since() {
        let tracker = Tracker::new();
        let clipboard = FakeClipboard::default();

        let generation = tracker.copy(&clipboard, "secret").unwrap();
        clipboard.user_copies("user text");
        tracker.expire(&clipboard, generation);
        assert_eq!(*clipboard.content.borrow(), "user text");

        tracker.copy(&clipboard, "secret").unwrap();
        clipboard.user_copies("more user text");
        tracker.clear_now(&clipboard);
        assert_eq!(*clipboard.content.borrow(), "more user text");
    }

    #[test]
    fn clear_now_removes_a_pending_secret_once() {
        let tracker = Tracker::new();
        let clipboard = FakeClipboard::default();

        let generation = tracker.copy(&clipboard, "secret").unwrap();
        tracker.clear_now(&clipboard);
        assert_eq!(*clipboard.content.borrow(), "");

        clipboard.user_copies("later text");
        tracker.expire(&clipboard, generation);
        assert_eq!(*clipboard.content.borrow(), "later text");
    }
}
