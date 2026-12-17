// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! URL canonicalization, duplicate detection, and organizer plans, mirrored by
//! the dashboard's `organizer.js`. Both must pass `tests/fixtures/parity.json`.

use crate::document::{LibraryDocument, NO_GROUP, Page};
use crate::model::{LibraryError, MAX_TAG_CHARS, MAX_TAGS, PINNED_CATEGORY};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use url::Url;

const TRACKING_PARAMS: &[&str] = &[
    "fbclid", "gclid", "dclid", "gbraid", "wbraid", "msclkid", "mc_cid", "mc_eid", "_hsenc",
    "_hsmi", "mkt_tok", "yclid",
];

const SEARCH_ENGINE_HOSTS: &[&str] = &[
    "google.com",
    "bing.com",
    "duckduckgo.com",
    "search.yahoo.com",
    "yahoo.com",
    "perplexity.ai",
    "kagi.com",
    "ecosia.org",
    "search.brave.com",
];

pub const CATEGORIZATION_GUIDELINES: &str = r#"Categorization Guidelines:
1. Group by functional type rather than separate vendor names:
   - Combine equivalent tools into one shared category (e.g., Gmail, Outlook, Fastmail, Proton Mail -> "Email"; Zoom, Google Meet, Microsoft Teams -> "Meetings"; Google Calendar, Outlook Calendar -> "Calendar"; Slack, Discord, Microsoft Teams chat -> "Messaging").
2. Recognize single-domain platform clusters:
   - When multiple pages come from the same specialized platform or work domain (e.g., Jira, Confluence, GitHub, GitLab, Linear, Figma, Notion), group them together in a coherent platform or workflow category instead of scattering them across unrelated buckets.
3. Search-engine exception (Google, Bing, DuckDuckGo, Perplexity, etc.):
   - Never create a generic "Google" (or "Bing" / "DuckDuckGo" / "Search") category solely because pages share a search domain.
   - Categorize kept search tabs by the subject topic of the search query itself—or into "Saved Searches" ONLY if the user explicitly asks to keep web searches grouped together.
4. Category hygiene & anti-fragmentation:
   - Prefer reusing larger existing categories (weighted by page count), avoid 1-page orphan categories unless genuinely distinct, consolidate singular/plural or synonymous names, and NEVER create vague catch-alls ("Misc", "Miscellaneous", "Other", "General").
5. Orthogonal, non-redundant tags:
   - Assign 1-3 concise lowercase tags describing content type (`docs`, `runbook`, `dashboard`, `ticket`, `tool`, `article`) or project/vendor facets—NEVER repeat the page's category name as a tag.
6. Respect browser intent signals & flag ephemeral junk:
   - Use `group` (original Chrome tab group title) and `category: "Pinned"` as strong intent signals; NEVER remove "Pinned" pages and NEVER change a "Pinned" page's category (tags may still be updated).
   - Flag obvious broken/ephemeral junk pages (SSO/login prompts, OAuth callback redirects, 404/Access Denied pages, blank placeholders) in `removals` with `duplicateOf: null` and a clear `reason`. If a page is merely outdated/read-later, keep it and add tag `stale`."#;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExactDuplicate {
    pub library_id: String,
    pub duplicate_of_library_id: String,
    pub source: &'static str,
    pub reason: String,
}

fn normalized_host(host: &str) -> String {
    let lower = host.trim().to_ascii_lowercase();
    lower.strip_prefix("www.").unwrap_or(&lower).to_string()
}

pub fn is_search_engine_host(host: &str) -> bool {
    let h = normalized_host(host);
    if SEARCH_ENGINE_HOSTS.contains(&h.as_str()) {
        return true;
    }
    if let Some(rest) = h.strip_prefix("google.") {
        // Match google.co.uk, google.de, google.ca, etc.
        return !rest.is_empty() && rest.split('.').count() <= 2;
    }
    false
}

pub fn extract_host_and_path(raw_url: &str, strip_query: bool) -> (String, String) {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return ("invalid".into(), String::new());
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return ("invalid".into(), String::new());
    };
    if parsed.scheme() == "http" || parsed.scheme() == "https" {
        let host = parsed
            .host_str()
            .map(normalized_host)
            .filter(|h| !h.is_empty())
            .unwrap_or_else(|| "web".into());
        let raw_path = if strip_query {
            parsed.path().to_string()
        } else {
            let mut out = parsed.path().to_string();
            if let Some(q) = parsed.query() {
                out.push('?');
                out.push_str(q);
            }
            if let Some(frag) = parsed.fragment() {
                out.push('#');
                out.push_str(frag);
            }
            out
        };
        (host, truncate_chars(&raw_path, 160))
    } else {
        let scheme = parsed.scheme().to_string();
        let path = if strip_query {
            String::new()
        } else {
            let mut out = parsed.path().to_string();
            if let Some(q) = parsed.query() {
                out.push('?');
                out.push_str(q);
            }
            truncate_chars(&out, 160)
        };
        (scheme, path)
    }
}

pub fn canonical_url_key(raw_url: &str) -> String {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return trimmed.to_string();
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return trimmed.to_string();
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let port = match parsed.port() {
        Some(80) | Some(443) | None => None,
        Some(p) => Some(p),
    };
    let mut path = parsed.path();
    if path.len() > 1 {
        let stripped = path.trim_end_matches('/');
        path = if stripped.is_empty() { "/" } else { stripped };
    } else if path.is_empty() {
        path = "/";
    }

    let mut kept_params: Vec<(String, String)> = parsed
        .query_pairs()
        .filter(|(k, _)| {
            let lower = k.to_ascii_lowercase();
            !lower.starts_with("utm_") && !TRACKING_PARAMS.contains(&lower.as_str())
        })
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    kept_params.sort();

    let search = if kept_params.is_empty() {
        String::new()
    } else {
        let mut q_url = Url::parse("https://placeholder.invalid/").expect("static url");
        {
            let mut qp = q_url.query_pairs_mut();
            for (k, v) in &kept_params {
                qp.append_pair(k, v);
            }
        }
        q_url.query().map(|q| format!("?{q}")).unwrap_or_default()
    };

    let hash = parsed
        .fragment()
        .filter(|f| !f.is_empty())
        .map(|f| format!("#{f}"))
        .unwrap_or_default();

    let host_port = match port {
        Some(p) => format!("{host}:{p}"),
        None => host,
    };

    format!("https://{host_port}{path}{search}{hash}")
}

/// Which copy of a duplicated page to keep: pinned, then organized and
/// tagged, then titled and secure pages win.
fn keeper_score(page: &Page) -> i64 {
    let mut score = 0i64;
    if page.is_pinned() {
        score += 1000;
    }
    let cat = page.category.trim();
    if !cat.is_empty() && cat != "Needs Review" && cat != "Inbox" {
        score += 100;
    } else if !cat.is_empty() && cat != "Needs Review" {
        score += 50;
    }
    score += page.tags.len().min(10) as i64 * 5;

    let url = page.url().trim();
    let title = page.title().trim();
    if !title.is_empty() && title != url {
        score += 10;
    }
    if url.starts_with("https://") {
        score += 2;
    }
    score
}

/// Pages that share a canonical URL with a better copy, and the pages left
/// once those are set aside.
pub fn detect_exact_duplicates<'a>(pages: &[&'a Page]) -> (Vec<ExactDuplicate>, Vec<&'a Page>) {
    let mut by_key: HashMap<String, Vec<(usize, &Page)>> = HashMap::new();
    let mut key_order: Vec<String> = Vec::new();
    for (idx, &page) in pages.iter().enumerate() {
        let key = canonical_url_key(page.url());
        if key.is_empty() {
            continue;
        }
        if !by_key.contains_key(&key) {
            key_order.push(key.clone());
        }
        by_key.entry(key).or_default().push((idx, page));
    }

    let mut exact_dups = Vec::new();
    let mut dup_ids = HashSet::new();
    for key in key_order {
        let Some(entries) = by_key.get_mut(&key) else {
            continue;
        };
        if entries.len() < 2 {
            continue;
        }
        entries.sort_by(|(idx_a, a), (idx_b, b)| {
            keeper_score(b)
                .cmp(&keeper_score(a))
                .then_with(|| idx_a.cmp(idx_b))
        });
        let keeper = entries[0].1;
        let keeper_url = keeper.url().trim();
        for &(_, dup) in entries.iter().skip(1) {
            dup_ids.insert(dup.library_id.as_str());
            let reason = if dup.url().trim() == keeper_url {
                "Exact duplicate URL"
            } else {
                "Same canonical URL (tracking params, protocol, or trailing slash)"
            };
            exact_dups.push(ExactDuplicate {
                library_id: dup.library_id.clone(),
                duplicate_of_library_id: keeper.library_id.clone(),
                source: "exact",
                reason: reason.to_string(),
            });
        }
    }

    let unique = pages
        .iter()
        .copied()
        .filter(|page| !dup_ids.contains(page.library_id.as_str()))
        .collect();
    (exact_dups, unique)
}

pub fn detect_domain_clusters(pages: &[&Page], min_count: usize) -> Vec<(String, usize)> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    for page in pages {
        let Ok(parsed) = Url::parse(page.url().trim()) else {
            continue;
        };
        if parsed.scheme() != "http" && parsed.scheme() != "https" {
            continue;
        }
        let Some(raw_host) = parsed.host_str() else {
            continue;
        };
        let host = normalized_host(raw_host);
        if host.is_empty() || is_search_engine_host(&host) {
            continue;
        }
        *counts.entry(host).or_default() += 1;
    }

    let mut clusters: Vec<(String, usize)> = counts
        .into_iter()
        .filter(|(_, count)| *count >= min_count)
        .collect();
    clusters.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    clusters
}

/// The page fields an MCP client sees: no notes, at most 16 tags, and the
/// URL reduced to host and path.
pub fn sanitize_page_for_mcp(
    page: &Page,
    strip_query: bool,
    group_names: Option<&HashMap<i64, String>>,
) -> Value {
    let raw_url = page.url();
    let fallback = if raw_url.is_empty() {
        "Untitled"
    } else {
        raw_url
    };
    let raw_title = Some(page.title().trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback);
    let (host, path) = extract_host_and_path(raw_url, strip_query);
    let category = Some(page.category.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("Needs Review");
    let tags: Vec<&String> = page.tags.iter().take(16).collect();

    let mut out = json!({
        "libraryId": page.library_id,
        "title": truncate_chars(raw_title, 200),
        "host": host,
        "path": path,
        "category": category,
        "tags": tags
    });
    if page.group_id != NO_GROUP
        && let Some(title) = group_names.and_then(|map| map.get(&page.group_id))
    {
        out["group"] = Value::String(truncate_chars(title, 80));
    }
    out
}
pub fn truncate_chars(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    if max_chars == 0 {
        return String::new();
    }
    let prefix: String = text.chars().take(max_chars - 1).collect();
    format!("{prefix}…")
}

/// Validates an MCP Patch Plan (`summary?`, `updates?`, `removals?`) against a single
/// workspace's pages and produces a canonical validated diff object ready for staging or applying.
pub fn validate_mcp_plan(
    workspace_tabs: &[&Page],
    plan_input: &Value,
    include_exact_duplicates: bool,
) -> Result<Value, LibraryError> {
    let obj = plan_input
        .as_object()
        .ok_or_else(|| LibraryError::Validation("Plan must be a JSON object.".into()))?;

    let tabs_by_id: HashMap<&str, &Page> = workspace_tabs
        .iter()
        .map(|&page| (page.library_id.as_str(), page))
        .collect();

    let raw_removals = match obj.get("removals") {
        None | Some(Value::Null) => &[] as &[Value],
        Some(v) => v
            .as_array()
            .ok_or_else(|| LibraryError::Validation("removals must be an array.".into()))?
            .as_slice(),
    };
    let raw_updates = match obj.get("updates") {
        None | Some(Value::Null) => &[] as &[Value],
        Some(v) => v
            .as_array()
            .ok_or_else(|| LibraryError::Validation("updates must be an array.".into()))?
            .as_slice(),
    };

    let mut removals_out = Vec::new();
    let mut removed_ids = HashSet::new();

    if include_exact_duplicates {
        let (exact_dups, _) = detect_exact_duplicates(workspace_tabs);
        for exact in exact_dups {
            if !removed_ids.contains(&exact.library_id) {
                removed_ids.insert(exact.library_id.clone());
                removals_out.push(json!({
                    "libraryId": exact.library_id,
                    "duplicateOfLibraryId": exact.duplicate_of_library_id,
                    "source": "exact",
                    "reason": exact.reason
                }));
            }
        }
    }

    let mut ai_removal_pairs: Vec<(String, Option<String>, String)> = Vec::new();
    for item in raw_removals {
        let item_obj = item
            .as_object()
            .ok_or_else(|| LibraryError::Validation("Each removal must be an object.".into()))?;
        let lib_id = item_obj
            .get("libraryId")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                LibraryError::Validation("Each removal must include libraryId.".into())
            })?;
        if !tabs_by_id.contains_key(lib_id) {
            return Err(LibraryError::Validation(format!(
                "Removal libraryId '{lib_id}' does not belong to this workspace."
            )));
        }
        if tabs_by_id.get(lib_id).is_some_and(|page| page.is_pinned()) {
            continue;
        }
        if removed_ids.contains(lib_id) {
            // Already included (e.g., deterministic exact dupe) — skip duplicate listing cleanly.
            continue;
        }
        let dup_of = match item_obj.get("duplicateOf") {
            None | Some(Value::Null) => None,
            Some(Value::String(d)) => {
                if d == lib_id {
                    return Err(LibraryError::Validation(format!(
                        "Removal '{lib_id}' cannot reference itself as duplicateOf."
                    )));
                }
                if !tabs_by_id.contains_key(d.as_str()) {
                    return Err(LibraryError::Validation(format!(
                        "duplicateOf '{d}' does not belong to this workspace."
                    )));
                }
                Some(d.clone())
            }
            Some(_) => {
                return Err(LibraryError::Validation(
                    "duplicateOf must be a libraryId string.".into(),
                ));
            }
        };
        let reason = item_obj
            .get("reason")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| truncate_chars(s, 240))
            .unwrap_or_else(|| "Semantic duplicate".to_string());

        removed_ids.insert(lib_id.to_string());
        ai_removal_pairs.push((lib_id.to_string(), dup_of, reason));
    }

    // Reject chained removals pointing to a removed keeper
    for (lib_id, dup_of, _) in &ai_removal_pairs {
        if let Some(keeper_id) = dup_of
            && removed_ids.contains(keeper_id)
        {
            return Err(LibraryError::Validation(format!(
                "Invalid removal '{lib_id}': duplicateOf '{keeper_id}' is also being removed."
            )));
        }
    }

    for (lib_id, dup_of, reason) in ai_removal_pairs {
        removals_out.push(json!({
            "libraryId": lib_id,
            "duplicateOfLibraryId": dup_of,
            "source": "ai",
            "reason": reason
        }));
    }

    let mut seen_updates = HashSet::new();
    let mut updates_out = Vec::new();
    let mut explicit_unchanged = 0usize;

    for item in raw_updates {
        let item_obj = item
            .as_object()
            .ok_or_else(|| LibraryError::Validation("Each update must be an object.".into()))?;
        let lib_id = item_obj
            .get("libraryId")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                LibraryError::Validation("Each update must include libraryId.".into())
            })?;
        let tab = tabs_by_id.get(lib_id).ok_or_else(|| {
            LibraryError::Validation(format!(
                "Update libraryId '{lib_id}' does not belong to this workspace."
            ))
        })?;
        if removed_ids.contains(lib_id) {
            continue;
        }
        if !seen_updates.insert(lib_id.to_string()) {
            return Err(LibraryError::Validation(format!(
                "Duplicate update entry for libraryId '{lib_id}'."
            )));
        }

        let old_category = tab.category.clone();
        let old_is_pinned = old_category == PINNED_CATEGORY;
        let new_category = match item_obj.get("category") {
            _ if old_is_pinned => old_category.clone(),
            None | Some(Value::Null) => old_category.clone(),
            Some(Value::String(cat)) => {
                let trimmed = cat.trim();
                if trimmed.is_empty() || trimmed.chars().count() > 160 {
                    return Err(LibraryError::Validation(format!(
                        "Category for '{lib_id}' must be 1–160 characters."
                    )));
                }
                if trimmed.eq_ignore_ascii_case(PINNED_CATEGORY) {
                    PINNED_CATEGORY.to_string()
                } else {
                    trimmed.to_string()
                }
            }
            Some(_) => {
                return Err(LibraryError::Validation(format!(
                    "Category for '{lib_id}' must be text."
                )));
            }
        };

        let old_tags = tab.tags.clone();

        let new_tags: Vec<String> = match item_obj.get("tags") {
            None | Some(Value::Null) => old_tags.clone(),
            Some(Value::Array(arr)) => {
                let mut clean = Vec::new();
                let mut tag_seen = HashSet::new();
                for raw_tag in arr {
                    let text = raw_tag.as_str().ok_or_else(|| {
                        LibraryError::Validation(format!("Every tag for '{lib_id}' must be text."))
                    })?;
                    let normalized = text.trim().trim_start_matches('#').trim();
                    if normalized.is_empty() {
                        continue;
                    }
                    if normalized.chars().count() > MAX_TAG_CHARS {
                        return Err(LibraryError::Validation(format!(
                            "Tag '{normalized}' exceeds {MAX_TAG_CHARS} characters."
                        )));
                    }
                    let key = normalized.to_lowercase();
                    if tag_seen.insert(key) {
                        clean.push(normalized.to_string());
                    }
                }
                if clean.len() > MAX_TAGS {
                    return Err(LibraryError::Validation(format!(
                        "Page '{lib_id}' has more than {MAX_TAGS} tags."
                    )));
                }
                clean
            }
            Some(_) => {
                return Err(LibraryError::Validation(format!(
                    "Tags for '{lib_id}' must be an array."
                )));
            }
        };

        let category_changed = new_category != old_category;
        let tags_changed = new_tags != old_tags;
        if !category_changed && !tags_changed {
            explicit_unchanged += 1;
            continue;
        }

        updates_out.push(json!({
            "libraryId": lib_id,
            "oldCategory": old_category,
            "newCategory": new_category,
            "oldTags": old_tags,
            "newTags": new_tags,
            "categoryChanged": category_changed,
            "tagsChanged": tags_changed
        }));
    }

    let untouched = workspace_tabs
        .len()
        .saturating_sub(seen_updates.len() + removed_ids.len());
    let unchanged_count = explicit_unchanged + untouched;

    let summary = obj
        .get("summary")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| truncate_chars(s, 300))
        .unwrap_or_else(|| {
            format!(
                "{} updates, {} removals",
                updates_out.len(),
                removals_out.len()
            )
        });

    Ok(json!({
        "schemaVersion": 1,
        "summary": summary,
        "updates": updates_out,
        "removals": removals_out,
        "unchangedCount": unchanged_count
    }))
}

/// Applies a plan from [`validate_mcp_plan`] to the pages of one workspace.
/// Pinned pages are never removed and keep their category. Returns the new
/// document and the number of pages updated and removed.
pub fn apply_validated_plan(
    doc: &LibraryDocument,
    workspace_id: &str,
    validated_plan: &Value,
) -> Result<(LibraryDocument, usize, usize), LibraryError> {
    let plan_items = |key: &str| -> Vec<&Value> {
        validated_plan
            .get(key)
            .and_then(Value::as_array)
            .map(|items| items.iter().collect())
            .unwrap_or_default()
    };
    let remove_ids: HashSet<&str> = plan_items("removals")
        .into_iter()
        .filter_map(|r| r.get("libraryId").and_then(Value::as_str))
        .collect();
    let mut update_map: HashMap<&str, (&str, Vec<String>)> = HashMap::new();
    for upd in plan_items("updates") {
        let (Some(lib_id), Some(new_cat)) = (
            upd.get("libraryId").and_then(Value::as_str),
            upd.get("newCategory").and_then(Value::as_str),
        ) else {
            continue;
        };
        let tags = upd
            .get("newTags")
            .and_then(Value::as_array)
            .map(|tags| {
                tags.iter()
                    .filter_map(|tag| tag.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        update_map.insert(lib_id, (new_cat, tags));
    }

    let mut next = doc.clone();
    let mut updated_count = 0usize;
    let mut removed_count = 0usize;
    next.tabs.retain_mut(|page| {
        if page.workspace_id != workspace_id {
            return true;
        }
        let pinned = page.is_pinned();
        if remove_ids.contains(page.library_id.as_str()) && !pinned {
            removed_count += 1;
            return false;
        }
        if let Some((new_cat, new_tags)) = update_map.get(page.library_id.as_str()) {
            if !pinned {
                page.category = (*new_cat).to_string();
            }
            page.tags = new_tags.clone();
            updated_count += 1;
        }
        true
    });
    Ok((next, updated_count, removed_count))
}
