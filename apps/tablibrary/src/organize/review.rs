// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! What the person reviews, and applying what they chose. The review is
//! rebuilt from the latest library each time, so nothing stale is applied.

use super::{Names, Resolved, live_pages};
use crate::browsers::resolve_page_target;
use crate::categories::{
    NameChoice, NameSuggestion, accept_names, decline_names, meaning_key, share_category,
    suggest_names, variant_key,
};
use crate::document::{LibraryDocument, Page};
use crate::model::LibraryError;
use crate::organizer::{canonical_url_key, detect_exact_duplicates, extract_host_and_path};
use crate::storage::runs::{Run, RunPage};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

/// Fewer pages than this do not justify a new category.
const MIN_NEW_CATEGORY_PAGES: usize = 3;
const MAX_CROSS_LIBRARY_EXAMPLES: usize = 20;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageItem {
    pub library_id: String,
    pub workspace_id: String,
    pub title: String,
    pub host: String,
    /// The category the page is in now.
    pub from: String,
    /// New tags, when they change.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    /// The page would open in a different browser profile.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub profile_change: bool,
    /// Why the page is listed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Title of the copy that stays.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duplicate_of: Option<String>,
    #[serde(skip)]
    keeper_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilingGroup {
    pub category: String,
    pub shared: bool,
    pub pages: Vec<PageItem>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewCategory {
    pub name: String,
    /// Two or more libraries proposed it.
    pub suggest_shared: bool,
    /// Existing categories every one of its pages could use instead.
    pub existing: Vec<String>,
    pub pages: Vec<PageItem>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub libraries: Vec<String>,
    pub names: Vec<NameSuggestion>,
    pub new_categories: Vec<NewCategory>,
    pub filing: Vec<FilingGroup>,
    pub exact_duplicates: Vec<PageItem>,
    pub suggested_removals: Vec<PageItem>,
    /// Pages the AI could not place, which stay where they are.
    pub no_clear_fit: Vec<PageItem>,
    /// Pages edited since the AI saw them, which stay as they are.
    pub changed_since: Vec<PageItem>,
    /// Pages saved in more than one library, reported and never removed.
    pub in_several_libraries: usize,
    pub in_several_examples: Vec<String>,
}

impl Review {
    pub fn filing_count(&self) -> usize {
        self.filing.iter().map(|group| group.pages.len()).sum()
    }

    pub fn new_category_names(&self) -> Vec<&str> {
        self.new_categories
            .iter()
            .map(|item| item.name.as_str())
            .collect()
    }

    /// Library IDs of pages whose change only the person can approve.
    pub fn needs_approval(&self) -> HashSet<&str> {
        self.new_categories
            .iter()
            .flat_map(|item| &item.pages)
            .chain(&self.suggested_removals)
            .map(|item| item.library_id.as_str())
            .collect()
    }
}

fn page_item(page: &Page) -> PageItem {
    let title = page.title().trim();
    PageItem {
        library_id: page.library_id.clone(),
        workspace_id: page.workspace_id.clone(),
        title: if title.is_empty() { page.url() } else { title }.to_string(),
        host: extract_host_and_path(page.url(), true).0,
        from: page.category.clone(),
        tags: None,
        profile_change: false,
        reason: None,
        duplicate_of: None,
        keeper_id: None,
    }
}

/// Whether the page still has the category and tags the AI saw, in the same
/// library. A category renamed as a whole does not count as an edit.
fn is_unchanged(doc: &LibraryDocument, seen: &RunPage, page: &Page) -> bool {
    let same_library = seen.workspace_id == page.workspace_id
        // A library whose handle changed keeps its pages under the new one.
        || !doc.workspaces.iter().any(|ws| ws.id == seen.workspace_id);
    let renamed = || {
        meaning_key(&seen.category) == meaning_key(&page.category)
            || doc
                .shared_categories
                .iter()
                .any(|item| item.name == page.category && item.other_names.contains(&seen.category))
    };
    same_library && seen.tags == page.tags && (seen.category == page.category || renamed())
}

/// Builds the review of a run, or of what the app finds by itself when there
/// is none, for these libraries.
pub fn build_review(
    doc: &LibraryDocument,
    run: Option<&Run>,
    workspace_ids: Option<&[String]>,
) -> Review {
    let live = run.map(|run| live_pages(doc, run)).unwrap_or_default();
    let libraries: Vec<String> = doc
        .workspaces
        .iter()
        .filter(|ws| {
            !ws.archived
                && match run {
                    Some(_) => live.iter().any(|(_, page)| page.workspace_id == ws.id),
                    None => workspace_ids.is_none_or(|ids| ids.contains(&ws.id)),
                }
        })
        .map(|ws| ws.id.clone())
        .collect();
    let same_as: Vec<(String, String, String)> = run
        .iter()
        .flat_map(|run| &run.same_names)
        .map(|same| {
            (
                same.workspace_id.clone(),
                same.name.clone(),
                same.shared.clone(),
            )
        })
        .collect();

    let mut review = Review {
        names: suggest_names(doc, Some(&libraries), &same_as),
        ..Review::default()
    };
    add_answers(&mut review, doc, &live);

    let mut libraries_by_url: BTreeMap<String, (HashSet<&str>, &str)> = BTreeMap::new();
    for id in &libraries {
        let pages: Vec<&Page> = doc.workspace_pages(id).collect();
        for page in &pages {
            let entry = libraries_by_url
                .entry(canonical_url_key(page.url()))
                .or_insert_with(|| (HashSet::new(), page.title()));
            entry.0.insert(&page.workspace_id);
        }
        let titles: HashMap<&str, &Page> = pages
            .iter()
            .map(|&page| (page.library_id.as_str(), page))
            .collect();
        for duplicate in detect_exact_duplicates(&pages).0 {
            let page = titles[duplicate.library_id.as_str()];
            if page.is_pinned() {
                continue;
            }
            review.exact_duplicates.push(PageItem {
                reason: Some(duplicate.reason),
                duplicate_of: Some(
                    page_item(titles[duplicate.duplicate_of_library_id.as_str()]).title,
                ),
                keeper_id: Some(duplicate.duplicate_of_library_id),
                ..page_item(page)
            });
        }
    }
    let several: Vec<&str> = libraries_by_url
        .iter()
        .filter(|(key, (libraries, _))| !key.is_empty() && libraries.len() > 1)
        .map(|(_, (_, title))| *title)
        .collect();
    review.in_several_libraries = several.len();
    review.in_several_examples = several
        .into_iter()
        .take(MAX_CROSS_LIBRARY_EXAMPLES)
        .map(str::to_string)
        .collect();
    review.libraries = libraries;
    review
}

fn add_answers(review: &mut Review, doc: &LibraryDocument, live: &[(&RunPage, &Page)]) {
    let names = Names::new(doc);
    let mut filing: BTreeMap<String, Vec<PageItem>> = BTreeMap::new();
    let mut proposals: BTreeMap<String, (String, Vec<PageItem>)> = BTreeMap::new();
    for (seen, page) in live {
        let Some(answer) = &seen.answer else {
            continue;
        };
        let mut item = page_item(page);
        if !is_unchanged(doc, seen, page) {
            review.changed_since.push(item);
            continue;
        }
        if answer.remove {
            if !page.is_pinned() {
                let keeper = answer
                    .duplicate_of
                    .as_deref()
                    .and_then(|id| doc.page(id))
                    .filter(|keeper| keeper.workspace_id == page.workspace_id);
                item.reason.clone_from(&answer.reason);
                item.duplicate_of = keeper.map(|keeper| page_item(keeper).title);
                item.keeper_id = keeper.map(|keeper| keeper.library_id.clone());
                review.suggested_removals.push(item);
            }
            continue;
        }
        item.tags = answer.tags.clone().filter(|tags| *tags != page.tags);
        let resolved = if page.is_pinned() {
            Resolved::Approved(page.category.clone())
        } else {
            names.resolve(&page.workspace_id, answer.category.as_deref())
        };
        match resolved {
            Resolved::NoFit => {
                item.tags = None;
                review.no_clear_fit.push(item);
            }
            Resolved::Approved(category) => {
                if category == page.category && item.tags.is_none() {
                    continue;
                }
                item.profile_change = opens_elsewhere(doc, page, &category);
                filing.entry(category).or_default().push(item);
            }
            Resolved::Proposed(category) => {
                item.profile_change = opens_elsewhere(doc, page, &category);
                proposals
                    .entry(variant_key(&category))
                    .or_insert_with(|| (category, Vec::new()))
                    .1
                    .push(item);
            }
        }
    }

    review.filing = filing
        .into_iter()
        .map(|(category, pages)| FilingGroup {
            shared: doc
                .shared_categories
                .iter()
                .any(|item| item.name == category),
            category,
            pages,
        })
        .collect();
    review
        .filing
        .sort_by_key(|group| std::cmp::Reverse(group.pages.len()));

    for (name, pages) in proposals.into_values() {
        if pages.len() < MIN_NEW_CATEGORY_PAGES {
            review
                .no_clear_fit
                .extend(pages.into_iter().map(|item| PageItem {
                    reason: Some(format!("“{name}” was suggested for too few pages")),
                    tags: None,
                    profile_change: false,
                    ..item
                }));
            continue;
        }
        let libraries: HashSet<&str> = pages.iter().map(|p| p.workspace_id.as_str()).collect();
        let mut existing: Vec<String> = doc
            .shared_categories
            .iter()
            .map(|item| item.name.clone())
            .collect();
        if let [only] = libraries.iter().collect::<Vec<_>>()[..] {
            existing.extend(names.local(only).into_iter().map(str::to_string));
        }
        existing.sort();
        review.new_categories.push(NewCategory {
            suggest_shared: libraries.len() > 1,
            name,
            existing,
            pages,
        });
    }
    review
        .new_categories
        .sort_by_key(|item| std::cmp::Reverse(item.pages.len()));
}

fn opens_elsewhere(doc: &LibraryDocument, page: &Page, category: &str) -> bool {
    category != page.category
        && doc.workspace(&page.workspace_id).is_ok_and(|ws| {
            resolve_page_target(page, &page.category, ws) != resolve_page_target(page, category, ws)
        })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NewCategoryChoice {
    Local,
    Shared,
    Existing,
    Skip,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewCategoryDecision {
    pub name: String,
    pub choice: NewCategoryChoice,
    /// The category to use for [`NewCategoryChoice::Existing`].
    #[serde(default)]
    pub into: Option<String>,
}

/// What the person chose. Only pages and names listed here change.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Decisions {
    #[serde(default)]
    pub accept_names: Vec<NameChoice>,
    #[serde(default)]
    pub decline_names: Vec<NameChoice>,
    #[serde(default)]
    pub new_categories: Vec<NewCategoryDecision>,
    /// Library IDs of pages to file or retag.
    #[serde(default)]
    pub pages: HashSet<String>,
    /// Library IDs of pages to remove.
    #[serde(default)]
    pub remove: HashSet<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    pub renamed: usize,
    pub filed: usize,
    pub removed: usize,
    /// Chosen pages left alone because they changed or are gone.
    pub skipped: usize,
}

impl Applied {
    pub fn is_empty(&self) -> bool {
        self.renamed + self.filed + self.removed == 0
    }
}

/// Applies names, then new categories, filing, and cleanup to `doc`.
pub fn apply_review(
    doc: &mut LibraryDocument,
    review: &Review,
    decisions: &Decisions,
) -> Result<Applied, LibraryError> {
    let mut applied = Applied {
        renamed: accept_names(doc, &decisions.accept_names)?,
        ..Applied::default()
    };
    decline_names(doc, &decisions.decline_names)?;
    let merged: HashMap<(&str, &str), &str> = decisions
        .accept_names
        .iter()
        .flat_map(|choice| {
            choice.uses.iter().map(|item| {
                (
                    (item.workspace_id.as_str(), item.name.as_str()),
                    choice.name.trim(),
                )
            })
        })
        .collect();

    let mut destinations: HashMap<&str, (String, Option<&Vec<String>>)> = HashMap::new();
    for group in &review.filing {
        for item in &group.pages {
            let to = merged
                .get(&(item.workspace_id.as_str(), group.category.as_str()))
                .copied()
                .unwrap_or(&group.category);
            destinations.insert(&item.library_id, (to.to_string(), item.tags.as_ref()));
        }
    }
    for decision in &decisions.new_categories {
        let key = variant_key(&decision.name);
        let Some(proposal) = review
            .new_categories
            .iter()
            .find(|item| variant_key(&item.name) == key)
        else {
            continue;
        };
        let to = match decision.choice {
            NewCategoryChoice::Skip => continue,
            NewCategoryChoice::Local => proposal.name.clone(),
            NewCategoryChoice::Shared => {
                share_category(doc, &proposal.name)?;
                proposal.name.clone()
            }
            NewCategoryChoice::Existing => decision
                .into
                .clone()
                .filter(|into| proposal.existing.contains(into))
                .ok_or_else(|| {
                    LibraryError::Validation(format!(
                        "Choose an existing category for “{}”.",
                        proposal.name
                    ))
                })?,
        };
        for item in &proposal.pages {
            let to = merged
                .get(&(item.workspace_id.as_str(), to.as_str()))
                .map_or_else(|| to.clone(), |merged| merged.to_string());
            destinations.insert(&item.library_id, (to, item.tags.as_ref()));
        }
    }

    // Exact duplicates go first, so the copies they leave behind are safe.
    let mut removing: HashSet<&str> = HashSet::new();
    let mut keeping: HashSet<&str> = HashSet::new();
    for item in review
        .exact_duplicates
        .iter()
        .chain(&review.suggested_removals)
    {
        let id = item.library_id.as_str();
        let keeper = item.keeper_id.as_deref();
        if !decisions.remove.contains(id)
            || keeping.contains(id)
            || keeper.is_some_and(|keeper| removing.contains(keeper))
        {
            continue;
        }
        removing.insert(id);
        keeping.extend(keeper);
    }

    doc.tabs.retain_mut(|page| {
        let id = page.library_id.as_str();
        if removing.contains(id) {
            applied.removed += 1;
            return false;
        }
        if decisions.pages.contains(id)
            && let Some((category, tags)) = destinations.get(id)
        {
            if !page.is_pinned() {
                page.category.clone_from(category);
            }
            if let Some(tags) = tags {
                page.tags.clone_from(tags);
            }
            applied.filed += 1;
        }
        true
    });
    let chosen: HashSet<&String> = decisions.pages.union(&decisions.remove).collect();
    applied.skipped = chosen.len().saturating_sub(applied.filed + applied.removed);
    Ok(applied)
}
