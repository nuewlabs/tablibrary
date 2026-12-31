// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Organizing libraries with AI. A run splits pages into batches, checks the
//! answers, and ends in one review the person applies. MCP and copy and paste
//! both go through here, so the same answers always give the same result.

mod review;
mod rules;

pub use self::review::{Applied, Decisions, NewCategoryChoice, Review, apply_review, build_review};
pub use self::rules::{RULES, batch_instructions, paste_prompt};

use crate::categories::{is_reserved_category, match_shared, variant_key};
use crate::document::{LibraryDocument, NO_GROUP, Page, Workspace};
use crate::model::{LibraryError, PINNED_CATEGORY, is_triage_category, normalize_tags};
use crate::organizer::{detect_exact_duplicates, sanitize_page_for_mcp, truncate_chars};
use crate::storage::Library;
use crate::storage::runs::{Answer, Run, RunKind, RunPage, SameName};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
use url::Url;

const BATCH_PAGES: usize = 100;
const MAX_NOTE_CHARS: usize = 1000;
const MAX_REASON_CHARS: usize = 240;

/// Which pages a run covers.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    /// Pages in Inbox and Needs Review.
    #[default]
    New,
    All,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryProgress {
    pub id: String,
    pub name: String,
    pub total: usize,
    pub answered: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub id: String,
    pub kind: RunKind,
    pub created_at: String,
    pub total: usize,
    pub answered: usize,
    /// Every page has an answer, so nothing is left to do but review.
    pub ready: bool,
    pub libraries: Vec<LibraryProgress>,
}

/// How a proposed category name reads against the approved ones.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Resolved {
    /// The page stays where it is.
    NoFit,
    /// An existing shared or local category.
    Approved(String),
    /// A new name, which needs the person's approval.
    Proposed(String),
}

/// The category names each library uses, for checking answers.
pub(crate) struct Names<'d> {
    doc: &'d LibraryDocument,
    local: HashMap<&'d str, BTreeSet<&'d str>>,
}

impl<'d> Names<'d> {
    pub(crate) fn new(doc: &'d LibraryDocument) -> Self {
        let mut local: HashMap<&str, BTreeSet<&str>> = HashMap::new();
        for page in &doc.tabs {
            if !is_reserved_category(&page.category) {
                local
                    .entry(&page.workspace_id)
                    .or_default()
                    .insert(&page.category);
            }
        }
        Self { doc, local }
    }

    fn is_shared(&self, name: &str) -> bool {
        self.doc
            .shared_categories
            .iter()
            .any(|item| item.name == name)
    }

    /// One library's category names that are not shared.
    pub(crate) fn local(&self, workspace_id: &str) -> Vec<&'d str> {
        self.local
            .get(workspace_id)
            .into_iter()
            .flatten()
            .copied()
            .filter(|name| !self.is_shared(name))
            .collect()
    }

    /// Whether a page in this library may be filed under `name` as it is.
    pub(crate) fn is_approved(&self, workspace_id: &str, name: &str) -> bool {
        self.is_shared(name)
            || self
                .local
                .get(workspace_id)
                .is_some_and(|names| names.contains(name))
    }

    pub(crate) fn resolve(&self, workspace_id: &str, raw: Option<&str>) -> Resolved {
        let Some(name) = raw.map(str::trim).filter(|name| !name.is_empty()) else {
            return Resolved::NoFit;
        };
        if is_reserved_category(name) {
            return Resolved::NoFit;
        }
        if self.is_approved(workspace_id, name) {
            return Resolved::Approved(name.to_string());
        }
        if let Some(shared) = match_shared(self.doc, name) {
            return Resolved::Approved(shared.name.clone());
        }
        let key = variant_key(name);
        match self
            .local
            .get(workspace_id)
            .into_iter()
            .flatten()
            .find(|local| variant_key(local) == key)
        {
            Some(local) => Resolved::Approved(local.to_string()),
            None => Resolved::Proposed(name.to_string()),
        }
    }
}

/// The pages of a run that can still be organized: saved, in an active
/// library, and not kept out of AI.
pub(crate) fn live_pages<'r, 'd>(
    doc: &'d LibraryDocument,
    run: &'r Run,
) -> Vec<(&'r RunPage, &'d Page)> {
    let active: HashSet<&str> = doc
        .workspaces
        .iter()
        .filter(|ws| !ws.archived && !ws.keep_out_of_ai)
        .map(|ws| ws.id.as_str())
        .collect();
    let by_id: HashMap<&str, &Page> = doc
        .tabs
        .iter()
        .map(|page| (page.library_id.as_str(), page))
        .collect();
    run.pages
        .iter()
        .filter_map(|item| {
            let page = *by_id.get(item.library_id.as_str())?;
            active
                .contains(page.workspace_id.as_str())
                .then_some((item, page))
        })
        .collect()
}

pub fn progress(doc: &LibraryDocument, run: &Run) -> Progress {
    let live = live_pages(doc, run);
    let libraries: Vec<LibraryProgress> = doc
        .workspaces
        .iter()
        .filter_map(|ws| {
            let pages: Vec<_> = live
                .iter()
                .filter(|(_, page)| page.workspace_id == ws.id)
                .collect();
            (!pages.is_empty()).then(|| LibraryProgress {
                id: ws.id.clone(),
                name: ws.name.clone(),
                total: pages.len(),
                answered: pages
                    .iter()
                    .filter(|(item, _)| item.answer.is_some())
                    .count(),
            })
        })
        .collect();
    let answered = libraries.iter().map(|library| library.answered).sum();
    Progress {
        id: run.id.clone(),
        kind: run.kind,
        created_at: run.created_at.clone(),
        total: live.len(),
        answered,
        ready: answered == live.len(),
        libraries,
    }
}

/// The document and every run, with pages of libraries now kept out of AI
/// taken out of the runs for good.
pub fn load_runs(library: &mut Library) -> Result<(LibraryDocument, Vec<Run>), LibraryError> {
    let doc = library.read()?.data;
    let mut runs = library.runs()?;
    for ws in doc.workspaces.iter().filter(|ws| ws.keep_out_of_ai) {
        if runs
            .iter()
            .any(|run| run.pages.iter().any(|page| page.workspace_id == ws.id))
        {
            library.drop_from_runs(&ws.id)?;
        }
    }
    // A run whose pages are all gone has nothing left to finish or review.
    let mut kept = Vec::new();
    for mut run in runs.drain(..) {
        if live_pages(&doc, &run).is_empty() {
            library.delete_run(&run.id)?;
            continue;
        }
        let hidden: HashSet<&str> = doc
            .workspaces
            .iter()
            .filter(|ws| ws.keep_out_of_ai)
            .map(|ws| ws.id.as_str())
            .collect();
        run.pages
            .retain(|page| !hidden.contains(page.workspace_id.as_str()));
        run.same_names
            .retain(|same| !hidden.contains(same.workspace_id.as_str()));
        kept.push(run);
    }
    Ok((doc, kept))
}

/// One run by ID, or the error for a finished one.
pub fn load_run(library: &mut Library, id: &str) -> Result<(LibraryDocument, Run), LibraryError> {
    let (doc, runs) = load_runs(library)?;
    let run = runs.into_iter().find(|run| run.id == id).ok_or_else(|| {
        LibraryError::NotFound("This organize run was finished or discarded.".into())
    })?;
    Ok((doc, run))
}

/// The libraries a request names, or every one AI may see.
fn requested_libraries(
    doc: &LibraryDocument,
    workspace_ids: Option<&[String]>,
) -> Result<Vec<String>, LibraryError> {
    let Some(ids) = workspace_ids.filter(|ids| !ids.is_empty()) else {
        return Ok(doc
            .workspaces
            .iter()
            .filter(|ws| !ws.archived && !ws.keep_out_of_ai)
            .map(|ws| ws.id.clone())
            .collect());
    };
    let visible = doc.visible_to_ai();
    let mut out: Vec<String> = Vec::new();
    for id in ids {
        let ws = active_library(&visible, id)?;
        if !out.contains(&ws.id) {
            out.push(ws.id.clone());
        }
    }
    Ok(out)
}

/// An archived library is a preserved snapshot, so nothing organizes it.
pub fn active_library<'d>(
    doc: &'d LibraryDocument,
    handle: &str,
) -> Result<&'d Workspace, LibraryError> {
    let ws = doc.workspace(handle)?;
    if ws.archived {
        return Err(LibraryError::Validation(format!(
            "{} is archived. Restore it before organizing it.",
            ws.name
        )));
    }
    Ok(ws)
}

/// The pages to send for one library. Exact duplicates are left out, because
/// the app finds those itself.
pub fn scoped_pages<'d>(
    doc: &'d LibraryDocument,
    workspace_id: &str,
    scope: Scope,
) -> Vec<&'d Page> {
    let pages: Vec<&Page> = doc
        .tabs
        .iter()
        .filter(|page| page.workspace_id == workspace_id)
        .collect();
    let (_, mut unique) = detect_exact_duplicates(&pages);
    unique.retain(|page| scope == Scope::All || is_triage_category(&page.category));
    // Pages from one site land in the same batch.
    unique.sort_by_cached_key(|page| {
        Url::parse(page.url())
            .ok()
            .and_then(|url| url.host_str().map(str::to_string))
            .unwrap_or_default()
    });
    unique
}

fn run_page(position: usize, batch: i64, page: &Page, answer: Option<Answer>) -> RunPage {
    RunPage {
        position: position as i64,
        batch,
        workspace_id: page.workspace_id.clone(),
        library_id: page.library_id.clone(),
        category: page.category.clone(),
        tags: page.tags.clone(),
        answer,
    }
}

/// Starts a run over the libraries, in batches that never mix two of them.
pub fn start_run(
    library: &mut Library,
    workspace_ids: Option<&[String]>,
    scope: Scope,
    note: &str,
    replace: bool,
) -> Result<Run, LibraryError> {
    let (doc, _) = load_runs(library)?;
    let mut pages = Vec::new();
    let mut batch = 0;
    for id in requested_libraries(&doc, workspace_ids)? {
        let scoped = scoped_pages(&doc, &id, scope);
        if scoped.is_empty() {
            continue;
        }
        // Even out the batches rather than leaving a tiny last one.
        let batches = ((scoped.len() + BATCH_PAGES / 2) / BATCH_PAGES).max(1);
        for chunk in scoped.chunks(scoped.len().div_ceil(batches)) {
            batch += 1;
            for page in chunk {
                pages.push(run_page(pages.len() + 1, batch, page, None));
            }
        }
    }
    if pages.is_empty() {
        return Err(LibraryError::Validation(match scope {
            Scope::New => "These libraries have no new pages to organize.".into(),
            Scope::All => "These libraries have no pages to organize.".into(),
        }));
    }
    library.create_run(
        RunKind::Batches,
        &truncate_chars(note.trim(), MAX_NOTE_CHARS),
        pages,
        replace,
    )
}

fn page_ref(position: i64) -> String {
    format!("p{position}")
}

/// A page as AI sees it: no notes, and no query string or fragment.
pub fn sanitized_page(doc: &LibraryDocument, page: &Page, id: &str) -> Value {
    let groups: HashMap<i64, String> = doc
        .groups
        .iter()
        .filter(|group| group.id == page.group_id && page.group_id != NO_GROUP)
        .filter_map(|group| {
            let title = group.title()?.trim();
            (!title.is_empty()).then(|| (group.id, title.to_string()))
        })
        .collect();
    let mut value = sanitize_page_for_mcp(page, true, Some(&groups));
    if let Some(obj) = value.as_object_mut() {
        obj.remove("libraryId");
        obj.insert("id".into(), json!(id));
    }
    value
}

pub fn shared_list(doc: &LibraryDocument) -> Vec<Value> {
    doc.shared_categories
        .iter()
        .map(|item| {
            let mut out = json!({ "name": item.name });
            if let Some(description) = &item.description {
                out["description"] = json!(description);
            }
            if !item.other_names.is_empty() {
                out["otherNames"] = json!(item.other_names);
            }
            out
        })
        .collect()
}

/// The next unanswered pages, or `None` once every page has an answer. The
/// batch names no library but its own.
pub fn next_batch(doc: &LibraryDocument, run: &Run) -> Option<Value> {
    let live = live_pages(doc, run);
    let (first, first_page) = live.iter().find(|(item, _)| item.answer.is_none())?;
    let ws = doc.workspace(&first_page.workspace_id).ok()?;
    let names = Names::new(doc);

    let mut proposed: Vec<String> = Vec::new();
    for (item, page) in &live {
        if page.workspace_id != ws.id {
            continue;
        }
        if let Some(answer) = &item.answer
            && let Resolved::Proposed(name) = names.resolve(&ws.id, answer.category.as_deref())
            && !proposed
                .iter()
                .any(|known| variant_key(known) == variant_key(&name))
        {
            proposed.push(name);
        }
    }
    let pages: Vec<Value> = live
        .iter()
        .filter(|(item, page)| {
            item.batch == first.batch && item.answer.is_none() && page.workspace_id == ws.id
        })
        .map(|(item, page)| sanitized_page(doc, page, &page_ref(item.position)))
        .collect();
    let mut batch = json!({
        "library": ws.name,
        "sharedCategories": shared_list(doc),
        "localCategories": names.local(&ws.id),
        "proposedCategories": proposed,
        "pages": pages
    });
    if !run.note.is_empty() {
        batch["note"] = json!(run.note);
    }
    Some(batch)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invalid {
    pub id: String,
    pub reason: String,
}

/// What checking a set of answers found.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Checked {
    pub accepted: usize,
    /// Pages answered before. The first answer stands, so what the person is
    /// reviewing cannot change under them.
    pub already_answered: usize,
    /// Items to correct and send again; the rest were kept.
    pub invalid: Vec<Invalid>,
    /// Names replaced by the approved one they stand for.
    pub corrected: Vec<Value>,
    /// New names held for the person's approval.
    pub proposed: Vec<String>,
}

fn checked_answer(
    names: &Names,
    item: &Map<String, Value>,
    page: &Page,
    find: &dyn Fn(&str) -> Option<String>,
) -> Result<Answer, String> {
    let text = |key: &str| match item.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.trim()).filter(|text| !text.is_empty())),
        Some(_) => Err(format!("{key} must be text")),
    };
    let remove = match item.get("remove") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(remove)) => *remove,
        Some(_) => return Err("remove must be true or false".into()),
    };
    if remove {
        if page.is_pinned() {
            return Err("pages in Pinned are never removed".into());
        }
        let duplicate_of = match text("duplicateOf")? {
            None => None,
            Some(id) => {
                let target = find(id)
                    .ok_or_else(|| format!("duplicateOf \"{id}\" is not in this library"))?;
                if target == page.library_id {
                    return Err("a page cannot repeat itself".into());
                }
                Some(target)
            }
        };
        return Ok(Answer {
            remove: true,
            duplicate_of,
            reason: text("reason")?.map(|reason| truncate_chars(reason, MAX_REASON_CHARS)),
            ..Answer::default()
        });
    }

    let category = text("category")?;
    if category.is_some_and(|name| name.chars().count() > 160) {
        return Err("category must be at most 160 characters".into());
    }
    let category = if page.is_pinned() {
        Some(page.category.clone())
    } else if category.is_some_and(|name| name.eq_ignore_ascii_case(PINNED_CATEGORY)) {
        return Err("only the user can pin a page; choose another category".into());
    } else {
        // Kept as written, so a later change to the shared list still counts.
        match names.resolve(&page.workspace_id, category) {
            Resolved::NoFit => None,
            _ => category.map(str::to_string),
        }
    };
    let tags = match item.get("tags") {
        None | Some(Value::Null) => None,
        Some(Value::Array(tags)) => {
            let tags = tags
                .iter()
                .map(|tag| tag.as_str().ok_or("every tag must be text"))
                .collect::<Result<Vec<_>, _>>()?;
            let tags = tags
                .into_iter()
                .filter(|tag| !tag.trim().trim_start_matches('#').trim().is_empty());
            Some(normalize_tags(tags).map_err(|err| err.to_string())?)
        }
        Some(_) => return Err("tags must be a list".into()),
    };
    Ok(Answer {
        category,
        tags,
        ..Answer::default()
    })
}

/// Checks each answer on its own: bad ones come back with the reason and the
/// rest are saved.
pub fn submit(
    library: &mut Library,
    doc: &LibraryDocument,
    run: &Run,
    body: &Map<String, Value>,
) -> Result<Checked, LibraryError> {
    let items = body.get("pages").and_then(Value::as_array).ok_or_else(|| {
        LibraryError::Validation("The answer needs a \"pages\" list with one item per page.".into())
    })?;
    let names = Names::new(doc);
    let live = live_pages(doc, run);
    let by_ref: HashMap<String, (&RunPage, &Page)> = live
        .iter()
        .map(|&(item, page)| (page_ref(item.position), (item, page)))
        .collect();
    let current_library = live
        .iter()
        .find(|(item, _)| item.answer.is_none())
        .map(|(_, page)| page.workspace_id.clone());

    let mut checked = Checked::default();
    let mut answers = Vec::new();
    let mut answered_library = None;
    for (idx, item) in items.iter().enumerate() {
        let id = item["id"].as_str().unwrap_or("").to_string();
        if by_ref
            .get(&id)
            .is_some_and(|(run_page, _)| run_page.answer.is_some())
        {
            checked.already_answered += 1;
            continue;
        }
        let outcome = match (item.as_object(), by_ref.get(&id)) {
            (Some(obj), Some((run_page, page))) => {
                let find = |other: &str| {
                    by_ref
                        .get(other)
                        .filter(|(_, target)| target.workspace_id == page.workspace_id)
                        .map(|(_, target)| target.library_id.clone())
                };
                checked_answer(&names, obj, page, &find).map(|answer| (*run_page, *page, answer))
            }
            _ => Err("no page in this run has this id".into()),
        };
        match outcome {
            Ok((run_page, page, answer)) => {
                answered_library.get_or_insert_with(|| page.workspace_id.clone());
                note_name(&mut checked, &names, page, &answer);
                answers.push((run_page.position, answer));
            }
            Err(reason) => checked.invalid.push(Invalid {
                id: if id.is_empty() {
                    format!("item {}", idx + 1)
                } else {
                    truncate_chars(&id, 60)
                },
                reason,
            }),
        }
    }
    checked.accepted = answers.len();

    let mut same_names = Vec::new();
    if let Some(ws_id) = answered_library.or(current_library) {
        let local = names.local(&ws_id);
        for pair in body
            .get("sameNames")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let (Some(name), Some(same)) = (pair["name"].as_str(), pair["same"].as_str()) else {
                continue;
            };
            if local.contains(&name) && names.is_shared(same) {
                same_names.push(SameName {
                    workspace_id: ws_id.clone(),
                    name: name.to_string(),
                    shared: same.to_string(),
                });
            }
        }
    }
    library.save_answers(&run.id, &answers, &same_names)?;
    Ok(checked)
}

fn note_name(checked: &mut Checked, names: &Names, page: &Page, answer: &Answer) {
    let Some(raw) = answer.category.as_deref() else {
        return;
    };
    if page.is_pinned() {
        return;
    }
    match names.resolve(&page.workspace_id, Some(raw)) {
        Resolved::Approved(name) if name != raw => {
            let entry = json!({ "from": raw, "to": name });
            if !checked.corrected.contains(&entry) {
                checked.corrected.push(entry);
            }
        }
        Resolved::Proposed(name) if !checked.proposed.contains(&name) => {
            checked.proposed.push(name);
        }
        _ => {}
    }
}

/// Reads the JSON object in a pasted reply, with or without text around it.
pub fn parse_reply(reply: &str) -> Result<Map<String, Value>, LibraryError> {
    let start = reply.find('{');
    let end = reply.rfind('}');
    let (Some(start), Some(end)) = (start, end) else {
        return Err(LibraryError::Validation(
            "No answer found. Paste the whole reply, including its { and }.".into(),
        ));
    };
    if end < start {
        return Err(LibraryError::Validation("The reply is incomplete.".into()));
    }
    serde_json::from_str(&reply[start..=end]).map_err(|err| {
        LibraryError::Validation(format!(
            "The reply is not complete JSON ({err}). Ask the AI to send it again."
        ))
    })
}

/// Reads a one-library plan (`updates` and `removals` by libraryId) as
/// answers, checked like any other. The pages are not saved as a run yet.
pub fn plan_answers(
    doc: &LibraryDocument,
    workspace_id: &str,
    body: &Map<String, Value>,
) -> Result<(Vec<RunPage>, Checked), LibraryError> {
    let list = |key: &str| match body.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => Ok(items.clone()),
        Some(_) => Err(LibraryError::Validation(format!("{key} must be an array."))),
    };
    let names = Names::new(doc);
    let pages: HashMap<&str, &Page> = doc
        .workspace_pages(workspace_id)
        .map(|page| (page.library_id.as_str(), page))
        .collect();
    let find = |id: &str| pages.contains_key(id).then(|| id.to_string());

    let mut checked = Checked::default();
    let mut answered: Vec<RunPage> = Vec::new();
    let mut seen = HashSet::new();
    for (remove, item) in list("removals")?
        .into_iter()
        .map(|item| (true, item))
        .chain(list("updates")?.into_iter().map(|item| (false, item)))
    {
        let id = item["libraryId"].as_str().unwrap_or("").to_string();
        let outcome = match (item.as_object(), pages.get(id.as_str())) {
            (Some(_), Some(_)) if seen.contains(&id) => Err("this page is listed twice".into()),
            (Some(obj), Some(page)) => {
                let mut obj = obj.clone();
                obj.insert("remove".into(), json!(remove));
                // A plan that sets only tags leaves the category alone.
                if !remove && !obj.contains_key("category") {
                    obj.insert("category".into(), json!(page.category));
                }
                checked_answer(&names, &obj, page, &find).map(|answer| (*page, answer))
            }
            _ => Err("this page is not in the workspace".into()),
        };
        match outcome {
            Ok((page, answer)) => {
                seen.insert(id);
                note_name(&mut checked, &names, page, &answer);
                answered.push(run_page(answered.len() + 1, 0, page, Some(answer)));
            }
            Err(reason) => checked.invalid.push(Invalid {
                id: truncate_chars(&id, 128),
                reason,
            }),
        }
    }
    checked.accepted = answered.len();
    Ok((answered, checked))
}

#[cfg(test)]
mod tests;
