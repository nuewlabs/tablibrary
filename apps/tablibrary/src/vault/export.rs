// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Unencrypted CSV export of vault logins in formats other password managers
//! and browsers import. Callers gate it behind a fresh approval.

use crate::model::LibraryError;
use zeroize::Zeroizing;

use super::{CredentialEntry, CredentialStore, EntryKind, VaultSession};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExportFormat {
    /// `name,url,username,password,note`: Chrome, Edge, Firefox, RoboForm.
    Chrome,
    /// Bitwarden's login columns, including one-time codes.
    Bitwarden,
    /// 1Password's CSV columns, including one-time codes.
    OnePassword,
}

impl ExportFormat {
    pub fn parse(raw: &str) -> Result<Self, LibraryError> {
        match raw {
            "chrome" => Ok(Self::Chrome),
            "bitwarden" => Ok(Self::Bitwarden),
            "1password" => Ok(Self::OnePassword),
            _ => Err(LibraryError::Validation(
                "format must be 'chrome', 'bitwarden', or '1password'.".into(),
            )),
        }
    }

    fn file_stem(self) -> &'static str {
        match self {
            Self::Chrome => "chrome",
            Self::Bitwarden => "bitwarden",
            Self::OnePassword => "1password",
        }
    }

    fn header(self) -> &'static [&'static str] {
        match self {
            Self::Chrome => &["name", "url", "username", "password", "note"],
            Self::Bitwarden => &[
                "folder",
                "favorite",
                "type",
                "name",
                "notes",
                "fields",
                "reprompt",
                "login_uri",
                "login_username",
                "login_password",
                "login_totp",
            ],
            Self::OnePassword => &["Title", "Url", "Username", "Password", "OTPAuth", "Notes"],
        }
    }

    fn row<'a>(self, e: &'a CredentialEntry, url: &'a str) -> Vec<&'a str> {
        let s = |v: &'a Option<String>| v.as_deref().unwrap_or("");
        let (label, user, pass, note, totp) = (
            e.label.as_str(),
            s(&e.username),
            s(&e.password),
            s(&e.secure_note),
            s(&e.totp),
        );
        match self {
            Self::Chrome => vec![label, url, user, pass, note],
            Self::Bitwarden => vec!["", "", "login", label, note, "", "", url, user, pass, totp],
            Self::OnePassword => vec![label, url, user, pass, totp, note],
        }
    }
}

/// The finished file: its suggested name, CSV text, and what was left out.
pub struct LoginExport {
    pub filename: String,
    pub csv: Zeroizing<String>,
    pub exported: usize,
    pub skipped: usize,
}

fn push_field(out: &mut String, value: &str) {
    if value.contains([',', '"', '\r', '\n']) || value.trim() != value {
        out.push('"');
        out.push_str(&value.replace('"', "\"\""));
        out.push('"');
    } else {
        out.push_str(value);
    }
}

fn push_row(out: &mut String, fields: &[&str]) {
    for (i, field) in fields.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        push_field(out, field);
    }
    out.push_str("\r\n");
}

/// Writes logins as CSV; single sign-on logins and sensitive notes hold no
/// password another manager could import, so they are counted as skipped.
pub(super) fn export_csv(
    entries: &[CredentialEntry],
    format: ExportFormat,
) -> (Zeroizing<String>, usize) {
    let mut out = Zeroizing::new(String::new());
    push_row(&mut out, format.header());
    let mut exported = 0;
    for entry in entries.iter().filter(|e| e.kind == EntryKind::Login) {
        let url = entry
            .login_url
            .as_deref()
            .or_else(|| entry.approved_origins.first().map(String::as_str))
            .unwrap_or("");
        push_row(&mut out, &format.row(entry, url));
        exported += 1;
    }
    (out, exported)
}

impl CredentialStore {
    /// Exports every login in the unlocked vault as an unencrypted CSV.
    pub fn export_logins_csv(
        &self,
        session: &mut VaultSession,
        format: ExportFormat,
        date: &str,
    ) -> Result<LoginExport, LibraryError> {
        let entries = self.list_entries(session)?;
        let (csv, exported) = export_csv(&entries, format);
        Ok(LoginExport {
            filename: format!("tablibrary-logins-{}-{date}.csv", format.file_stem()),
            csv,
            exported,
            skipped: entries.len() - exported,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::import::analyze;
    use super::*;

    fn entry(kind: EntryKind, label: &str, password: Option<&str>) -> CredentialEntry {
        CredentialEntry {
            id: label.into(),
            kind,
            label: label.into(),
            username: Some("ada".into()),
            password: password.map(Into::into),
            pending_password: None,
            previous_passwords: Vec::new(),
            login_url: Some("https://example.com/login".into()),
            approved_origins: vec!["https://example.com".into()],
            match_path_prefix: None,
            tenant_hint: None,
            secure_note: Some("line 1\nsay \"hi\", ok".into()),
            totp: Some(
                "otpauth://totp/?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&algorithm=SHA1&digits=6&period=30"
                    .into(),
            ),
            secret: None,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn exports_logins_that_round_trip_through_import() {
        let entries = [
            entry(EntryKind::Login, "Example, Inc.", Some(" pa,ss\"word ")),
            entry(EntryKind::Sso, "Work SSO", None),
        ];
        for (format, name, keeps_totp) in [
            (ExportFormat::Chrome, "Chrome or Edge", false),
            (ExportFormat::Bitwarden, "Bitwarden", true),
            (ExportFormat::OnePassword, "1Password", true),
        ] {
            let (csv, exported) = export_csv(&entries, format);
            assert_eq!(exported, 1);
            let analysis = analyze(&csv, &[]).unwrap();
            assert_eq!(analysis.format, name);
            let [row] = analysis.rows.as_slice() else {
                panic!("one row expected for {name}");
            };
            assert_eq!(row.entry.label, "Example, Inc.");
            assert_eq!(row.entry.username.as_deref(), Some("ada"));
            assert_eq!(row.entry.password.as_deref(), Some(" pa,ss\"word "));
            assert_eq!(
                row.entry.secure_note.as_deref(),
                Some("line 1\nsay \"hi\", ok")
            );
            assert_eq!(row.entry.totp.is_some(), keeps_totp, "{name}");
            assert_eq!(row.origin.as_deref(), Some("https://example.com"));
        }
    }
}
