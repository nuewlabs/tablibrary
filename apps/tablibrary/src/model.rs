// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::document::{LibraryDocument, NO_GROUP, Page};
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use url::Url;
use uuid::Uuid;

pub const DEFAULT_WORKSPACE_ID: &str = "default";
pub const DEFAULT_WORKSPACE_NAME: &str = "Default";
pub const DEFAULT_CATEGORY: &str = "Needs Review";
/// Where a page added one at a time lands unless a category is given.
pub const INBOX_CATEGORY: &str = "Inbox";
pub const PINNED_CATEGORY: &str = "Pinned";
pub const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_NOTE_BYTES: usize = 256 * 1024;
pub const MAX_SNAPSHOT_LABEL_CHARS: usize = 120;
pub const MAX_TAGS: usize = 64;
pub const MAX_TAG_CHARS: usize = 128;
pub const HISTORY_LIMIT: usize = 100;
pub const MAX_SITE_ICONS_PER_REQUEST: usize = 500;
/// About 16 KB of image bytes once base64-encoded.
pub const MAX_SITE_ICON_CHARS: usize = 22_000;
const MAX_HOST_CHARS: usize = 253;
const SITE_ICON_TYPES: &[&str] = &[
    "png",
    "jpeg",
    "gif",
    "webp",
    "x-icon",
    "vnd.microsoft.icon",
    "svg+xml",
];
const ALLOWED_SCHEMES: &[&str] = &[
    "http",
    "https",
    "chrome",
    "chrome-extension",
    "about",
    "file",
];

/// Categories that hold pages still waiting to be organized.
pub fn is_triage_category(category: &str) -> bool {
    category == DEFAULT_CATEGORY || category == INBOX_CATEGORY
}

/// Accepts the URLs a saved page may have: parseable, bounded, and using a
/// scheme browsers export (web, browser, extension, or file pages).
pub fn validate_page_url(raw_url: &str) -> Result<(), LibraryError> {
    if raw_url.chars().count() > 65536 {
        return Err(LibraryError::Validation(
            "Page URLs must be text of at most 65536 characters.".into(),
        ));
    }
    let parsed = Url::parse(raw_url)
        .map_err(|_| LibraryError::Validation("Every page must have a valid URL.".into()))?;
    if !ALLOWED_SCHEMES.contains(&parsed.scheme()) {
        return Err(LibraryError::Validation(
            "Unsupported page URL scheme.".into(),
        ));
    }
    Ok(())
}

/// Category a page is stored under. A legacy `pinned: true` flag (old
/// libraries, Chrome tab exports) places the page in the Pinned category.
pub fn stored_category(category: &str, legacy_pinned: bool) -> &str {
    if legacy_pinned || category.trim().eq_ignore_ascii_case(PINNED_CATEGORY) {
        PINNED_CATEGORY
    } else {
        category
    }
}

#[derive(Debug)]
pub enum LibraryError {
    Validation(String),
    Conflict(String),
    ArchiveConflict(Value),
    NotFound(String),
    Io(io::Error),
    Sqlite(rusqlite::Error),
    Json(serde_json::Error),
    Other(String),
}

impl fmt::Display for LibraryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            LibraryError::Validation(msg) => write!(f, "{msg}"),
            LibraryError::Conflict(msg) => write!(f, "{msg}"),
            LibraryError::ArchiveConflict(val) => write!(
                f,
                "{}",
                val.get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("Archive conflict.")
            ),
            LibraryError::NotFound(msg) => write!(f, "{msg}"),
            LibraryError::Io(err) => write!(f, "{err}"),
            LibraryError::Sqlite(err) => write!(f, "{err}"),
            LibraryError::Json(err) => write!(f, "{err}"),
            LibraryError::Other(msg) => write!(f, "{msg}"),
        }
    }
}

pub fn is_valid_workspace_handle(handle: &str) -> bool {
    let bytes = handle.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 || handle.eq_ignore_ascii_case("all") {
        return false;
    }
    let is_alnum = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    is_alnum(bytes[0])
        && is_alnum(bytes[bytes.len() - 1])
        && bytes.iter().all(|&b| is_alnum(b) || b == b'-')
}

pub fn slugify_workspace_id(input: &str, existing: &HashSet<String>) -> String {
    let mut slug = String::new();
    let mut prev_dash = true;
    for ch in input.trim().to_lowercase().chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            slug.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            slug.push('-');
            prev_dash = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.len() > 64 {
        slug.truncate(64);
        while slug.ends_with('-') {
            slug.pop();
        }
    }
    if slug.is_empty() || slug == "all" {
        slug = "library".to_string();
    }
    let existing_lower: HashSet<String> = existing.iter().map(|s| s.to_lowercase()).collect();
    if !existing_lower.contains(&slug) {
        return slug;
    }
    let mut n = 2usize;
    loop {
        let suffix = format!("-{n}");
        let max_prefix = 64usize.saturating_sub(suffix.len());
        let mut prefix = slug.clone();
        if prefix.len() > max_prefix {
            prefix.truncate(max_prefix);
            while prefix.ends_with('-') {
                prefix.pop();
            }
            if prefix.is_empty() {
                prefix = "lib".to_string();
            }
        }
        let candidate = format!("{prefix}{suffix}");
        if candidate != "all" && !existing_lower.contains(&candidate) {
            return candidate;
        }
        n += 1;
    }
}

pub fn suggest_restored_name(base_name: &str, existing_lower: &HashSet<String>) -> String {
    let trimmed = base_name.trim();
    let base = if trimmed.is_empty() {
        "Library"
    } else {
        trimmed
    };
    let mut n = 1usize;
    loop {
        let suffix = if n == 1 {
            " (restored)".to_string()
        } else {
            format!(" (restored {n})")
        };
        let suffix_len = suffix.chars().count();
        let prefix: String = base
            .chars()
            .take(80usize.saturating_sub(suffix_len))
            .collect();
        let candidate = format!("{}{suffix}", prefix.trim_end());
        if !existing_lower.contains(&candidate.to_lowercase()) {
            return candidate;
        }
        n += 1;
    }
}

pub fn normalize_snapshot_label(label: Option<&str>) -> Result<Option<String>, LibraryError> {
    let Some(raw) = label else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_SNAPSHOT_LABEL_CHARS {
        return Err(LibraryError::Validation(format!(
            "Snapshot label must be at most {MAX_SNAPSHOT_LABEL_CHARS} characters."
        )));
    }
    Ok(Some(trimmed.to_string()))
}

impl std::error::Error for LibraryError {}

impl From<io::Error> for LibraryError {
    fn from(err: io::Error) -> Self {
        LibraryError::Io(err)
    }
}

impl From<rusqlite::Error> for LibraryError {
    fn from(err: rusqlite::Error) -> Self {
        LibraryError::Sqlite(err)
    }
}

impl From<serde_json::Error> for LibraryError {
    fn from(err: serde_json::Error) -> Self {
        LibraryError::Json(err)
    }
}

pub fn validate_note_markdown(raw: &str) -> Result<Option<String>, LibraryError> {
    if raw.len() > MAX_NOTE_BYTES {
        return Err(LibraryError::Validation(format!(
            "Page note exceeds the {} KiB limit.",
            MAX_NOTE_BYTES / 1024
        )));
    }
    if raw.trim().is_empty() {
        return Ok(None);
    }
    Ok(Some(raw.to_string()))
}

pub fn clean_tag(raw: &str) -> Result<String, LibraryError> {
    let cleaned = raw.trim().trim_start_matches('#').trim();
    if cleaned.is_empty() || cleaned.chars().count() > MAX_TAG_CHARS {
        return Err(LibraryError::Validation(format!(
            "Tags must be nonempty strings of at most {MAX_TAG_CHARS} characters."
        )));
    }
    Ok(cleaned.to_string())
}

pub fn normalize_tags_array(arr: &[Value]) -> Result<Vec<String>, LibraryError> {
    let raw = arr
        .iter()
        .map(|item| {
            item.as_str()
                .ok_or_else(|| LibraryError::Validation("Tags must be a list of strings.".into()))
        })
        .collect::<Result<Vec<_>, _>>()?;
    normalize_tags(raw)
}

/// Cleans tags, drops case-insensitive repeats, and enforces the tag limit.
pub fn normalize_tags<'a>(
    raw: impl IntoIterator<Item = &'a str>,
) -> Result<Vec<String>, LibraryError> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for tag in raw {
        let cleaned = clean_tag(tag)?;
        if seen.insert(cleaned.to_lowercase()) {
            out.push(cleaned);
        }
    }
    if out.len() > MAX_TAGS {
        return Err(LibraryError::Validation(format!(
            "A page can have at most {MAX_TAGS} tags."
        )));
    }
    Ok(out)
}

pub fn new_page_record(
    ws_id: &str,
    index: usize,
    url: &str,
    title: &str,
    category: &str,
    tags: Vec<String>,
    saved_at: &str,
) -> Page {
    let extra = Map::from_iter([
        ("id".to_string(), Value::Null),
        ("windowId".to_string(), Value::Null),
        ("index".to_string(), json!(index)),
        ("incognito".to_string(), Value::Bool(false)),
        ("savedAt".to_string(), json!(saved_at)),
    ]);
    Page {
        library_id: Uuid::new_v4().to_string(),
        workspace_id: ws_id.to_string(),
        group_id: NO_GROUP,
        category: category.to_string(),
        title: Some(title.to_string()),
        url: Some(url.to_string()),
        tags,
        notes_markdown: None,
        note_updated_at: None,
        extra,
    }
}

fn is_valid_icon_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= MAX_HOST_CHARS
        && host
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-')
}

fn is_valid_icon_data(data: &str) -> bool {
    if data.len() > MAX_SITE_ICON_CHARS {
        return false;
    }
    let Some(rest) = data.strip_prefix("data:image/") else {
        return false;
    };
    let Some((mime, payload)) = rest.split_once(";base64,") else {
        return false;
    };
    SITE_ICON_TYPES.contains(&mime)
        && !payload.is_empty()
        && payload
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=')
}

/// Validates a `{ host: dataUri }` map of site icons sent by the dashboard.
pub fn validate_site_icons(value: &Value) -> Result<Vec<(String, String)>, LibraryError> {
    let icons = value
        .as_object()
        .ok_or_else(|| LibraryError::Validation("icons must be an object.".into()))?;
    if icons.len() > MAX_SITE_ICONS_PER_REQUEST {
        return Err(LibraryError::Validation(format!(
            "At most {MAX_SITE_ICONS_PER_REQUEST} icons can be saved at once."
        )));
    }
    icons
        .iter()
        .map(|(host, data)| {
            if !is_valid_icon_host(host) {
                return Err(LibraryError::Validation(format!(
                    "Icon host '{host}' must be a lowercase hostname."
                )));
            }
            match data.as_str() {
                Some(text) if is_valid_icon_data(text) => Ok((host.clone(), text.to_string())),
                _ => Err(LibraryError::Validation(format!(
                    "Icon for '{host}' must be a base64 image data URI of at most {MAX_SITE_ICON_CHARS} characters."
                ))),
            }
        })
        .collect()
}

/// Reads an imported or older library: fills in a default workspace, groups,
/// page IDs, and missing workspace or category assignments, then parses it.
pub fn normalize_library(
    mut data: Value,
    default_category: Option<&str>,
) -> Result<LibraryDocument, LibraryError> {
    let root = data
        .as_object_mut()
        .ok_or_else(|| LibraryError::Validation("Expected a tab export object.".into()))?;
    if !root.get("tabs").is_some_and(Value::is_array) {
        return Err(LibraryError::Validation(
            "Expected a tab export object.".into(),
        ));
    }

    if !root.contains_key("groups") || root["groups"].is_null() {
        root.insert("groups".into(), Value::Array(Vec::new()));
    }

    let needs_default_ws = match root.get("workspaces") {
        None | Some(Value::Null) => true,
        Some(Value::Array(arr)) => arr.is_empty(),
        Some(_) => false,
    };
    if needs_default_ws {
        root.insert(
            "workspaces".into(),
            json!([{
                "id": DEFAULT_WORKSPACE_ID,
                "name": DEFAULT_WORKSPACE_NAME,
                "archived": false
            }]),
        );
    } else if let Some(Value::Array(workspaces)) = root.get_mut("workspaces") {
        for ws in workspaces.iter_mut() {
            if let Some(ws_obj) = ws.as_object_mut() {
                let archived = ws_obj
                    .get("archived")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if !ws_obj.contains_key("archived") || ws_obj["archived"].is_null() {
                    ws_obj.insert("archived".into(), Value::Bool(archived));
                }
            }
        }
    }

    let fallback_ws_id = root
        .get("workspaces")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find(|ws| {
                    ws.as_object().is_some_and(|o| {
                        !o.get("archived").and_then(Value::as_bool).unwrap_or(false)
                    })
                })
                .or_else(|| arr.first())
                .and_then(|ws| ws.get("id"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| DEFAULT_WORKSPACE_ID.to_string());

    if let Some(Value::Array(tabs)) = root.get_mut("tabs") {
        for tab in tabs.iter_mut() {
            let tab_obj = tab
                .as_object_mut()
                .ok_or_else(|| LibraryError::Validation("Every page must be an object.".into()))?;
            if !tab_obj.contains_key("libraryId") {
                tab_obj.insert(
                    "libraryId".into(),
                    Value::String(Uuid::new_v4().to_string()),
                );
            }
            let ws_missing = tab_obj
                .get("workspaceId")
                .and_then(Value::as_str)
                .is_none_or(|s| s.trim().is_empty());
            if ws_missing {
                tab_obj.insert("workspaceId".into(), Value::String(fallback_ws_id.clone()));
            }
            if let Some(cat) = default_category {
                let cat_missing = tab_obj
                    .get("category")
                    .and_then(Value::as_str)
                    .is_none_or(|s| s.trim().is_empty());
                if cat_missing {
                    tab_obj.insert("category".into(), Value::String(cat.to_string()));
                }
            }
        }
    }

    LibraryDocument::parse(data)
}

pub fn read_json_library(
    path: &Path,
    default_category: Option<&str>,
) -> Result<LibraryDocument, LibraryError> {
    let raw = fs::read_to_string(path)?;
    let parsed: Value = serde_json::from_str(&raw)?;
    normalize_library(parsed, default_category)
}

pub fn load_seed_library(
    candidates: &[PathBuf],
    default_category: &str,
) -> Result<Option<(PathBuf, LibraryDocument)>, LibraryError> {
    for path in candidates {
        match read_json_library(path, Some(default_category)) {
            Ok(data) => return Ok(Some((path.clone(), data))),
            Err(LibraryError::Io(err)) if err.kind() == io::ErrorKind::NotFound => continue,
            Err(err) => return Err(err),
        }
    }
    Ok(None)
}
