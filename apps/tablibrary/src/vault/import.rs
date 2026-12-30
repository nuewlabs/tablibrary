// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Login import from the CSV exports of browsers and password managers.
//! Previews report rows without passwords; committing re-reads the same CSV
//! and adds the chosen new rows in one vault write.

use crate::model::LibraryError;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use zeroize::{Zeroize, Zeroizing};

use super::entries::normalize_entry;
use super::{
    CredentialEntry, CredentialStore, EntryKind, LoginTotp, VaultSession, normalize_https_login_url,
};

pub const MAX_IMPORT_CSV_BYTES: usize = 8 * 1024 * 1024;
const MAX_IMPORT_ROWS: usize = 10_000;

/// Parses RFC 4180 CSV: quoted fields may hold commas, doubled quotes, and
/// line breaks. A leading byte-order mark and blank lines are ignored.
fn parse_csv(text: &str) -> Result<Zeroizing<Vec<Vec<String>>>, LibraryError> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut rows: Zeroizing<Vec<Vec<String>>> = Zeroizing::new(Vec::new());
    let mut row = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if quoted {
            match c {
                '"' if chars.peek() == Some(&'"') => {
                    chars.next();
                    field.push('"');
                }
                '"' => quoted = false,
                _ => field.push(c),
            }
            continue;
        }
        match c {
            '"' if field.is_empty() => quoted = true,
            ',' => row.push(std::mem::take(&mut field)),
            '\r' if chars.peek() == Some(&'\n') => {}
            '\n' | '\r' => {
                row.push(std::mem::take(&mut field));
                end_row(&mut rows, &mut row)?;
            }
            _ => field.push(c),
        }
    }
    if quoted {
        field.zeroize();
        row.zeroize();
        return Err(LibraryError::Validation(
            "The CSV file ends inside a quoted field.".into(),
        ));
    }
    row.push(field);
    end_row(&mut rows, &mut row)?;
    Ok(rows)
}

fn end_row(rows: &mut Vec<Vec<String>>, row: &mut Vec<String>) -> Result<(), LibraryError> {
    let row = std::mem::take(row);
    if row.iter().all(|f| f.trim().is_empty()) {
        return Ok(());
    }
    if rows.len() > MAX_IMPORT_ROWS {
        return Err(LibraryError::Validation(format!(
            "The CSV file has more than {MAX_IMPORT_ROWS} rows."
        )));
    }
    rows.push(row);
    Ok(())
}

/// Column positions for one export format.
struct Columns {
    format: &'static str,
    label: Option<usize>,
    url: Option<usize>,
    username: Option<usize>,
    password: Option<usize>,
    totp: Option<usize>,
    note: Option<usize>,
    kind: Option<usize>,
}

fn detect_columns(header: &[String]) -> Result<Columns, LibraryError> {
    let names: Vec<String> = header.iter().map(|h| h.trim().to_lowercase()).collect();
    let find = |aliases: &[&str]| {
        aliases
            .iter()
            .find_map(|alias| names.iter().position(|n| n == alias))
    };
    let has = |name: &str| names.iter().any(|n| n == name);
    let format = if has("login_password") {
        "Bitwarden"
    } else if has("otpauth") {
        "1Password"
    } else if has("pwd") && has("matchurl") {
        "RoboForm"
    } else if has("httprealm") {
        "Firefox"
    } else if has("name") && has("url") && has("password") {
        "Chrome or Edge"
    } else {
        "CSV"
    };
    let columns = Columns {
        format,
        label: find(&["name", "title"]),
        url: find(&["login_uri", "url", "website", "uri"]),
        username: find(&["login_username", "username", "login", "user", "email"]),
        password: find(&["login_password", "password", "pwd"]),
        totp: find(&["login_totp", "otpauth", "totp", "one-time password"]),
        note: find(&["notes", "note"]),
        kind: if format == "Bitwarden" {
            find(&["type"])
        } else {
            None
        },
    };
    if columns.password.is_none() {
        return Err(LibraryError::Validation(
            "No password column found. Export logins as CSV from Chrome, Edge, Firefox, \
             1Password, Bitwarden, or RoboForm."
                .into(),
        ));
    }
    Ok(columns)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RowStatus {
    New,
    Duplicate,
    Invalid,
}

pub(super) struct AnalyzedRow {
    /// 1-based row number in the file, counting the header.
    pub(super) line: usize,
    pub(super) entry: CredentialEntry,
    pub(super) origin: Option<String>,
    status: RowStatus,
    warnings: Vec<String>,
    error: Option<String>,
}

pub(super) struct Analysis {
    pub(super) format: &'static str,
    pub(super) rows: Vec<AnalyzedRow>,
}

fn cell(row: &[String], at: Option<usize>) -> Option<String> {
    at.and_then(|i| row.get(i))
        .map(|v| v.trim())
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
}

fn host_label(url: &str) -> Option<String> {
    url::Url::parse(url).ok().and_then(|u| {
        u.host_str()
            .map(|h| h.trim_start_matches("www.").to_owned())
    })
}

pub(super) fn analyze(csv: &str, existing: &[CredentialEntry]) -> Result<Analysis, LibraryError> {
    let rows = parse_csv(csv)?;
    let (header, body) = rows
        .split_first()
        .ok_or_else(|| LibraryError::Validation("The CSV file is empty.".into()))?;
    let columns = detect_columns(header)?;
    let key = |origin: &Option<String>, label: &str, username: &Option<String>| {
        (
            origin.clone().unwrap_or_else(|| label.to_lowercase()),
            username.as_deref().unwrap_or("").to_lowercase(),
        )
    };
    let mut seen: HashSet<(String, String)> = HashSet::new();
    for e in existing
        .iter()
        .filter(|e| matches!(e.kind, EntryKind::Login | EntryKind::Sso))
    {
        let origins: Vec<Option<String>> = if e.approved_origins.is_empty() {
            vec![None]
        } else {
            e.approved_origins.iter().cloned().map(Some).collect()
        };
        for origin in origins {
            seen.insert(key(&origin, &e.label, &e.username));
        }
    }

    let mut analyzed = Vec::new();
    for (i, row) in body.iter().enumerate() {
        let line = i + 2;
        if let Some(kind) = cell(row, columns.kind)
            && !kind.eq_ignore_ascii_case("login")
        {
            continue;
        }
        let raw_url = cell(row, columns.url).map(|u| {
            u.split(['\n', ','])
                .next()
                .unwrap_or_default()
                .trim()
                .to_owned()
        });
        let username = cell(row, columns.username);
        // Spaces can be part of a password, so only an empty cell is dropped.
        let password = columns
            .password
            .and_then(|i| row.get(i))
            .filter(|v| !v.is_empty())
            .cloned();
        if raw_url.is_none() && username.is_none() && password.is_none() {
            continue;
        }
        let mut warnings = Vec::new();
        let (login_url, origin) = match raw_url.as_deref() {
            Some(url) => match normalize_https_login_url(url) {
                Ok((login_url, origin)) => (Some(login_url), Some(origin)),
                Err(_) => {
                    warnings.push("No HTTPS address, so it won't autofill.".to_owned());
                    (None, None)
                }
            },
            None => {
                warnings.push("No website address, so it won't autofill.".to_owned());
                (None, None)
            }
        };
        let totp = match cell(row, columns.totp).map(Zeroizing::new) {
            Some(raw) => match LoginTotp::parse(&raw) {
                Ok(_) => Some(raw.to_string()),
                Err(e) => {
                    warnings.push(format!("One-time code skipped: {e}"));
                    None
                }
            },
            None => None,
        };
        let label = cell(row, columns.label)
            .or_else(|| raw_url.as_deref().and_then(host_label))
            .or_else(|| username.clone())
            .unwrap_or_else(|| "Imported login".to_owned());
        let label: String = label.chars().take(160).collect();
        let mut entry = CredentialEntry {
            id: String::new(),
            kind: EntryKind::Login,
            label,
            username,
            password,
            pending_password: None,
            previous_passwords: Vec::new(),
            login_url,
            approved_origins: Vec::new(),
            match_path_prefix: None,
            tenant_hint: None,
            secure_note: cell(row, columns.note),
            totp,
            secret: None,
            created_at: String::new(),
            updated_at: String::new(),
        };
        let (status, error) = match normalize_entry(&mut entry) {
            Err(e) => (RowStatus::Invalid, Some(e.to_string())),
            Ok(()) if !seen.insert(key(&origin, &entry.label, &entry.username)) => {
                (RowStatus::Duplicate, None)
            }
            Ok(()) => (RowStatus::New, None),
        };
        analyzed.push(AnalyzedRow {
            line,
            entry,
            origin,
            status,
            warnings,
            error,
        });
    }
    Ok(Analysis {
        format: columns.format,
        rows: analyzed,
    })
}

impl CredentialStore {
    /// Reports what importing `csv` would add, without passwords or codes.
    pub fn preview_login_import(
        &self,
        session: &mut VaultSession,
        csv: &str,
    ) -> Result<Value, LibraryError> {
        let existing = self.list_entries(session)?;
        let analysis = analyze(csv, &existing)?;
        let rows: Vec<Value> = analysis
            .rows
            .iter()
            .map(|r| {
                json!({
                    "line": r.line,
                    "label": r.entry.label,
                    "username": r.entry.username,
                    "origin": r.origin,
                    "hasPassword": r.entry.password.is_some(),
                    "hasTotp": r.entry.totp.is_some(),
                    "status": match r.status {
                        RowStatus::New => "new",
                        RowStatus::Duplicate => "duplicate",
                        RowStatus::Invalid => "invalid",
                    },
                    "warnings": r.warnings,
                    "error": r.error,
                })
            })
            .collect();
        Ok(json!({ "format": analysis.format, "rows": rows }))
    }

    /// Adds the new rows of `csv` whose line numbers appear in `links`,
    /// linking each to the page ID mapped to it, if any.
    pub fn commit_login_import(
        &self,
        session: &mut VaultSession,
        csv: &str,
        links: &HashMap<usize, Option<String>>,
    ) -> Result<Value, LibraryError> {
        let existing = self.list_entries(session)?;
        let analysis = analyze(csv, &existing)?;
        let mut skipped = 0;
        let mut chosen = Vec::new();
        for row in analysis.rows {
            match links.get(&row.line) {
                Some(page_id) if row.status == RowStatus::New => {
                    chosen.push((row.entry, page_id.clone()));
                }
                Some(_) => skipped += 1,
                None => {}
            }
        }
        let imported = self.insert_entries(session, chosen)?;
        Ok(json!({ "imported": imported, "skipped": skipped }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csv_parser_handles_quotes_line_breaks_and_bom() {
        let rows =
            parse_csv("\u{feff}a,\"b,1\",\"say \"\"hi\"\"\"\r\n\r\nx,\"line1\nline2\",\n").unwrap();
        assert_eq!(
            *rows,
            vec![
                vec!["a".to_string(), "b,1".into(), "say \"hi\"".into()],
                vec!["x".to_string(), "line1\nline2".into(), String::new()],
            ]
        );
        assert!(parse_csv("a,\"open").is_err());
    }

    fn existing_login() -> CredentialEntry {
        CredentialEntry {
            id: "old".into(),
            kind: EntryKind::Login,
            label: "Example".into(),
            username: Some("Ada@example.com".into()),
            password: Some("x".into()),
            pending_password: None,
            previous_passwords: Vec::new(),
            login_url: None,
            approved_origins: vec!["https://example.com".into()],
            match_path_prefix: None,
            tenant_hint: None,
            secure_note: None,
            totp: None,
            secret: None,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn detects_formats_and_flags_duplicates_warnings_and_codes() {
        let bitwarden = "folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n\
            ,,login,Example,,,,https://example.com/login,ada@example.com,pw1,\n\
            ,,note,Secret note,body,,,,,,\n\
            ,,login,Mail,,,,https://mail.example.org,bob,pw2,GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ\n\
            ,,login,Mail,,,,https://mail.example.org,bob,pw2,\n\
            ,,login,Router,,,,http://192.168.0.1,admin,pw3,bad-code\n";
        let analysis = analyze(bitwarden, &[existing_login()]).unwrap();
        assert_eq!(analysis.format, "Bitwarden");
        let summary: Vec<_> = analysis
            .rows
            .iter()
            .map(|r| (r.line, r.status, r.entry.totp.is_some(), r.warnings.len()))
            .collect();
        assert_eq!(
            summary,
            [
                (2, RowStatus::Duplicate, false, 0),
                (4, RowStatus::New, true, 0),
                (5, RowStatus::Duplicate, false, 0),
                (6, RowStatus::New, false, 2),
            ]
        );
        assert_eq!(
            analysis.rows[1].entry.login_url.as_deref(),
            Some("https://mail.example.org/")
        );

        for (header, format) in [
            ("name,url,username,password,note", "Chrome or Edge"),
            (
                "Title,Url,Username,Password,OTPAuth,Favorite,Archived,Tags,Notes",
                "1Password",
            ),
            (
                "Name,Url,MatchUrl,Login,Pwd,Note,Folder,RfFieldsV2",
                "RoboForm",
            ),
            (
                "url,username,password,httpRealm,formActionOrigin,guid",
                "Firefox",
            ),
        ] {
            let columns =
                detect_columns(&header.split(',').map(str::to_owned).collect::<Vec<_>>()).unwrap();
            assert_eq!(columns.format, format);
        }
        assert!(analyze("title,website\nA,https://a.com\n", &[]).is_err());
    }
}
