// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! API tokens and SSH keys: validated on save and looked up by
//! `tablibrary run`, which hands them to one command.

use crate::model::LibraryError;
use zeroize::Zeroizing;

use super::{CredentialEntry, EntryKind};

pub const MAX_API_TOKEN_BYTES: usize = 8 * 1024;
pub const MAX_SSH_KEY_BYTES: usize = 16 * 1024;

/// Checks a developer secret's value, or that other kinds carry none. A
/// developer secret never keeps a password.
pub(super) fn normalize_secret(entry: &mut CredentialEntry) -> Result<(), LibraryError> {
    let raw = entry.secret.take().map(Zeroizing::new);
    if !entry.kind.is_developer_secret() {
        if raw.as_ref().is_some_and(|value| !value.trim().is_empty()) {
            return Err(LibraryError::Validation(
                "Only API tokens and SSH keys store a secret value.".into(),
            ));
        }
        return Ok(());
    }
    entry.password = None;
    entry.pending_password = None;
    let raw = raw
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| match entry.kind {
            EntryKind::SshKey => LibraryError::Validation("Paste the SSH private key.".into()),
            _ => LibraryError::Validation("Paste the API token.".into()),
        })?;
    entry.secret = Some(match entry.kind {
        EntryKind::SshKey => normalize_ssh_key(&raw)?,
        _ => normalize_api_token(&raw)?,
    });
    Ok(())
}

fn normalize_api_token(raw: &str) -> Result<String, LibraryError> {
    let token = raw.trim();
    if token.len() > MAX_API_TOKEN_BYTES {
        return Err(LibraryError::Validation(
            "An API token can be at most 8 KB.".into(),
        ));
    }
    if token.chars().any(char::is_control) {
        return Err(LibraryError::Validation(
            "An API token must be a single line.".into(),
        ));
    }
    Ok(token.to_string())
}

/// Keeps a PEM or OpenSSH private key with Unix line endings and the final
/// newline OpenSSH requires.
fn normalize_ssh_key(raw: &str) -> Result<String, LibraryError> {
    let key = raw.trim().replace("\r\n", "\n").replace('\r', "\n");
    if key.len() > MAX_SSH_KEY_BYTES {
        return Err(LibraryError::Validation(
            "An SSH key can be at most 16 KB.".into(),
        ));
    }
    let first = key.lines().next().unwrap_or("");
    let last = key.lines().last().unwrap_or("");
    if !(first.starts_with("-----BEGIN ")
        && first.ends_with("PRIVATE KEY-----")
        && last.starts_with("-----END ")
        && last.ends_with("PRIVATE KEY-----"))
    {
        return Err(LibraryError::Validation(
            "Paste the whole private key, from -----BEGIN to -----END.".into(),
        ));
    }
    Ok(format!("{key}\n"))
}

/// Finds the developer secret a command asked for, by entry ID or by label
/// (ignoring case). An ambiguous label lists the matching IDs.
pub fn find_developer_secret<'a>(
    entries: &'a [CredentialEntry],
    handle: &str,
) -> Result<&'a CredentialEntry, LibraryError> {
    let secrets = || entries.iter().filter(|e| e.kind.is_developer_secret());
    if let Some(entry) = secrets().find(|e| e.id == handle) {
        return Ok(entry);
    }
    let named: Vec<&CredentialEntry> = secrets()
        .filter(|e| e.label.eq_ignore_ascii_case(handle.trim()))
        .collect();
    match named.as_slice() {
        [entry] => Ok(entry),
        [] => Err(LibraryError::NotFound(format!(
            "No API token or SSH key is named '{handle}'."
        ))),
        several => Err(LibraryError::Validation(format!(
            "Several secrets are named '{handle}'; use an ID: {}.",
            several
                .iter()
                .map(|e| e.id.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(kind: EntryKind, label: &str, secret: Option<&str>) -> CredentialEntry {
        CredentialEntry {
            id: format!("id-{label}"),
            kind,
            label: label.into(),
            username: None,
            password: Some("leftover".into()),
            pending_password: None,
            previous_passwords: Vec::new(),
            login_url: None,
            approved_origins: vec![],
            match_path_prefix: None,
            tenant_hint: None,
            secure_note: None,
            totp: None,
            secret: secret.map(str::to_string),
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn secrets_are_checked_by_kind_and_never_keep_a_password() {
        let mut token = entry(EntryKind::ApiToken, "GitHub", Some("  ghp_abc123 \n"));
        normalize_secret(&mut token).unwrap();
        assert_eq!(token.secret.as_deref(), Some("ghp_abc123"));
        assert_eq!(token.password, None);

        let mut two_lines = entry(EntryKind::ApiToken, "Bad", Some("abc\ndef"));
        assert!(normalize_secret(&mut two_lines).is_err());
        let mut missing = entry(EntryKind::ApiToken, "Empty", Some("  "));
        assert!(normalize_secret(&mut missing).is_err());

        let pem = "-----BEGIN OPENSSH PRIVATE KEY-----\r\nb3BlbnNzaC1rZXk=\r\n-----END OPENSSH PRIVATE KEY-----";
        let mut key = entry(EntryKind::SshKey, "Deploy", Some(pem));
        normalize_secret(&mut key).unwrap();
        assert_eq!(
            key.secret.as_deref(),
            Some(
                "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk=\n-----END OPENSSH PRIVATE KEY-----\n"
            )
        );
        let mut public = entry(EntryKind::SshKey, "Pub", Some("ssh-ed25519 AAAA user@host"));
        assert!(normalize_secret(&mut public).is_err());

        let mut login = entry(EntryKind::Login, "Site", Some("stray"));
        assert!(normalize_secret(&mut login).is_err());
        let mut login = entry(EntryKind::Login, "Site", None);
        normalize_secret(&mut login).unwrap();
        assert_eq!(login.password.as_deref(), Some("leftover"));
    }

    #[test]
    fn secrets_are_found_by_id_or_unique_label_only() {
        let entries = vec![
            entry(EntryKind::ApiToken, "GitHub", Some("a")),
            entry(EntryKind::SshKey, "Deploy", Some("b")),
            entry(EntryKind::Login, "Bank", None),
        ];
        assert_eq!(
            find_developer_secret(&entries, "id-Deploy").unwrap().label,
            "Deploy"
        );
        assert_eq!(
            find_developer_secret(&entries, "github").unwrap().id,
            "id-GitHub"
        );
        assert!(find_developer_secret(&entries, "Bank").is_err());
        assert!(find_developer_secret(&entries, "id-Bank").is_err());

        let mut twins = entries;
        let mut twin = entry(EntryKind::ApiToken, "GitHub", Some("c"));
        twin.id = "id-GitHub-2".into();
        twins.push(twin);
        let err = find_developer_secret(&twins, "GitHub")
            .unwrap_err()
            .to_string();
        assert!(err.contains("id-GitHub, id-GitHub-2"));
    }
}
