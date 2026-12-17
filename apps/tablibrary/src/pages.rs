// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Page use cases shared by the HTTP API and the MCP server, so adding and
//! searching pages follows one set of rules whichever transport is used.

use crate::document::{LibraryDocument, Page};
use crate::model::{
    INBOX_CATEGORY, LibraryError, PINNED_CATEGORY, new_page_record, normalize_tags,
    validate_note_markdown, validate_page_url,
};
use crate::query::{IsFlag, ParsedQuery, build_url_counts, parse_query, score_tab_with_workspaces};
use crate::storage::{Library, now_iso_utc};
use serde_json::{Map, Value};
use std::collections::HashMap;

/// A page to add, as requested; [`add_page`] applies the defaults.
#[derive(Debug, Clone, Default)]
pub struct NewPage {
    pub url: String,
    /// Falls back to the URL when missing or blank.
    pub title: Option<String>,
    /// Falls back to Pinned when `pinned`, otherwise Inbox.
    pub category: Option<String>,
    pub tags: Vec<String>,
    /// Legacy flag: places the page in Pinned when no category is given.
    pub pinned: bool,
    pub notes_markdown: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AddedPage {
    pub library_id: String,
    pub page: Page,
    pub version: String,
    pub snapshot_id: Option<i64>,
}

impl NewPage {
    /// Reads an add-page request (`url`, `title`, `category`, `tags`,
    /// `pinned`, `notesMarkdown`), checking field types only; [`add_page`]
    /// validates the values.
    pub fn from_json(obj: &Map<String, Value>) -> Result<Self, LibraryError> {
        let tags = match obj.get("tags") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(items)) => items
                .iter()
                .map(|tag| tag.as_str().map(str::to_string))
                .collect::<Option<_>>()
                .ok_or_else(|| {
                    LibraryError::Validation("tags must be an array of strings.".into())
                })?,
            Some(_) => {
                return Err(LibraryError::Validation(
                    "tags must be an array of strings.".into(),
                ));
            }
        };
        let pinned = match obj.get("pinned") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(pinned)) => *pinned,
            Some(_) => {
                return Err(LibraryError::Validation("pinned must be a boolean.".into()));
            }
        };
        Ok(Self {
            url: text_field(obj, "url")?.unwrap_or_default(),
            title: text_field(obj, "title")?,
            category: text_field(obj, "category")?,
            tags,
            pinned,
            notes_markdown: text_field(obj, "notesMarkdown")?,
        })
    }
}

fn text_field(obj: &Map<String, Value>, key: &str) -> Result<Option<String>, LibraryError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(LibraryError::Validation(format!("{key} must be text."))),
    }
}

/// Adds one page to a workspace and records a labeled snapshot first.
///
/// `expected_versions` are library versions the caller last saw; any mismatch
/// is a conflict so a stale client never overwrites newer changes.
pub fn add_page(
    library: &mut Library,
    workspace: &str,
    request: &NewPage,
    expected_versions: &[&str],
    snapshot_label: &str,
) -> Result<AddedPage, LibraryError> {
    let url = request.url.trim();
    if url.is_empty() {
        return Err(LibraryError::Validation("url is required.".into()));
    }
    validate_page_url(url)?;
    let title = request
        .title
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or(url);
    let category = added_page_category(request.category.as_deref(), request.pinned);
    let tags = normalize_tags(request.tags.iter().map(String::as_str))?;
    let note = match request.notes_markdown.as_deref() {
        Some(raw) => validate_note_markdown(raw)?,
        None => None,
    };

    let state = library.read()?;
    check_expected_versions(&state.version, expected_versions)?;
    let ws_id = state.data.workspace(workspace)?.id.clone();
    let mut next_doc = state.data;
    let now = now_iso_utc();
    let mut page = new_page_record(
        &ws_id,
        next_doc.tabs.len(),
        url,
        title,
        category,
        tags,
        &now,
    );
    if let Some(note) = note {
        page.notes_markdown = Some(note);
        page.note_updated_at = Some(now);
    }
    next_doc.tabs.push(page.clone());

    let saved = library.save_with_label(&next_doc, &state.version, Some(snapshot_label))?;
    Ok(AddedPage {
        library_id: page.library_id.clone(),
        page,
        version: saved.version,
        snapshot_id: saved.snapshot_id,
    })
}
fn added_page_category(category: Option<&str>, pinned: bool) -> &str {
    match category.map(str::trim).filter(|c| !c.is_empty()) {
        Some(c) if c.eq_ignore_ascii_case(PINNED_CATEGORY) => PINNED_CATEGORY,
        Some(c) => c,
        None if pinned => PINNED_CATEGORY,
        None => INBOX_CATEGORY,
    }
}

/// Rejects a write when the caller last saw a different library version.
pub fn check_expected_versions(current: &str, expected: &[&str]) -> Result<(), LibraryError> {
    if expected.iter().any(|version| *version != current) {
        return Err(LibraryError::Conflict(
            "Changes from another window or process arrived first. Reload and retry.".into(),
        ));
    }
    Ok(())
}

/// Filters for [`search_pages`]; every set filter must match.
#[derive(Debug, Clone, Default)]
pub struct PageSearch<'a> {
    /// Search box text, including operators such as `tag:` and `site:`.
    pub query: &'a str,
    /// Workspace ID to search; all workspaces when unset.
    pub workspace_id: Option<&'a str>,
    /// Exact tag, case-insensitive, with or without a leading `#`.
    pub tag: Option<&'a str>,
    /// Exact category name.
    pub category: Option<&'a str>,
    pub pinned: Option<bool>,
    /// When false, note text is neither searched nor usable as a filter.
    pub include_notes: bool,
}

/// Pages matching `search`, best match first when the query has words and in
/// library order otherwise.
pub fn search_pages<'d>(data: &'d LibraryDocument, search: &PageSearch) -> Vec<&'d Page> {
    let mut parsed = parse_query(search.query.trim());
    if !search.include_notes {
        exclude_note_filters(&mut parsed);
    }
    if let Some(tag) = search
        .tag
        .map(|t| t.trim().trim_start_matches('#').to_lowercase())
        .filter(|t| !t.is_empty())
    {
        parsed.tags.push(vec![tag]);
        parsed.has_structured = true;
    }

    let scoped: Vec<&Page> = data
        .tabs
        .iter()
        .filter(|page| search.workspace_id.is_none_or(|ws| page.workspace_id == ws))
        .collect();
    let dupes = build_url_counts(scoped.iter().copied());
    let names = workspace_names(data);

    let mut hits: Vec<(i64, usize, &Page)> = scoped
        .into_iter()
        .enumerate()
        .filter(|(_, page)| {
            search.category.is_none_or(|cat| page.category == cat)
                && search
                    .pinned
                    .is_none_or(|pinned| page.is_pinned() == pinned)
        })
        .filter_map(|(idx, page)| {
            let score = score_tab_with_workspaces(page, &parsed, &dupes, Some(&names));
            (score > 0).then_some((score, idx, page))
        })
        .collect();
    if !parsed.words.is_empty() {
        hits.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    }
    hits.into_iter().map(|(_, _, page)| page).collect()
}
fn exclude_note_filters(parsed: &mut ParsedQuery) {
    parsed.notes.clear();
    parsed.neg_notes.clear();
    for groups in [&mut parsed.states, &mut parsed.neg_states] {
        for group in groups.iter_mut() {
            group.retain(|&flag| flag != IsFlag::Note);
        }
        groups.retain(|group| !group.is_empty());
    }
}

/// Workspace display names keyed by workspace ID.
pub fn workspace_names(data: &LibraryDocument) -> HashMap<String, String> {
    data.workspaces
        .iter()
        .map(|ws| (ws.id.clone(), ws.name.clone()))
        .collect()
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::normalize_library;
    use serde_json::json;
    use tempfile::TempDir;

    fn library_with_one_page(dir: &TempDir) -> Library {
        let seed = normalize_library(
            json!({
                "schemaVersion": 1,
                "groups": [],
                "tabs": [{
                    "title": "Runbook", "url": "https://ops.example/runbook",
                    "category": "Ops", "groupId": -1, "tags": ["oncall"],
                    "notesMarkdown": "rotate the pager secret"
                }]
            }),
            None,
        )
        .unwrap();
        Library::open(&dir.path().join("lib.db"), Some(seed), None).unwrap()
    }

    fn added_category(library: &mut Library, request: NewPage) -> String {
        add_page(library, "default", &request, &[], "test")
            .unwrap()
            .page
            .category
    }

    #[test]
    fn added_pages_default_to_inbox_and_respect_pinned_and_explicit_categories() {
        let dir = TempDir::new().unwrap();
        let mut library = library_with_one_page(&dir);
        let page = |category: Option<&str>, pinned: bool| NewPage {
            url: "https://example.test/a".into(),
            category: category.map(str::to_string),
            pinned,
            ..NewPage::default()
        };

        assert_eq!(added_category(&mut library, page(None, false)), "Inbox");
        assert_eq!(
            added_category(&mut library, page(Some("  "), true)),
            "Pinned"
        );
        assert_eq!(
            added_category(&mut library, page(Some("pinned"), false)),
            "Pinned"
        );
        assert_eq!(
            added_category(&mut library, page(Some(" Research "), true)),
            "Research"
        );
    }

    #[test]
    fn a_missing_title_falls_back_to_the_url_and_tags_are_cleaned() {
        let dir = TempDir::new().unwrap();
        let mut library = library_with_one_page(&dir);
        let request = NewPage {
            url: "  https://example.test/b  ".into(),
            title: Some("   ".into()),
            tags: vec!["#Docs".into(), "docs".into(), "api".into()],
            ..NewPage::default()
        };

        let added = add_page(&mut library, "DEFAULT", &request, &[], "test").unwrap();

        assert_eq!(added.page.url(), "https://example.test/b");
        assert_eq!(added.page.title(), "https://example.test/b");
        assert_eq!(added.page.workspace_id, "default");
        assert_eq!(added.page.tags, ["Docs", "api"]);
        assert!(added.snapshot_id.is_some());
    }

    #[test]
    fn stale_versions_and_unsafe_urls_are_rejected_without_writing() {
        let dir = TempDir::new().unwrap();
        let mut library = library_with_one_page(&dir);
        let before = library.read().unwrap();
        let valid = NewPage {
            url: "https://example.test/c".into(),
            ..NewPage::default()
        };
        let unsafe_url = NewPage {
            url: "javascript:alert(1)".into(),
            ..NewPage::default()
        };

        let stale = add_page(&mut library, "default", &valid, &["stale"], "test");
        let rejected = add_page(&mut library, "default", &unsafe_url, &[], "test");
        let missing = add_page(&mut library, "nope", &valid, &[], "test");

        assert!(matches!(stale, Err(LibraryError::Conflict(_))));
        assert!(matches!(rejected, Err(LibraryError::Validation(_))));
        assert!(matches!(missing, Err(LibraryError::NotFound(_))));
        let after = library.read().unwrap();
        assert_eq!(after.version, before.version);
        assert_eq!(after.data, before.data);
    }

    #[test]
    fn from_json_rejects_wrong_field_types() {
        for (body, message) in [
            (json!({ "url": 7 }), "url must be text."),
            (
                json!({ "url": "https://x.test", "tags": "a" }),
                "tags must be an array of strings.",
            ),
            (
                json!({ "url": "https://x.test", "tags": [1] }),
                "tags must be an array of strings.",
            ),
            (
                json!({ "url": "https://x.test", "pinned": "yes" }),
                "pinned must be a boolean.",
            ),
        ] {
            let err = NewPage::from_json(body.as_object().unwrap()).unwrap_err();
            assert_eq!(err.to_string(), message);
        }
    }

    #[test]
    fn search_keeps_notes_private_unless_included() {
        let dir = TempDir::new().unwrap();
        let mut library = library_with_one_page(&dir);
        let without_note = NewPage {
            url: "https://example.test/plain".into(),
            ..NewPage::default()
        };
        add_page(&mut library, "default", &without_note, &[], "test").unwrap();
        let data = library.read().unwrap().data;
        let count = |search: &PageSearch| -> usize { search_pages(&data, search).len() };
        let by_note = |query, include_notes| PageSearch {
            query,
            include_notes,
            ..PageSearch::default()
        };

        assert_eq!(count(&by_note("note:pager", true)), 1);
        assert_eq!(count(&by_note("-note:pager", true)), 1);
        assert_eq!(count(&by_note("is:note", true)), 1);
        // Without notes, note clauses are ignored so they cannot probe note text.
        assert_eq!(count(&by_note("note:pager", false)), 2);
        assert_eq!(count(&by_note("-note:pager", false)), 2);
        assert_eq!(count(&by_note("is:note", false)), 2);
    }

    #[test]
    fn search_applies_tag_category_pinned_and_workspace_filters() {
        let dir = TempDir::new().unwrap();
        let mut library = library_with_one_page(&dir);
        let data = library.read().unwrap().data;
        let count = |search: &PageSearch| -> usize { search_pages(&data, search).len() };

        let matching = PageSearch {
            tag: Some("#OnCall"),
            category: Some("Ops"),
            pinned: Some(false),
            workspace_id: Some("default"),
            ..PageSearch::default()
        };
        assert_eq!(count(&matching), 1);
        for search in [
            PageSearch {
                category: Some("ops"),
                ..matching.clone()
            },
            PageSearch {
                tag: Some("on"),
                ..matching.clone()
            },
            PageSearch {
                pinned: Some(true),
                ..matching.clone()
            },
            PageSearch {
                workspace_id: Some("other"),
                ..matching.clone()
            },
        ] {
            assert_eq!(count(&search), 0, "{search:?}");
        }
    }
}
