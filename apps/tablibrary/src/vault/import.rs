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
/// line breaks. A leading byte-order mark and blank lines are ignored. Classic
/// KeePass files instead escape quotes and backslashes with a backslash.
fn parse_csv(
    text: &str,
    separator: char,
    backslash_escapes: bool,
) -> Result<Zeroizing<Vec<Vec<String>>>, LibraryError> {
    let text = strip_bom(text);
    let mut rows: Zeroizing<Vec<Vec<String>>> = Zeroizing::new(Vec::new());
    let mut row = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if quoted {
            match c {
                '\\' if backslash_escapes && matches!(chars.peek(), Some('"' | '\\')) => {
                    field.extend(chars.next());
                }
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
            c if c == separator => row.push(std::mem::take(&mut field)),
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

fn strip_bom(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

/// The separator the header line uses most: a comma, semicolon, or tab.
fn detect_separator(text: &str) -> char {
    let header = strip_bom(text).trim_start().lines().next().unwrap_or("");
    let count = |sep: char| header.matches(sep).count();
    [';', '\t'].into_iter().fold(
        ',',
        |best, sep| if count(sep) > count(best) { sep } else { best },
    )
}

/// Reads the rows with the quoting rules of the program that wrote them.
fn read_rows(text: &str) -> Result<Zeroizing<Vec<Vec<String>>>, LibraryError> {
    let separator = detect_separator(text);
    let header = strip_bom(text).trim_start().lines().next().unwrap_or("");
    let is_keepass = parse_csv(header, separator, false)
        .ok()
        .and_then(|rows| rows.first().map(|row| detect_format(&lowercase(row))))
        == Some("KeePass");
    parse_csv(text, separator, is_keepass)
}

fn lowercase(header: &[String]) -> Vec<String> {
    header.iter().map(|h| h.trim().to_lowercase()).collect()
}

/// Columns that describe the export rather than the login.
const METADATA_COLUMNS: &[&str] = &[
    "archived",
    "created",
    "createtime",
    "fav",
    "favorite",
    "formactionorigin",
    "guid",
    "httprealm",
    "icon",
    "last modified",
    "matchurl",
    "modifytime",
    "reprompt",
    "timecreated",
    "timelastused",
    "timepasswordchanged",
];

/// Column positions for one export format.
struct Columns {
    names: Vec<String>,
    format: &'static str,
    label: Option<usize>,
    url: Option<usize>,
    /// JSON lists of further addresses.
    more_urls: Option<usize>,
    /// Most specific first; a row uses the first one it fills in.
    usernames: Vec<usize>,
    password: Option<usize>,
    totp: Option<usize>,
    note: Option<usize>,
    custom_fields: Option<usize>,
    kind: Option<usize>,
}

impl Columns {
    fn is_mapped(&self, at: usize) -> bool {
        self.usernames.contains(&at)
            || [
                self.label,
                self.url,
                self.more_urls,
                self.password,
                self.totp,
                self.note,
                self.custom_fields,
                self.kind,
            ]
            .contains(&Some(at))
    }
}

fn detect_format(names: &[String]) -> &'static str {
    let at = |name: &str| names.iter().position(|n| n == name);
    let has = |name: &str| at(name).is_some();
    if has("login_password") {
        "Bitwarden"
    } else if has("grouping") && has("extra") {
        "LastPass"
    } else if has("autofillurls") || (has("vault") && has("createtime")) {
        "Proton Pass"
    } else if has("additional_urls") || has("cardholdername") {
        "NordPass"
    } else if has("username2") || has("otpsecret") || has("otpurl") {
        "Dashlane"
    } else if has("login name") && has("web site") {
        "KeePass"
    } else if has("group") && has("title") {
        "KeePassXC"
    } else if has("otpauth") {
        // Apple writes the same columns as 1Password with the notes first.
        if at("notes").is_some_and(|notes| Some(notes) < at("otpauth")) {
            "Apple Passwords"
        } else {
            "1Password"
        }
    } else if has("pwd") && has("matchurl") {
        "RoboForm"
    } else if has("httprealm") {
        "Firefox"
    } else if has("name") && has("url") && has("password") {
        "Chrome or Edge"
    } else {
        "CSV"
    }
}

fn detect_columns(header: &[String]) -> Result<Columns, LibraryError> {
    let names = lowercase(header);
    let format = detect_format(&names);
    let find = |aliases: &[&str]| {
        aliases
            .iter()
            .find_map(|alias| names.iter().position(|n| n == alias))
    };
    let columns = Columns {
        format,
        label: find(&["name", "title", "account"]),
        url: find(&["login_uri", "url", "website", "web site", "uri"]),
        more_urls: find(&["additional_urls", "autofillurls"]),
        usernames: [
            "login_username",
            "username",
            "login",
            "login name",
            "user",
            "email",
            "username2",
            "username3",
        ]
        .iter()
        .filter_map(|name| find(&[name]))
        .collect(),
        password: find(&["login_password", "password", "pwd"]),
        totp: find(&[
            "login_totp",
            "otpauth",
            "totp",
            "otpsecret",
            "otpurl",
            "one-time password",
        ]),
        note: find(&["notes", "note", "comments", "extra"]),
        custom_fields: match format {
            "Bitwarden" => find(&["fields"]),
            "NordPass" => find(&["custom_fields"]),
            _ => None,
        },
        kind: match format {
            "Bitwarden" | "NordPass" | "Proton Pass" => find(&["type"]),
            _ => None,
        },
        names,
    };
    if columns.password.is_none() {
        return Err(LibraryError::Validation(
            "No password column found. Export logins as CSV from a browser or password manager."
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
    /// Secure notes, which the vault keeps with a page rather than a site.
    skipped_notes: usize,
    /// Cards, identities, and other items that are not logins.
    skipped_other: usize,
    /// Columns that hold data for a login but have no place in the vault.
    unused_columns: Vec<String>,
}

fn cell(row: &[String], at: Option<usize>) -> Option<String> {
    at.and_then(|i| row.get(i))
        .map(|v| v.trim())
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
}

/// The addresses in a cell. Managers join several with commas or line breaks;
/// a comma that does not start another address belongs to the one before it.
fn split_urls(cell: &str) -> Vec<String> {
    let mut urls: Vec<String> = Vec::new();
    for line in cell.split(['\r', '\n']) {
        for (i, part) in line.split(',').enumerate() {
            match urls.last_mut() {
                Some(last) if i > 0 && !part.contains("://") => {
                    last.push(',');
                    last.push_str(part);
                }
                _ => urls.push(part.to_owned()),
            }
        }
    }
    urls.iter()
        .map(|u| u.trim().to_owned())
        .filter(|u| !u.is_empty())
        .collect()
}

/// Custom fields as `name: value` lines. Text that is not a JSON list of
/// fields is kept as written.
fn custom_field_lines(cell: &str) -> String {
    let Ok(Value::Array(fields)) = serde_json::from_str::<Value>(cell) else {
        return cell.to_owned();
    };
    fields
        .iter()
        .map(|field| {
            let text = |keys: [&str; 2]| {
                keys.iter()
                    .find_map(|k| field.get(k).and_then(Value::as_str))
            };
            match (text(["label", "name"]), text(["value", "text"])) {
                (Some(label), Some(value)) => format!("{label}: {value}"),
                _ => field.to_string(),
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The HTTPS address and origin of a website cell. KeePass and others often
/// hold a bare domain such as `example.com`, which is read as HTTPS; other
/// schemes, IP addresses, and one-word names are not guessed at.
fn https_address(raw: &str) -> Option<(String, String)> {
    if let Ok(found) = normalize_https_login_url(raw) {
        return Some(found);
    }
    if raw.contains("://") || raw.contains('@') || raw.contains(char::is_whitespace) {
        return None;
    }
    let url = format!("https://{raw}");
    let is_domain = url::Url::parse(&url)
        .is_ok_and(|u| matches!(u.host(), Some(url::Host::Domain(host)) if host.contains('.')));
    is_domain
        .then(|| normalize_https_login_url(&url).ok())
        .flatten()
}

fn host_label(url: &str) -> Option<String> {
    url::Url::parse(url).ok().and_then(|u| {
        u.host_str()
            .map(|h| h.trim_start_matches("www.").to_owned())
    })
}

pub(super) fn analyze(csv: &str, existing: &[CredentialEntry]) -> Result<Analysis, LibraryError> {
    let rows = read_rows(csv)?;
    let (header, body) = rows
        .split_first()
        .ok_or_else(|| LibraryError::Validation("The CSV file is empty.".into()))?;
    let columns = detect_columns(header)?;
    // A name is weaker evidence than a site, so two logins without one count
    // as the same only when their passwords match too.
    let key = |origin: &Option<String>, entry: &CredentialEntry| {
        (
            origin.clone().unwrap_or_else(|| entry.label.to_lowercase()),
            entry.username.as_deref().unwrap_or("").to_lowercase(),
            match origin {
                Some(_) => None,
                None => Some(entry.password.clone().unwrap_or_default()),
            },
        )
    };
    let mut seen: HashSet<(String, String, Option<String>)> = HashSet::new();
    for e in existing
        .iter()
        .filter(|e| matches!(e.kind, EntryKind::Login | EntryKind::Sso))
    {
        // The name counts too: a site may have been added after an import.
        let origins = e.approved_origins.iter().cloned().map(Some);
        for origin in origins.chain([None]) {
            seen.insert(key(&origin, e));
        }
    }

    let mut analyzed = Vec::new();
    let (mut skipped_notes, mut skipped_other) = (0, 0);
    let mut unused: Vec<usize> = Vec::new();
    for (i, row) in body.iter().enumerate() {
        let line = i + 2;
        if let Some(kind) = cell(row, columns.kind) {
            match kind.to_lowercase().as_str() {
                "login" | "password" => {}
                "note" => {
                    skipped_notes += 1;
                    continue;
                }
                _ => {
                    skipped_other += 1;
                    continue;
                }
            }
        }
        let note = cell(row, columns.note);
        let mut urls = cell(row, columns.url)
            .map(|c| split_urls(&c))
            .unwrap_or_default();
        // LastPass gives its secure notes this placeholder address.
        if columns.format == "LastPass" && urls == ["http://sn"] {
            skipped_notes += 1;
            continue;
        }
        if let Some(list) = cell(row, columns.more_urls) {
            urls.extend(serde_json::from_str::<Vec<String>>(&list).unwrap_or_default());
        }
        let mut names = columns
            .usernames
            .iter()
            .filter_map(|&at| cell(row, Some(at)).map(|value| (at, value)));
        let username = names.next().map(|(_, value)| value);
        let other_names: Vec<(usize, String)> = names
            .filter(|(_, value)| Some(value) != username.as_ref())
            .collect();
        // Spaces can be part of a password, so only an empty cell is dropped.
        let password = columns
            .password
            .and_then(|i| row.get(i))
            .filter(|v| !v.is_empty())
            .cloned();
        if urls.is_empty() && username.is_none() && password.is_none() {
            skipped_notes += usize::from(note.is_some());
            continue;
        }
        let mut warnings = Vec::new();
        let https: Vec<(String, String)> =
            urls.iter().filter_map(|url| https_address(url)).collect();
        let (login_url, origin) = https.first().cloned().unzip();
        if urls.is_empty() {
            warnings.push("No website address, so it won't autofill.".to_owned());
        } else if https.is_empty() {
            warnings.push("No HTTPS address, so it won't autofill.".to_owned());
        }
        let mut approved_origins: Vec<String> = Vec::new();
        for (_, origin) in https {
            if !approved_origins.contains(&origin) {
                approved_origins.push(origin);
            }
        }
        let extra_fields: Vec<String> = other_names
            .into_iter()
            .map(|(at, value)| format!("{}: {value}", columns.names[at]))
            .chain(cell(row, columns.custom_fields).map(|c| custom_field_lines(&c)))
            .filter(|text| !text.is_empty())
            .collect();
        let secure_note = [note.unwrap_or_default(), extra_fields.join("\n")]
            .into_iter()
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        for at in 0..row.len().min(columns.names.len()) {
            if !unused.contains(&at)
                && !columns.is_mapped(at)
                && !METADATA_COLUMNS.contains(&columns.names[at].as_str())
                && cell(row, Some(at)).is_some()
            {
                unused.push(at);
            }
        }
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
            .or_else(|| urls.iter().find_map(|url| host_label(url)))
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
            approved_origins,
            match_path_prefix: None,
            tenant_hint: None,
            secure_note: Some(secure_note).filter(|text| !text.is_empty()),
            totp,
            secret: None,
            created_at: String::new(),
            updated_at: String::new(),
        };
        let (status, error) = match normalize_entry(&mut entry) {
            Err(e) => (RowStatus::Invalid, Some(e.to_string())),
            Ok(()) if !seen.insert(key(&origin, &entry)) => (RowStatus::Duplicate, None),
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
        skipped_notes,
        skipped_other,
        unused_columns: {
            unused.sort_unstable();
            unused
                .into_iter()
                .map(|at| header[at].trim().to_owned())
                .collect()
        },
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
                    "otherOrigins": r.entry.approved_origins.iter()
                        .filter(|o| Some(*o) != r.origin.as_ref())
                        .collect::<Vec<_>>(),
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
        Ok(json!({
            "format": analysis.format,
            "rows": rows,
            "skippedNotes": analysis.skipped_notes,
            "skippedOther": analysis.skipped_other,
            "unusedColumns": analysis.unused_columns,
        }))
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
        let rows = parse_csv(
            "\u{feff}a,\"b,1\",\"say \"\"hi\"\"\"\r\n\r\nx,\"line1\nline2\",\n",
            ',',
            false,
        )
        .unwrap();
        assert_eq!(
            *rows,
            vec![
                vec!["a".to_string(), "b,1".into(), "say \"hi\"".into()],
                vec!["x".to_string(), "line1\nline2".into(), String::new()],
            ]
        );
        assert!(parse_csv("a,\"open", ',', false).is_err());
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
            (
                "url,username,password,totp,extra,name,grouping,fav",
                "LastPass",
            ),
            (
                "Group,Title,Username,Password,URL,Notes,TOTP,Icon,Last Modified,Created",
                "KeePassXC",
            ),
            ("Account,Login Name,Password,Web Site,Comments", "KeePass"),
            (
                "username,username2,username3,title,password,note,url,category,otpSecret",
                "Dashlane",
            ),
            (
                "type,name,url,autofillUrls,email,username,password,note,totp,createTime,modifyTime,vault",
                "Proton Pass",
            ),
            (
                "name,url,additional_urls,username,password,note,cardholdername,folder,type,custom_fields",
                "NordPass",
            ),
            (
                "Title,URL,Username,Password,Notes,OTPAuth",
                "Apple Passwords",
            ),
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

    fn only_row(analysis: &Analysis) -> &AnalyzedRow {
        let [row] = analysis.rows.as_slice() else {
            panic!("one row expected, got {}", analysis.rows.len());
        };
        row
    }

    #[test]
    fn keeps_every_https_address_and_custom_field() {
        let csv = "folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n\
            Work,1,login,Shop,hello,\"PIN: 1234\nHint: blue\",0,\"androidapp://shop,https://shop.example/a,b,https://pay.example/x,https://shop.example/z\",ada,pw,\n";
        let analysis = analyze(csv, &[]).unwrap();
        let row = only_row(&analysis);
        assert_eq!(
            row.entry.login_url.as_deref(),
            Some("https://shop.example/a,b")
        );
        assert_eq!(
            row.entry.approved_origins,
            ["https://shop.example", "https://pay.example"]
        );
        assert_eq!(
            row.entry.secure_note.as_deref(),
            Some("hello\n\nPIN: 1234\nHint: blue")
        );
        assert!(row.warnings.is_empty(), "{:?}", row.warnings);
        assert_eq!(analysis.unused_columns, ["folder"]);
    }

    #[test]
    fn reads_nordpass_and_proton_lists_and_email_usernames() {
        let nord = r#"name,url,additional_urls,username,password,note,cardholdername,folder,type,custom_fields
Shop,https://shop.example,"[""https://pay.example""]",ada,pw,,,,password,"[{""label"":""PIN"",""type"":""hidden"",""value"":""1234""}]"
Visa,,,,,,Ada,,credit_card,
"#;
        let analysis = analyze(nord, &[]).unwrap();
        let row = only_row(&analysis);
        assert_eq!(
            row.entry.approved_origins,
            ["https://shop.example", "https://pay.example"]
        );
        assert_eq!(row.entry.secure_note.as_deref(), Some("PIN: 1234"));
        assert_eq!((analysis.skipped_notes, analysis.skipped_other), (0, 1));

        let proton = r#"type,name,url,autofillUrls,email,username,password,note,totp,createTime,modifyTime,vault
login,Shop,https://shop.example,,ada@example.com,,pw,,,1,1,Personal
login,Mail,https://mail.example,,ada@example.com,ada,pw,,,1,1,Personal
note,Ideas,,,,,,text,,1,1,Personal
"#;
        let analysis = analyze(proton, &[]).unwrap();
        assert_eq!(analysis.rows.len(), 2);
        assert_eq!(
            analysis.rows[0].entry.username.as_deref(),
            Some("ada@example.com")
        );
        assert_eq!(analysis.rows[0].entry.secure_note, None);
        assert_eq!(analysis.rows[1].entry.username.as_deref(), Some("ada"));
        assert_eq!(
            analysis.rows[1].entry.secure_note.as_deref(),
            Some("email: ada@example.com")
        );
        assert_eq!(analysis.skipped_notes, 1);
        assert_eq!(analysis.unused_columns, ["vault"]);
    }

    #[test]
    fn keeps_keepass_logins_without_a_website() {
        let keepass = r#""Account","Login Name","Password","Web Site","Comments"
"Bank","ada","one","","PIN is in the safe"
"Bank","ada","two","",""
"Bank","ada","two","",""
"Shop","ada","three","shop.example/sign-in",""
"Router","admin","four","192.168.0.1",""
"Server","root","five","ssh://host.example",""
"#;
        let analysis = analyze(keepass, &[]).unwrap();
        assert_eq!(analysis.format, "KeePass");
        let rows: Vec<_> = analysis
            .rows
            .iter()
            .map(|r| (r.entry.label.as_str(), r.status, r.origin.as_deref()))
            .collect();
        assert_eq!(
            rows,
            [
                ("Bank", RowStatus::New, None),
                ("Bank", RowStatus::New, None),
                ("Bank", RowStatus::Duplicate, None),
                ("Shop", RowStatus::New, Some("https://shop.example")),
                ("Router", RowStatus::New, None),
                ("Server", RowStatus::New, None),
            ]
        );
        assert_eq!(
            analysis.rows[0].entry.secure_note.as_deref(),
            Some("PIN is in the safe")
        );

        // Importing again after a site was added finds the same login.
        let mut saved = analysis.rows[0].entry.clone();
        saved.approved_origins = vec!["https://bank.example".into()];
        let again = analyze(keepass, &[saved]).unwrap();
        assert_eq!(again.rows[0].status, RowStatus::Duplicate);
        assert_eq!(again.rows[1].status, RowStatus::New);
    }

    #[test]
    fn counts_notes_and_reads_keepass_escapes_and_other_separators() {
        let lastpass = "url,username,password,totp,extra,name,grouping,fav\n\
            http://sn,,,,secret text,Wifi,,0\n\
            https://a.example,ada,pw,,memo,A,Work,0\n";
        let analysis = analyze(lastpass, &[]).unwrap();
        assert_eq!(
            only_row(&analysis).entry.secure_note.as_deref(),
            Some("memo")
        );
        assert_eq!(analysis.skipped_notes, 1);

        let keepass = r#""Account","Login Name","Password","Web Site","Comments"
"A","ada","p\\w\"1,","https://a.example","two
lines"
"#;
        let analysis = analyze(keepass, &[]).unwrap();
        let row = only_row(&analysis);
        assert_eq!(row.entry.label, "A");
        assert_eq!(row.entry.password.as_deref(), Some(r#"p\w"1,"#));

        for sep in [";", "\t"] {
            let csv =
                "name,url,username,password\nA,https://a.example,ada,p\\w\n".replace(',', sep);
            let analysis = analyze(&csv, &[]).unwrap();
            assert_eq!(only_row(&analysis).entry.password.as_deref(), Some("p\\w"));
        }
    }
}
