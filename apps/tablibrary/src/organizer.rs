// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! URL canonicalization, duplicate detection, and organizer plans, mirrored by
//! the dashboard's `organizer.js`. Both must pass `tests/fixtures/parity.json`.

use crate::document::{NO_GROUP, Page};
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
