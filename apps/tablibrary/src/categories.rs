// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Category names across libraries: which names mean the same thing, which
//! ones to suggest merging or sharing, and applying the person's choices.
//! Nothing here uses AI or leaves this computer.

use crate::document::{
    DeclinedMerge, LibraryDocument, MAX_DECLINED_MERGES, MAX_OTHER_NAMES, MAX_SHARED_CATEGORIES,
    SharedCategory, Workspace,
};
use crate::model::{DEFAULT_CATEGORY, INBOX_CATEGORY, LibraryError, PINNED_CATEGORY};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

/// Names people commonly use for the same category.
const SYNONYMS: &[&[&str]] = &[
    &["documentation", "docs", "doc"],
    &["email", "mail", "webmail"],
    &["meetings", "video meetings", "video calls"],
    &["messaging", "messages", "chat"],
    &["repositories", "repos", "code repositories"],
    &["development", "dev", "software development"],
    &["configuration", "config"],
    &["administration", "admin"],
    &["infrastructure", "infra"],
    &["monitoring", "observability"],
    &["shopping", "online shopping"],
    &["reading list", "read later", "to read"],
    &["tutorials", "how to", "how to guides"],
    &["social media", "social", "social networks"],
    &["human resources", "hr"],
    &["artificial intelligence", "ai"],
    &["tools", "utilities"],
    &["travel", "trips"],
];

/// Whether a category is built in, so it is never shared, merged, or renamed.
pub fn is_reserved_category(name: &str) -> bool {
    [INBOX_CATEGORY, DEFAULT_CATEGORY, PINNED_CATEGORY]
        .iter()
        .any(|reserved| reserved.eq_ignore_ascii_case(name.trim()))
}

fn singular(word: &str) -> String {
    let count = word.chars().count();
    if count <= 3 || word == "news" {
        return word.to_string();
    }
    if let Some(stem) = word.strip_suffix("ies").or_else(|| word.strip_suffix("ie")) {
        return format!("{stem}y");
    }
    for ending in ["ss", "ch", "sh", "x", "z"] {
        for suffix in ["es", "e"] {
            if let Some(stem) = word.strip_suffix(suffix)
                && stem.ends_with(ending)
            {
                return stem.to_string();
            }
        }
    }
    if ["ss", "us", "is"].iter().any(|end| word.ends_with(end)) {
        return word.to_string();
    }
    word.strip_suffix('s').unwrap_or(word).to_string()
}

/// A key shared by names that differ only in case, spacing, punctuation,
/// "&" versus "and", or simple plurals.
pub fn variant_key(name: &str) -> String {
    let lower = name.trim().to_lowercase();
    let mut spaced = String::with_capacity(lower.len());
    for (idx, c) in lower.char_indices() {
        match c {
            '&' => spaced.push_str(" and "),
            // "C++" and "C#" are not "C".
            '+' => spaced.push_str(" plus "),
            '#' if idx > 0 => spaced.push_str(" sharp "),
            '\'' | '’' => {}
            c if c.is_alphanumeric() => spaced.push(c),
            _ => spaced.push(' '),
        }
    }
    let key: String = spaced.split_whitespace().map(singular).collect();
    if key.is_empty() { lower } else { key }
}

/// Like [`variant_key`], and also the same for common synonyms.
pub fn meaning_key(name: &str) -> String {
    let key = variant_key(name);
    SYNONYMS
        .iter()
        .find(|group| group.iter().any(|word| variant_key(word) == key))
        .map(|group| variant_key(group[0]))
        .unwrap_or(key)
}

/// The shared category a name stands for: its name, one of its other names,
/// or a spelling variant of either.
pub fn match_shared<'d>(doc: &'d LibraryDocument, name: &str) -> Option<&'d SharedCategory> {
    if let Some(exact) = doc.shared_categories.iter().find(|item| item.name == name) {
        return Some(exact);
    }
    let key = variant_key(name);
    doc.shared_categories.iter().find(|item| {
        std::iter::once(&item.name)
            .chain(&item.other_names)
            .any(|each| variant_key(each) == key)
    })
}

/// One library's use of a category name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NameUse {
    pub workspace_id: String,
    pub name: String,
    #[serde(default)]
    pub pages: usize,
}

/// Category names that seem to mean the same thing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NameSuggestion {
    /// The suggested name for all of them.
    pub name: String,
    /// `name` is already a shared category.
    pub shared: bool,
    /// Accepting makes `name` a shared category.
    pub share: bool,
    /// Every name in the group, most used first; any can be the one to keep
    /// unless `name` is already shared.
    pub variants: Vec<String>,
    pub uses: Vec<NameUse>,
}

/// What the person decided about one [`NameSuggestion`].
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NameChoice {
    pub name: String,
    #[serde(default)]
    pub share: bool,
    pub uses: Vec<NameUse>,
}

/// Category names in use, per library, without the built-in ones.
fn name_uses(doc: &LibraryDocument, workspace_ids: Option<&[String]>) -> Vec<NameUse> {
    let mut counts: BTreeMap<(&str, &str), usize> = BTreeMap::new();
    for page in &doc.tabs {
        if !is_reserved_category(&page.category) {
            *counts
                .entry((&page.workspace_id, &page.category))
                .or_default() += 1;
        }
    }
    doc.workspaces
        .iter()
        .filter(|ws| !ws.archived && workspace_ids.is_none_or(|ids| ids.contains(&ws.id)))
        .flat_map(|ws| {
            counts
                .range((ws.id.as_str(), "")..)
                .take_while(|((id, _), _)| *id == ws.id)
                .map(|((_, name), pages)| NameUse {
                    workspace_id: ws.id.clone(),
                    name: name.to_string(),
                    pages: *pages,
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

/// Finds names that mean the same as a shared category, names two or more
/// libraries have in common, and variants inside one library. `same_as` adds
/// pairs someone else pointed out, as (library, local name, shared name).
/// Suggestions the person declined for a library leave that library out.
pub fn suggest_names(
    doc: &LibraryDocument,
    workspace_ids: Option<&[String]>,
    same_as: &[(String, String, String)],
) -> Vec<NameSuggestion> {
    let shared_by_meaning: HashMap<String, &SharedCategory> = doc
        .shared_categories
        .iter()
        .flat_map(|item| {
            std::iter::once(&item.name)
                .chain(&item.other_names)
                .map(move |name| (meaning_key(name), item))
        })
        .collect();
    let shared_for = |name_use: &NameUse| {
        same_as
            .iter()
            .find(|(ws, name, _)| *ws == name_use.workspace_id && *name == name_use.name)
            .and_then(|(_, _, target)| {
                doc.shared_categories
                    .iter()
                    .find(|item| item.name == *target)
            })
            .or_else(|| match_shared(doc, &name_use.name))
            .or_else(|| shared_by_meaning.get(&meaning_key(&name_use.name)).copied())
    };

    let mut for_shared: BTreeMap<&str, Vec<NameUse>> = BTreeMap::new();
    let mut for_local: BTreeMap<String, Vec<NameUse>> = BTreeMap::new();
    for name_use in name_uses(doc, workspace_ids) {
        let shared = shared_for(&name_use);
        let target = shared.map(|item| item.name.as_str());
        let declined = doc
            .workspaces
            .iter()
            .find(|ws| ws.id == name_use.workspace_id)
            .is_some_and(|ws| is_declined(ws, &name_use.name, target));
        if declined || target == Some(name_use.name.as_str()) {
            continue;
        }
        match target {
            Some(target) => for_shared.entry(target).or_default().push(name_use),
            None => for_local
                .entry(meaning_key(&name_use.name))
                .or_default()
                .push(name_use),
        }
    }

    let mut out: Vec<NameSuggestion> = for_shared
        .into_iter()
        .map(|(name, uses)| NameSuggestion {
            name: name.to_string(),
            shared: true,
            share: false,
            variants: vec![name.to_string()],
            uses,
        })
        .collect();

    let mut local: Vec<NameSuggestion> = for_local
        .into_values()
        .filter_map(|uses| {
            let libraries: HashSet<&str> = uses.iter().map(|u| u.workspace_id.as_str()).collect();
            let share = libraries.len() > 1;
            let variants = variants_by_use(&uses);
            (share || variants.len() > 1).then(|| NameSuggestion {
                name: variants[0].clone(),
                shared: false,
                share,
                variants,
                uses,
            })
        })
        .collect();
    local.sort_by_cached_key(|item| {
        let pages: usize = item.uses.iter().map(|u| u.pages).sum();
        (std::cmp::Reverse((item.share, pages)), item.name.clone())
    });
    // A full shared list has no room for more names.
    let mut room = MAX_SHARED_CATEGORIES.saturating_sub(doc.shared_categories.len());
    local.retain(|item| {
        if item.share {
            let fits = room > 0;
            room = room.saturating_sub(1);
            return fits;
        }
        true
    });
    out.extend(local);
    out
}

/// Names in a group, by how many libraries and then pages use them.
fn variants_by_use(uses: &[NameUse]) -> Vec<String> {
    let mut totals: BTreeMap<&str, (usize, usize)> = BTreeMap::new();
    for item in uses {
        let total = totals.entry(&item.name).or_default();
        total.0 += 1;
        total.1 += item.pages;
    }
    let mut names: Vec<(&str, (usize, usize))> = totals.into_iter().collect();
    names.sort_by(|a, b| {
        b.1.cmp(&a.1)
            // Prefer the spelled-out name: "Documentation" over "Docs".
            .then_with(|| b.0.chars().count().cmp(&a.0.chars().count()))
            .then_with(|| a.0.cmp(b.0))
    });
    names
        .into_iter()
        .map(|(name, _)| name.to_string())
        .collect()
}

/// Whether the person said no to this name's group in this library.
fn is_declined(ws: &Workspace, name: &str, shared_target: Option<&str>) -> bool {
    ws.declined_merges.iter().any(|declined| {
        declined.name == name
            && (shared_target == Some(declined.into.as_str())
                || meaning_key(&declined.into) == meaning_key(shared_target.unwrap_or(name)))
    })
}

fn checked_target(name: &str) -> Result<String, LibraryError> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 160 {
        return Err(LibraryError::Validation(
            "Category names must be 1 to 160 characters.".into(),
        ));
    }
    if is_reserved_category(name) {
        return Err(LibraryError::Validation(format!(
            "“{name}” is a built-in category and cannot be used here."
        )));
    }
    Ok(name.to_string())
}

/// Puts a name on the shared list unless it is already there.
pub fn share_category(doc: &mut LibraryDocument, name: &str) -> Result<(), LibraryError> {
    let name = checked_target(name)?;
    if doc.shared_categories.iter().any(|item| item.name == name) {
        return Ok(());
    }
    if let Some(taken) = match_shared_exact(doc, &name) {
        return Err(LibraryError::Validation(format!(
            "“{name}” already stands for the shared category “{}”.",
            taken.name
        )));
    }
    if doc.shared_categories.len() >= MAX_SHARED_CATEGORIES {
        return Err(LibraryError::Validation(format!(
            "You can have at most {MAX_SHARED_CATEGORIES} shared categories."
        )));
    }
    doc.shared_categories.push(SharedCategory {
        name,
        description: None,
        other_names: Vec::new(),
        extra: Default::default(),
    });
    Ok(())
}

/// The shared category that owns this name ignoring only case.
fn match_shared_exact<'d>(doc: &'d LibraryDocument, name: &str) -> Option<&'d SharedCategory> {
    let key = name.trim().to_lowercase();
    doc.shared_categories.iter().find(|item| {
        std::iter::once(&item.name)
            .chain(&item.other_names)
            .any(|each| each.trim().to_lowercase() == key)
    })
}

/// Merges and shares the accepted names, so later pages with the old names
/// are recognized too. Returns how many pages changed category.
pub fn accept_names(
    doc: &mut LibraryDocument,
    choices: &[NameChoice],
) -> Result<usize, LibraryError> {
    let mut moved = 0;
    for choice in choices {
        let target = checked_target(&choice.name)?;
        if choice.share {
            share_category(doc, &target)?;
        }
        for name_use in &choice.uses {
            if name_use.name == target || is_reserved_category(&name_use.name) {
                continue;
            }
            moved += merge_category(doc, &name_use.workspace_id, &name_use.name, &target)?;
            remember_other_name(doc, &target, &name_use.name);
        }
    }
    Ok(moved)
}

fn remember_other_name(doc: &mut LibraryDocument, target: &str, name: &str) {
    if match_shared(doc, name).is_some() {
        return;
    }
    if let Some(item) = doc
        .shared_categories
        .iter_mut()
        .find(|item| item.name == target)
        && item.other_names.len() < MAX_OTHER_NAMES
    {
        item.other_names.push(name.to_string());
    }
}

/// Remembers, in each library concerned, that these names stay as they are.
pub fn decline_names(
    doc: &mut LibraryDocument,
    choices: &[NameChoice],
) -> Result<(), LibraryError> {
    for choice in choices {
        let into = checked_target(&choice.name)?;
        for name_use in &choice.uses {
            let declined = DeclinedMerge {
                name: checked_target(&name_use.name)?,
                into: into.clone(),
            };
            let ws = workspace_mut(doc, &name_use.workspace_id)?;
            if ws.declined_merges.contains(&declined) {
                continue;
            }
            if ws.declined_merges.len() >= MAX_DECLINED_MERGES {
                ws.declined_merges.remove(0);
            }
            ws.declined_merges.push(declined);
        }
    }
    Ok(())
}

fn workspace_mut<'d>(
    doc: &'d mut LibraryDocument,
    id: &str,
) -> Result<&'d mut Workspace, LibraryError> {
    doc.workspaces
        .iter_mut()
        .find(|ws| ws.id == id)
        .ok_or_else(|| LibraryError::NotFound(format!("No library '{id}'.")))
}

/// Renames a category in one library, or merges it when the new name is in
/// use there: the destination keeps its browser-profile setting, the earlier
/// position wins, and either pin is kept. `shared-categories.js` applies the
/// same rules to edits made in the dashboard.
pub fn merge_category(
    doc: &mut LibraryDocument,
    workspace_id: &str,
    from: &str,
    to: &str,
) -> Result<usize, LibraryError> {
    if from == to {
        return Ok(0);
    }
    let into_existing = doc
        .workspace_pages(workspace_id)
        .any(|page| page.category == to);
    let ws = workspace_mut(doc, workspace_id)?;

    if let Some(Value::Object(targets)) = ws.extra.get_mut("categoryOpenTargets") {
        let setting = targets.remove(from);
        if !into_existing {
            match setting {
                Some(setting) => targets.insert(to.to_string(), setting),
                None => targets.remove(to),
            };
        }
        if targets.is_empty() {
            ws.extra.remove("categoryOpenTargets");
        }
    }
    if let Some(Value::Array(order)) = ws.extra.get_mut("categoryOrder") {
        let mut seen = HashSet::new();
        for item in order.iter_mut() {
            if item.as_str() == Some(from) {
                *item = Value::String(to.to_string());
            }
        }
        order.retain(|item| {
            item.as_str()
                .is_none_or(|name| seen.insert(name.to_string()))
        });
    }
    if let Some(pinned) = &mut ws.pinned_categories {
        let mut seen = HashSet::new();
        for name in pinned.iter_mut().filter(|name| *name == from) {
            *name = to.to_string();
        }
        pinned.retain(|name| seen.insert(name.clone()));
    }

    let mut moved = 0;
    for page in &mut doc.tabs {
        if page.workspace_id == workspace_id && page.category == from {
            page.category = to.to_string();
            moved += 1;
        }
    }
    Ok(moved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn doc(workspaces: Value, shared: Value, pages: &[(&str, &str)]) -> LibraryDocument {
        let tabs: Vec<Value> = pages
            .iter()
            .enumerate()
            .map(|(idx, (ws, category))| {
                json!({ "libraryId": format!("p{idx}"), "workspaceId": ws, "groupId": -1,
                    "category": category, "title": "T", "url": format!("https://e.example/{idx}"),
                    "tags": [] })
            })
            .collect();
        LibraryDocument::parse(json!({
            "schemaVersion": 1, "workspaces": workspaces, "groups": [], "tabs": tabs,
            "sharedCategories": shared
        }))
        .unwrap()
    }

    fn two() -> Value {
        json!([{ "id": "a", "name": "A", "archived": false },
               { "id": "b", "name": "B", "archived": false }])
    }

    #[test]
    fn keys_ignore_spelling_but_not_meaning() {
        for (a, b) in [
            ("Git Hub", "github"),
            ("Research & Development", "research and development"),
            ("Recipes", "Recipe"),
            ("Movies", "movie"),
            ("Categories", "Category"),
            ("Batches", "batch"),
            ("Caches", "cache"),
            ("To-do's", "To Dos"),
        ] {
            assert_eq!(variant_key(a), variant_key(b), "{a} / {b}");
        }
        for (a, b) in [
            ("C", "C++"),
            ("C++", "C#"),
            ("News", "New"),
            ("Plans", "Planes"),
            ("Docs", "Documentation"),
        ] {
            assert_ne!(variant_key(a), variant_key(b), "{a} / {b}");
        }
        assert_eq!(meaning_key("Docs"), meaning_key("documentation"));
        assert_ne!(meaning_key("Docs"), meaning_key("Email"));
        assert_eq!(variant_key("🎉"), "🎉");
    }

    #[test]
    fn docs_and_documentation_merge_across_libraries_without_ai() {
        let mut doc = doc(
            json!([
                { "id": "a", "name": "A", "archived": false,
                  "categoryOrder": ["Docs", "Plans", "Documentation"],
                  "pinnedCategories": ["Docs"],
                  "categoryOpenTargets": { "Docs": { "browserId": "chrome" } } },
                { "id": "b", "name": "B", "archived": false,
                  "categoryOpenTargets": { "Docs": { "browserId": "edge" } } }
            ]),
            json!([]),
            &[
                ("a", "Docs"),
                ("a", "Documentation"),
                ("b", "Docs"),
                ("b", "Inbox"),
                ("a", "Inbox"),
                ("a", "Plans"),
            ],
        );
        let found = suggest_names(&doc, None, &[]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].variants, ["Docs", "Documentation"]);
        assert!(found[0].share && !found[0].shared);

        let moved = accept_names(
            &mut doc,
            &[NameChoice {
                name: "Documentation".into(),
                share: true,
                uses: found[0].uses.clone(),
            }],
        )
        .unwrap();
        doc.validate().unwrap();
        assert_eq!(moved, 2);
        assert_eq!(doc.shared_categories[0].name, "Documentation");
        assert_eq!(doc.shared_categories[0].other_names, ["Docs"]);
        let a = &doc.workspaces[0];
        assert_eq!(a.extra["categoryOrder"], json!(["Documentation", "Plans"]));
        assert_eq!(a.pinned_categories.as_deref().unwrap(), ["Documentation"]);
        assert!(!a.extra.contains_key("categoryOpenTargets"));
        assert_eq!(
            doc.workspaces[1].extra["categoryOpenTargets"],
            json!({ "Documentation": { "browserId": "edge" } })
        );
        assert!(suggest_names(&doc, None, &[]).is_empty());
    }

    #[test]
    fn a_declined_name_is_not_suggested_again_for_that_library() {
        let mut doc = doc(
            two(),
            json!([{ "name": "Documentation" }]),
            &[("a", "Docs"), ("b", "Docs"), ("a", "Email"), ("b", "Mail")],
        );
        let found = suggest_names(&doc, None, &[]);
        assert_eq!(found.len(), 2);
        assert!(found[0].shared);
        let choice = |item: &NameSuggestion, uses: &[NameUse]| NameChoice {
            name: item.name.clone(),
            share: item.share,
            uses: uses.to_vec(),
        };
        decline_names(
            &mut doc,
            &[
                choice(&found[0], &found[0].uses[..1]),
                choice(&found[1], &found[1].uses),
            ],
        )
        .unwrap();
        doc.validate().unwrap();
        let left = suggest_names(&doc, None, &[]);
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].uses.len(), 1);
        assert_eq!(left[0].uses[0].workspace_id, "b");
        // More pages changing which name leads do not bring it back.
        let mut more = doc.tabs[3].clone();
        more.library_id = "more".into();
        doc.tabs.push(more);
        assert_eq!(suggest_names(&doc, None, &[]).len(), 1);
    }

    #[test]
    fn variants_in_one_library_merge_locally_and_shared_names_stay_apart() {
        let one = doc(two(), json!([]), &[("a", "Recipe"), ("a", "Recipes")]);
        let found = suggest_names(&one, None, &[]);
        assert_eq!(found.len(), 1);
        assert!(!found[0].share);
        assert!(suggest_names(&one, Some(&["b".into()]), &[]).is_empty());

        // Both names are shared on purpose, so neither is a variant.
        let both = doc(
            two(),
            json!([{ "name": "Docs" }, { "name": "Documentation" }]),
            &[("a", "Docs"), ("b", "Documentation")],
        );
        assert!(suggest_names(&both, None, &[]).is_empty());

        // A pair the AI pointed out counts only for that library.
        let pointed = doc(
            two(),
            json!([{ "name": "Documentation" }]),
            &[("a", "Handbook"), ("b", "Handbook")],
        );
        let same = [("a".into(), "Handbook".into(), "Documentation".into())];
        let found = suggest_names(&pointed, None, &same);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].uses.len(), 1);
    }

    #[test]
    fn a_full_shared_list_suggests_no_more_sharing() {
        let shared: Vec<Value> = (0..MAX_SHARED_CATEGORIES)
            .map(|n| json!({ "name": format!("Topic{n}x") }))
            .collect();
        let doc = doc(two(), json!(shared), &[("a", "Email"), ("b", "Email")]);
        assert!(suggest_names(&doc, None, &[]).is_empty());
    }
}
