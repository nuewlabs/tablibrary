// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! The library document: workspaces, Chrome tab groups, and saved pages.
//!
//! [`LibraryDocument::parse`] is the only way untrusted JSON becomes a
//! document, and [`LibraryDocument::validate`] checks the invariants every
//! write must keep. Fields this version does not model are carried in each
//! type's `extra` map, so documents round-trip without losing data.

use crate::model::{
    DEFAULT_CATEGORY, DEFAULT_WORKSPACE_ID, DEFAULT_WORKSPACE_NAME, INBOX_CATEGORY, LibraryError,
    MAX_TAG_CHARS, MAX_TAGS, PINNED_CATEGORY, validate_note_markdown, validate_page_url,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;

pub const SCHEMA_VERSION: i64 = 1;
pub const MAX_WORKSPACES: usize = 100;
pub const MAX_SHARED_CATEGORIES: usize = 40;
pub const MAX_OTHER_NAMES: usize = 10;
pub const MAX_DECLINED_MERGES: usize = 500;
const MAX_CATEGORY_CHARS: usize = 160;
/// Group ID of a page that is in no Chrome tab group.
pub const NO_GROUP: i64 = -1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryDocument {
    pub schema_version: i64,
    pub workspaces: Vec<Workspace>,
    pub groups: Vec<TabGroup>,
    pub tabs: Vec<Page>,
    /// Category names every workspace uses the same way. Any other category
    /// is local to its workspace.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shared_categories: Vec<SharedCategory>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: String,
    pub name: String,
    /// Hue from 0 to 359.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<i64>,
    #[serde(default)]
    pub archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_categories: Option<Vec<String>>,
    /// Connected AI apps never see or change this workspace.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub keep_out_of_ai: bool,
    /// Similar names the person chose to keep apart in this workspace.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub declined_merges: Vec<DeclinedMerge>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// A merge of category `name` into `into` that is not suggested again.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DeclinedMerge {
    pub name: String,
    pub into: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedCategory {
    pub name: String,
    /// What belongs here, in one line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Names that mean the same category, such as "Docs" for "Documentation".
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub other_names: Vec<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// A Chrome tab group a page was saved from. Its title and color are kept as
/// the browser exported them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabGroup {
    pub id: i64,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub library_id: String,
    pub workspace_id: String,
    /// A [`TabGroup`] ID, or [`NO_GROUP`].
    pub group_id: i64,
    pub category: String,
    pub title: Option<String>,
    pub url: Option<String>,
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes_markdown: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note_updated_at: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Page {
    pub fn title(&self) -> &str {
        self.title.as_deref().unwrap_or("")
    }

    pub fn url(&self) -> &str {
        self.url.as_deref().unwrap_or("")
    }

    pub fn is_pinned(&self) -> bool {
        self.category.trim() == PINNED_CATEGORY
    }

    pub fn has_notes(&self) -> bool {
        self.notes_markdown
            .as_deref()
            .is_some_and(|notes| !notes.trim().is_empty())
    }

    /// A field this version does not model, such as `savedAt` or `favIconUrl`.
    pub fn extra_str(&self, key: &str) -> Option<&str> {
        self.extra.get(key).and_then(Value::as_str)
    }
}

impl TabGroup {
    pub fn title(&self) -> Option<&str> {
        self.extra.get("title").and_then(Value::as_str)
    }

    pub fn color(&self) -> Option<&str> {
        self.extra.get("color").and_then(Value::as_str)
    }
}

impl Default for LibraryDocument {
    /// A library with one empty default workspace.
    fn default() -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            workspaces: vec![Workspace {
                id: DEFAULT_WORKSPACE_ID.into(),
                name: DEFAULT_WORKSPACE_NAME.into(),
                color: None,
                archived: false,
                pinned_categories: None,
                keep_out_of_ai: false,
                declined_merges: Vec::new(),
                extra: Map::new(),
            }],
            groups: Vec::new(),
            tabs: Vec::new(),
            shared_categories: Vec::new(),
            extra: Map::new(),
        }
    }
}

fn invalid(message: &str) -> LibraryError {
    LibraryError::Validation(message.into())
}

impl LibraryDocument {
    /// Reads a document from untrusted JSON, reporting the first field with
    /// the wrong type or a broken invariant.
    pub fn parse(value: Value) -> Result<Self, LibraryError> {
        check_types(&value)?;
        let document: Self = serde_json::from_value(value).map_err(|err| {
            LibraryError::Validation(format!("The library document is invalid: {err}"))
        })?;
        document.validate()?;
        Ok(document)
    }

    pub fn to_value(&self) -> Result<Value, LibraryError> {
        Ok(serde_json::to_value(self)?)
    }

    /// The workspace whose ID matches `handle`, ignoring ASCII case.
    pub fn workspace(&self, handle: &str) -> Result<&Workspace, LibraryError> {
        self.workspaces
            .iter()
            .find(|ws| ws.id.eq_ignore_ascii_case(handle))
            .ok_or_else(|| LibraryError::NotFound(format!("Workspace '{handle}' not found.")))
    }

    pub fn workspace_pages<'a>(&'a self, workspace_id: &'a str) -> impl Iterator<Item = &'a Page> {
        self.tabs
            .iter()
            .filter(move |page| page.workspace_id == workspace_id)
    }

    /// The part of the library AI may see: workspaces kept out of AI are gone,
    /// with their pages and the tab groups only they use.
    pub fn visible_to_ai(&self) -> LibraryDocument {
        let hidden: HashSet<&str> = self
            .workspaces
            .iter()
            .filter(|ws| ws.keep_out_of_ai)
            .map(|ws| ws.id.as_str())
            .collect();
        if hidden.is_empty() {
            return self.clone();
        }
        let tabs: Vec<&Page> = self
            .tabs
            .iter()
            .filter(|page| !hidden.contains(page.workspace_id.as_str()))
            .collect();
        LibraryDocument {
            schema_version: self.schema_version,
            workspaces: self
                .workspaces
                .iter()
                .filter(|ws| !ws.keep_out_of_ai)
                .cloned()
                .collect(),
            groups: self.groups_of(&tabs).into_iter().cloned().collect(),
            tabs: tabs.into_iter().cloned().collect(),
            shared_categories: self.shared_categories.clone(),
            extra: self.extra.clone(),
        }
    }

    /// The tab groups that `pages` belong to, in document order.
    pub fn groups_of<'a>(&'a self, pages: &[&Page]) -> Vec<&'a TabGroup> {
        let ids: HashSet<i64> = pages
            .iter()
            .map(|page| page.group_id)
            .filter(|&id| id != NO_GROUP)
            .collect();
        self.groups
            .iter()
            .filter(|group| ids.contains(&group.id))
            .collect()
    }

    pub fn page(&self, library_id: &str) -> Option<&Page> {
        self.tabs.iter().find(|page| page.library_id == library_id)
    }

    pub fn page_mut(&mut self, library_id: &str) -> Option<&mut Page> {
        self.tabs
            .iter_mut()
            .find(|page| page.library_id == library_id)
    }

    /// Checks the invariants every saved document keeps: bounded, unique
    /// workspaces with at least one active, unique group IDs, and pages that
    /// reference existing workspaces and groups with valid fields.
    pub fn validate(&self) -> Result<(), LibraryError> {
        if self.schema_version != SCHEMA_VERSION {
            return Err(invalid("Expected a schemaVersion 1 tab export."));
        }
        if self.workspaces.is_empty() || self.workspaces.len() > MAX_WORKSPACES {
            return Err(invalid("The library must contain 1 to 100 workspaces."));
        }
        let mut workspace_ids = HashSet::new();
        let mut workspace_names = HashSet::new();
        for ws in &self.workspaces {
            ws.validate()?;
            if !workspace_ids.insert(ws.id.as_str()) {
                return Err(invalid("Every workspace must have a unique ID."));
            }
            if !workspace_names.insert(ws.name.trim().to_lowercase()) {
                return Err(invalid("Workspace names must be unique."));
            }
        }
        if self.workspaces.iter().all(|ws| ws.archived) {
            return Err(invalid("At least one active workspace is required."));
        }
        validate_shared_categories(&self.shared_categories)?;

        let mut group_ids = HashSet::new();
        for group in &self.groups {
            if !group_ids.insert(group.id) {
                return Err(invalid("Every group must have a unique integer ID."));
            }
        }

        let mut page_ids = HashSet::new();
        for page in &self.tabs {
            page.validate()?;
            if !page_ids.insert(page.library_id.as_str()) {
                return Err(invalid("Every page must have a unique libraryId."));
            }
            if !workspace_ids.contains(page.workspace_id.as_str()) {
                return Err(invalid("Every page must belong to an existing workspace."));
            }
            if page.group_id != NO_GROUP && !group_ids.contains(&page.group_id) {
                return Err(invalid(
                    "Page group IDs must refer to an existing group or be -1.",
                ));
            }
        }
        Ok(())
    }
}

impl Workspace {
    fn validate(&self) -> Result<(), LibraryError> {
        let id = &self.id;
        if id.trim().is_empty() || id.chars().count() > 64 {
            return Err(invalid("Every workspace must have a unique ID."));
        }
        if id.eq_ignore_ascii_case("all") || id.contains('/') {
            return Err(invalid("Workspace handle cannot be 'all' or contain '/'."));
        }
        if self.name.trim().is_empty() || self.name.chars().count() > 80 {
            return Err(invalid(
                "Every workspace needs a name of at most 80 characters.",
            ));
        }
        if self.color.is_some_and(|hue| !(0..=359).contains(&hue)) {
            return Err(invalid(
                "Workspace color must be an integer between 0 and 359.",
            ));
        }
        for name in self.pinned_categories.iter().flatten() {
            if name.trim().is_empty() || name.chars().count() > 160 {
                return Err(invalid(
                    "Pinned category names must be 1 to 160 characters.",
                ));
            }
        }
        if self.declined_merges.len() > MAX_DECLINED_MERGES
            || self.declined_merges.iter().any(|item| {
                item.name.chars().count() > MAX_CATEGORY_CHARS
                    || item.into.chars().count() > MAX_CATEGORY_CHARS
            })
        {
            return Err(invalid(
                "A workspace has too many or too long declined merges.",
            ));
        }
        Ok(())
    }
}

impl Page {
    fn validate(&self) -> Result<(), LibraryError> {
        if self.library_id.is_empty() || self.library_id.chars().count() > 128 {
            return Err(invalid("Every page must have a unique libraryId."));
        }
        if self.category.trim().is_empty() || self.category.chars().count() > 160 {
            return Err(invalid(
                "Every page needs a category of at most 160 characters.",
            ));
        }
        if self
            .title
            .as_ref()
            .is_some_and(|t| t.chars().count() > 4096)
        {
            return Err(invalid(
                "Page titles must be text of at most 4096 characters.",
            ));
        }
        if let Some(url) = &self.url {
            validate_page_url(url)?;
        }
        if self.tags.len() > MAX_TAGS
            || self
                .tags
                .iter()
                .any(|tag| tag.trim().is_empty() || tag.chars().count() > MAX_TAG_CHARS)
        {
            return Err(invalid("Tags must be a list of up to 64 nonempty labels."));
        }
        if let Some(notes) = &self.notes_markdown {
            validate_note_markdown(notes)?;
        }
        if self
            .note_updated_at
            .as_ref()
            .is_some_and(|at| at.chars().count() > 64)
        {
            return Err(invalid("noteUpdatedAt must be at most 64 characters."));
        }
        Ok(())
    }
}

/// Checks that shared category names and other names are bounded, and that no
/// name could mean two shared categories.
fn validate_shared_categories(shared: &[SharedCategory]) -> Result<(), LibraryError> {
    if shared.len() > MAX_SHARED_CATEGORIES {
        return Err(invalid(
            "The library can have at most 40 shared categories.",
        ));
    }
    let mut names = HashSet::new();
    for category in shared {
        if category.other_names.len() > MAX_OTHER_NAMES {
            return Err(invalid(
                "A shared category can have at most 10 other names.",
            ));
        }
        if category
            .description
            .as_ref()
            .is_some_and(|text| text.chars().count() > MAX_CATEGORY_CHARS)
        {
            return Err(invalid(
                "A shared category description can be at most 160 characters.",
            ));
        }
        for name in std::iter::once(&category.name).chain(&category.other_names) {
            let key = name.trim().to_lowercase();
            if key.is_empty() || name.chars().count() > MAX_CATEGORY_CHARS {
                return Err(invalid(
                    "Shared category names must be 1 to 160 characters.",
                ));
            }
            if [INBOX_CATEGORY, DEFAULT_CATEGORY, PINNED_CATEGORY]
                .iter()
                .any(|reserved| reserved.to_lowercase() == key)
            {
                return Err(invalid(
                    "Inbox, Needs Review, and Pinned cannot be shared categories.",
                ));
            }
            if !names.insert(key) {
                return Err(invalid(
                    "Each shared category name and other name must be unique.",
                ));
            }
        }
    }
    Ok(())
}

/// Checks that each field the document models has the JSON type it needs,
/// naming the field in the error rather than reporting a decoder message.
fn check_types(value: &Value) -> Result<(), LibraryError> {
    let schema_error = || invalid("Expected a schemaVersion 1 tab export.");
    let root = value.as_object().ok_or_else(schema_error)?;
    if root.get("schemaVersion").and_then(Value::as_i64) != Some(SCHEMA_VERSION) {
        return Err(schema_error());
    }

    let workspaces = root
        .get("workspaces")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("The library must contain 1 to 100 workspaces."))?;
    for ws in workspaces {
        let ws = ws
            .as_object()
            .ok_or_else(|| invalid("Every workspace must be an object."))?;
        expect(
            ws,
            "id",
            Value::is_string,
            "Every workspace must have a unique ID.",
        )?;
        expect(
            ws,
            "name",
            Value::is_string,
            "Every workspace needs a name of at most 80 characters.",
        )?;
        allow_null(
            ws,
            "color",
            |v| v.is_i64(),
            "Workspace color must be an integer between 0 and 359.",
        )?;
        allow_null(
            ws,
            "pinnedCategories",
            Value::is_array,
            "Workspace pinnedCategories must be an array.",
        )?;
        if let Some(Value::Array(names)) = ws.get("pinnedCategories")
            && !names.iter().all(Value::is_string)
        {
            return Err(invalid("Every pinned category must be a non-empty string."));
        }
        let declined_ok = ws.get("declinedMerges").is_none_or(|v| {
            v.as_array().is_some_and(|items| {
                items.iter().all(|item| {
                    ["name", "into"]
                        .iter()
                        .all(|key| item.get(key).is_some_and(Value::is_string))
                })
            })
        });
        if !declined_ok {
            return Err(invalid(
                "Workspace declinedMerges must be a list of name pairs.",
            ));
        }
        if ws.get("archived").is_some_and(|v| !v.is_boolean()) {
            return Err(invalid("Workspace archived flag must be a boolean."));
        }
        if ws.get("keepOutOfAi").is_some_and(|v| !v.is_boolean()) {
            return Err(invalid("Workspace keepOutOfAi flag must be a boolean."));
        }
    }

    if let Some(shared) = root.get("sharedCategories") {
        let shared_error =
            || invalid("Shared categories must be a list of names, descriptions, and other names.");
        for category in shared.as_array().ok_or_else(shared_error)? {
            let text_or_null = |key: &str| {
                category
                    .get(key)
                    .is_none_or(|v| v.is_null() || v.is_string())
            };
            let names_ok = category.get("otherNames").is_none_or(|v| {
                v.as_array()
                    .is_some_and(|names| names.iter().all(Value::is_string))
            });
            if !category.get("name").is_some_and(Value::is_string)
                || !text_or_null("description")
                || !names_ok
            {
                return Err(shared_error());
            }
        }
    }

    let arrays_error = || invalid("The library must contain tabs and groups arrays.");
    let groups = root
        .get("groups")
        .and_then(Value::as_array)
        .ok_or_else(arrays_error)?;
    let tabs = root
        .get("tabs")
        .and_then(Value::as_array)
        .ok_or_else(arrays_error)?;
    for group in groups {
        if group.get("id").and_then(Value::as_i64).is_none() {
            return Err(invalid("Every group must have a unique integer ID."));
        }
    }

    for tab in tabs {
        let tab = tab
            .as_object()
            .ok_or_else(|| invalid("Every page must be an object."))?;
        expect(
            tab,
            "libraryId",
            Value::is_string,
            "Every page must have a unique libraryId.",
        )?;
        expect(
            tab,
            "workspaceId",
            Value::is_string,
            "Every page must belong to an existing workspace.",
        )?;
        expect(
            tab,
            "groupId",
            Value::is_i64,
            "Page group IDs must refer to an existing group or be -1.",
        )?;
        expect(
            tab,
            "category",
            Value::is_string,
            "Every page needs a category of at most 160 characters.",
        )?;
        expect(
            tab,
            "title",
            |v| v.is_null() || v.is_string(),
            "Page titles must be text of at most 4096 characters.",
        )?;
        expect(
            tab,
            "url",
            |v| v.is_null() || v.is_string(),
            "Every page must have a valid URL.",
        )?;
        let tags_ok = tab
            .get("tags")
            .and_then(Value::as_array)
            .is_some_and(|tags| tags.iter().all(Value::is_string));
        if !tags_ok {
            return Err(invalid("Tags must be a list of up to 64 nonempty labels."));
        }
        allow_null(
            tab,
            "notesMarkdown",
            Value::is_string,
            "Page notes must be text.",
        )?;
        allow_null(
            tab,
            "noteUpdatedAt",
            Value::is_string,
            "noteUpdatedAt must be text.",
        )?;
    }
    Ok(())
}

/// Requires `key` to be present and to pass `ok`.
fn expect(
    obj: &Map<String, Value>,
    key: &str,
    ok: impl Fn(&Value) -> bool,
    message: &str,
) -> Result<(), LibraryError> {
    if obj.get(key).is_some_and(ok) {
        Ok(())
    } else {
        Err(invalid(message))
    }
}

/// Allows `key` to be missing or null; otherwise it must pass `ok`.
fn allow_null(
    obj: &Map<String, Value>,
    key: &str,
    ok: impl Fn(&Value) -> bool,
    message: &str,
) -> Result<(), LibraryError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(()),
        Some(value) if ok(value) => Ok(()),
        Some(_) => Err(invalid(message)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample() -> Value {
        json!({
            "schemaVersion": 1,
            "exportedAt": "2026-01-01",
            "workspaces": [
                { "id": "default", "name": "Default", "archived": false, "sortOrder": 2 },
                { "id": "work", "name": "Work", "color": 210, "archived": true,
                  "pinnedCategories": ["Docs"],
                  "declinedMerges": [{ "name": "Docs", "into": "Documentation" }],
                  "keepOutOfAi": true }
            ],
            "sharedCategories": [
                { "name": "Documentation", "description": "Guides and references",
                  "otherNames": ["Docs"], "addedAt": "2026-01-03" },
                { "name": "Email" }
            ],
            "groups": [{ "id": 7, "title": "Research", "color": "blue", "collapsed": true }],
            "tabs": [{
                "libraryId": "p1", "workspaceId": "default", "groupId": 7,
                "category": "Reading", "title": null, "url": "https://example.com/",
                "tags": ["rust"], "notesMarkdown": "# Notes", "savedAt": "2026-01-02",
                "favIconUrl": "https://example.com/favicon.ico"
            }]
        })
    }

    #[test]
    fn parsing_round_trips_fields_this_version_does_not_model() {
        let original = sample();
        let document = LibraryDocument::parse(original.clone()).unwrap();
        assert_eq!(document.tabs[0].extra_str("savedAt"), Some("2026-01-02"));
        assert_eq!(document.groups[0].title(), Some("Research"));
        assert_eq!(document.to_value().unwrap(), original);
    }

    #[test]
    fn wrong_types_and_broken_invariants_name_the_problem() {
        let cases = [
            ("/tabs/0/title", json!(5), "Page titles must be text"),
            ("/tabs/0/tags", json!(["ok", 3]), "Tags must be a list"),
            ("/tabs/0/groupId", json!(8), "existing group or be -1"),
            (
                "/tabs/0/workspaceId",
                json!("missing"),
                "existing workspace",
            ),
            (
                "/workspaces/0/archived",
                json!(true),
                "one active workspace",
            ),
            ("/workspaces/1/color", json!(400), "between 0 and 359"),
            (
                "/workspaces/1/name",
                json!(" default "),
                "names must be unique",
            ),
            ("/workspaces/1/keepOutOfAi", json!("yes"), "keepOutOfAi"),
            (
                "/workspaces/1/declinedMerges",
                json!([{ "name": "Docs" }]),
                "declinedMerges",
            ),
            (
                "/sharedCategories",
                json!({}),
                "Shared categories must be a list",
            ),
            (
                "/sharedCategories/0/otherNames",
                json!([4]),
                "Shared categories must be a list",
            ),
            (
                "/sharedCategories/1/name",
                json!(" docs "),
                "must be unique",
            ),
            (
                "/sharedCategories/1/name",
                json!("inbox"),
                "cannot be shared",
            ),
            (
                "/sharedCategories/1/name",
                json!("  "),
                "1 to 160 characters",
            ),
            (
                "/sharedCategories/0/description",
                json!("x".repeat(161)),
                "at most 160",
            ),
            (
                "/sharedCategories/0/otherNames",
                json!((0..11).map(|n| format!("n{n}")).collect::<Vec<_>>()),
                "at most 10 other names",
            ),
            (
                "/sharedCategories",
                json!(
                    (0..41)
                        .map(|n| json!({ "name": format!("n{n}") }))
                        .collect::<Vec<_>>()
                ),
                "at most 40",
            ),
        ];
        for (pointer, replacement, expected) in cases {
            let mut value = sample();
            *value.pointer_mut(pointer).unwrap() = replacement;
            let err = LibraryDocument::parse(value).unwrap_err().to_string();
            assert!(err.contains(expected), "{pointer}: {err}");
        }
    }

    #[test]
    fn edits_that_break_an_invariant_fail_validation() {
        let mut document = LibraryDocument::parse(sample()).unwrap();
        document.tabs.push(document.tabs[0].clone());
        let err = document.validate().unwrap_err().to_string();
        assert!(err.contains("unique libraryId"), "{err}");
    }
}
