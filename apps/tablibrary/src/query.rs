// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Search parsing and ranking, mirrored by the dashboard's `query.js`.
//! Both must pass `tests/fixtures/parity.json`.

use crate::document::Page;
use std::collections::HashMap;
use url::Url;

const REVIEW_CATEGORY: &str = "Needs Review";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IsFlag {
    Pinned,
    Review,
    Dupe,
    Stale,
    Note,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ParsedQuery {
    pub libraries: Vec<Vec<String>>,
    pub neg_libraries: Vec<Vec<String>>,
    pub tags: Vec<Vec<String>>,
    pub neg_tags: Vec<Vec<String>>,
    pub sites: Vec<Vec<String>>,
    pub neg_sites: Vec<Vec<String>>,
    pub categories: Vec<Vec<String>>,
    pub neg_categories: Vec<Vec<String>>,
    pub states: Vec<Vec<IsFlag>>,
    pub neg_states: Vec<Vec<IsFlag>>,
    pub notes: Vec<Vec<String>>,
    pub neg_notes: Vec<Vec<String>>,
    pub words: Vec<String>,
    pub neg_words: Vec<String>,
    pub has_structured: bool,
}

fn normalize_is_flag(raw: &str) -> Option<IsFlag> {
    match raw.to_ascii_lowercase().as_str() {
        "pinned" => Some(IsFlag::Pinned),
        "review" => Some(IsFlag::Review),
        "dupe" | "duplicate" | "duplicates" => Some(IsFlag::Dupe),
        "stale" => Some(IsFlag::Stale),
        "note" | "notes" => Some(IsFlag::Note),
        _ => None,
    }
}

fn is_operator_key(key: &str) -> bool {
    matches!(
        key,
        "lib"
            | "library"
            | "ws"
            | "workspace"
            | "t"
            | "tag"
            | "tags"
            | "site"
            | "host"
            | "cat"
            | "category"
            | "is"
            | "note"
            | "notes"
    )
}

fn find_operator_colon(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start;
    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b':' {
            return if i > start { Some(i) } else { None };
        }
        if !ch.is_ascii_alphabetic() {
            return None;
        }
        i += 1;
    }
    None
}

fn skip_horizontal_space(input: &str, mut pos: usize) -> usize {
    let bytes = input.as_bytes();
    while pos < bytes.len() && matches!(bytes[pos], b' ' | b'\t') {
        pos += 1;
    }
    pos
}

fn read_token_value(input: &str, start: usize, stop_at_comma: bool) -> (String, usize) {
    let rest = &input[start..];
    let mut chars = rest.char_indices();
    let Some((_, first)) = chars.next() else {
        return (String::new(), start);
    };
    if first == '"' || first == '\'' {
        let mut out = String::new();
        for (idx, ch) in chars {
            if ch == first {
                return (out, start + idx + ch.len_utf8());
            }
            out.push(ch);
        }
        return (out, input.len());
    }
    let mut out = String::new();
    out.push(first);
    for (idx, ch) in chars {
        if ch.is_whitespace() || (stop_at_comma && ch == ',') {
            return (out, start + idx);
        }
        out.push(ch);
    }
    (out, input.len())
}

fn read_comma_values(input: &str, mut pos: usize) -> (Vec<String>, bool, usize) {
    let bytes = input.as_bytes();
    let mut values = Vec::new();
    let mut had_comma = false;
    let can_read = pos < input.len()
        && input[pos..]
            .chars()
            .next()
            .is_some_and(|ch| !ch.is_whitespace());
    if can_read {
        while pos < input.len() {
            let (text, next) = read_token_value(input, pos, true);
            let cleaned = text.trim().to_lowercase();
            if !cleaned.is_empty() {
                values.push(cleaned);
            }
            pos = next;
            let after_item = skip_horizontal_space(input, pos);
            if after_item < input.len() && bytes[after_item] == b',' {
                had_comma = true;
                pos = skip_horizontal_space(input, after_item + 1);
                continue;
            }
            break;
        }
    }
    (values, had_comma, pos)
}

fn apply_operator(parsed: &mut ParsedQuery, key: &str, negated: bool, values: Vec<String>) {
    match key {
        "lib" | "library" | "ws" | "workspace" => {
            if negated {
                parsed.neg_libraries.push(values);
            } else {
                parsed.libraries.push(values);
            }
            parsed.has_structured = true;
        }
        "t" | "tag" | "tags" => {
            let clean: Vec<String> = values
                .into_iter()
                .map(|v| v.trim_start_matches('#').to_string())
                .filter(|v| !v.is_empty())
                .collect();
            if clean.is_empty() {
                return;
            }
            if negated {
                parsed.neg_tags.push(clean);
            } else {
                parsed.tags.push(clean);
            }
            parsed.has_structured = true;
        }
        "site" | "host" => {
            let clean: Vec<String> = values
                .into_iter()
                .map(|v| v.strip_prefix("www.").unwrap_or(&v).to_string())
                .filter(|v| !v.is_empty())
                .collect();
            if clean.is_empty() {
                return;
            }
            if negated {
                parsed.neg_sites.push(clean);
            } else {
                parsed.sites.push(clean);
            }
            parsed.has_structured = true;
        }
        "cat" | "category" => {
            if negated {
                parsed.neg_categories.push(values);
            } else {
                parsed.categories.push(values);
            }
            parsed.has_structured = true;
        }
        "is" => {
            let flags: Vec<IsFlag> = values.iter().filter_map(|v| normalize_is_flag(v)).collect();
            if flags.is_empty() {
                return;
            }
            if negated {
                parsed.neg_states.push(flags);
            } else {
                parsed.states.push(flags);
            }
            parsed.has_structured = true;
        }
        "note" | "notes" => {
            if negated {
                parsed.neg_notes.push(values);
            } else {
                parsed.notes.push(values);
            }
            parsed.has_structured = true;
        }
        _ => {}
    }
}

/// Parses search text into structured operators (`tag:`, `site:`, `cat:`, `is:`, `-` negations) and plain words.
pub fn parse_query(input: &str) -> ParsedQuery {
    let mut parsed = ParsedQuery::default();
    let bytes = input.as_bytes();
    let mut i = 0usize;

    while i < input.len() {
        while i < input.len() {
            let Some(ch) = input[i..].chars().next() else {
                break;
            };
            if ch.is_whitespace() {
                i += ch.len_utf8();
            } else {
                break;
            }
        }
        if i >= input.len() {
            break;
        }

        let mut negated = false;
        let mut token_start = i;
        if bytes[i] == b'-'
            && i + 1 < input.len()
            && input[i + 1..]
                .chars()
                .next()
                .is_some_and(|ch| !ch.is_whitespace())
        {
            negated = true;
            token_start = i + 1;
        }

        if bytes[token_start] == b'#' {
            if token_start + 1 >= input.len()
                || input[token_start + 1..]
                    .chars()
                    .next()
                    .is_some_and(char::is_whitespace)
            {
                i = token_start + 1;
                continue;
            }
            let (values, had_comma, next) = read_comma_values(input, token_start + 1);
            i = next;
            if !had_comma && values.len() == 1 && values[0].bytes().all(|b| b.is_ascii_digit()) {
                let word = format!("#{}", values[0]);
                if negated {
                    parsed.neg_words.push(word);
                    parsed.has_structured = true;
                } else {
                    parsed.words.push(word);
                }
            } else if !values.is_empty() {
                apply_operator(&mut parsed, "tag", negated, values);
            }
            continue;
        }

        if let Some(colon_idx) = find_operator_colon(bytes, token_start) {
            let key = input[token_start..colon_idx].to_ascii_lowercase();
            if is_operator_key(&key) {
                let after_colon = colon_idx + 1;
                let pos = skip_horizontal_space(input, after_colon);
                let is_prose_fallback = key == "is"
                    && pos > after_colon
                    && pos < input.len()
                    && normalize_is_flag(read_token_value(input, pos, true).0.trim()).is_none();
                if !is_prose_fallback {
                    let (values, _, next) = read_comma_values(input, pos);
                    i = next;
                    if !values.is_empty() {
                        apply_operator(&mut parsed, &key, negated, values);
                    }
                    continue;
                }
            }
        }

        let (text, next) = read_token_value(input, token_start, false);
        i = next;
        let lowered = text.trim().to_lowercase();
        if lowered.is_empty() {
            continue;
        }
        if negated {
            parsed.neg_words.push(lowered);
            parsed.has_structured = true;
        } else {
            parsed.words.push(lowered);
        }
    }

    parsed
}

pub fn host_name_of(raw_url: &str) -> String {
    let Ok(parsed) = Url::parse(raw_url.trim()) else {
        return String::new();
    };
    if let Some(host) = parsed.host_str() {
        let lower = host.to_ascii_lowercase();
        let stripped = lower.strip_prefix("www.").unwrap_or(&lower);
        if !stripped.is_empty() {
            return stripped.to_string();
        }
    }
    parsed.scheme().to_ascii_lowercase()
}

pub fn build_url_counts<'a>(pages: impl IntoIterator<Item = &'a Page>) -> HashMap<String, usize> {
    let mut counts = HashMap::new();
    for page in pages {
        if !page.url().is_empty() {
            *counts.entry(page.url().to_string()).or_insert(0) += 1;
        }
    }
    counts
}
fn site_matches(tab_host: &str, needle: &str) -> bool {
    if tab_host.is_empty() || needle.is_empty() {
        return false;
    }
    tab_host == needle
        || tab_host
            .strip_suffix(needle)
            .is_some_and(|prefix| prefix.ends_with('.'))
}

fn category_matches(tab_cat_lower: &str, needle: &str) -> bool {
    if tab_cat_lower == needle {
        return true;
    }
    tab_cat_lower
        .split(|c: char| c.is_whitespace() || matches!(c, '/' | '&' | '_' | '-'))
        .filter(|tok| !tok.is_empty())
        .any(|tok| tok == needle)
}

fn state_matches(page: &Page, flag: IsFlag, dupes: &HashMap<String, usize>) -> bool {
    match flag {
        IsFlag::Pinned => page.is_pinned(),
        IsFlag::Review => page.category == REVIEW_CATEGORY,
        IsFlag::Dupe => dupes.get(page.url()).is_some_and(|&count| count > 1),
        IsFlag::Stale => page.tags.iter().any(|t| t.eq_ignore_ascii_case("stale")),
        IsFlag::Note => page.has_notes(),
    }
}
fn matches_group_clauses<T, F>(pos: &[Vec<T>], neg: &[Vec<T>], pred: F) -> bool
where
    F: Fn(&T) -> bool,
{
    pos.iter().all(|group| group.iter().any(&pred))
        && !neg.iter().any(|group| group.iter().any(&pred))
}

pub fn matches_filters_with_workspaces(
    page: &Page,
    parsed: &ParsedQuery,
    dupes: &HashMap<String, usize>,
    workspace_names: Option<&HashMap<String, String>>,
) -> bool {
    let tab_tags_lower: Vec<String> = page.tags.iter().map(|t| t.to_lowercase()).collect();
    let tab_host = host_name_of(page.url());
    let tab_cat_lower = Some(page.category.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(REVIEW_CATEGORY)
        .to_lowercase();
    let tab_ws_id = page.workspace_id.trim();
    let tab_ws_id_lower = tab_ws_id.to_lowercase();
    let tab_ws_name_lower = workspace_names
        .and_then(|map| map.get(tab_ws_id))
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_default();

    let ws_match = |needle: &String| {
        (!tab_ws_id_lower.is_empty() && category_matches(&tab_ws_id_lower, needle))
            || (!tab_ws_name_lower.is_empty() && category_matches(&tab_ws_name_lower, needle))
    };

    let tab_note_lower = page.notes_markdown.as_deref().unwrap_or("").to_lowercase();
    if !matches_group_clauses(&parsed.libraries, &parsed.neg_libraries, ws_match)
        || !matches_group_clauses(&parsed.tags, &parsed.neg_tags, |needle| {
            tab_tags_lower.iter().any(|t| t == needle)
        })
        || !matches_group_clauses(&parsed.sites, &parsed.neg_sites, |needle| {
            site_matches(&tab_host, needle)
        })
        || !matches_group_clauses(&parsed.categories, &parsed.neg_categories, |needle| {
            category_matches(&tab_cat_lower, needle)
        })
        || !matches_group_clauses(&parsed.states, &parsed.neg_states, |&flag| {
            state_matches(page, flag, dupes)
        })
        || !matches_group_clauses(&parsed.notes, &parsed.neg_notes, |needle| {
            !needle.is_empty() && tab_note_lower.contains(needle.as_str())
        })
    {
        return false;
    }

    if !parsed.neg_words.is_empty() {
        let hay = format!(
            "{} {} {} {}",
            page.title(),
            page.url(),
            page.category,
            tab_tags_lower.join(" ")
        )
        .to_lowercase();
        if parsed.neg_words.iter().any(|w| hay.contains(w.as_str())) {
            return false;
        }
    }
    true
}

pub fn matches_filters(page: &Page, parsed: &ParsedQuery, dupes: &HashMap<String, usize>) -> bool {
    matches_filters_with_workspaces(page, parsed, dupes, None)
}

fn contains_word_boundary(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return false;
    }
    let mut start = 0usize;
    while let Some(offset) = haystack[start..].find(needle) {
        let idx = start + offset;
        let is_boundary = idx == 0
            || haystack[..idx]
                .chars()
                .next_back()
                .is_some_and(|c| !c.is_alphanumeric() && c != '_');
        if is_boundary {
            return true;
        }
        start = idx + 1;
        while start < haystack.len() && !haystack.is_char_boundary(start) {
            start += 1;
        }
    }
    false
}

/// Evaluates structured filters and word ranking for a tab. Returns `0` when filtered out or unmatched.
pub fn score_tab_with_workspaces(
    page: &Page,
    parsed: &ParsedQuery,
    dupes: &HashMap<String, usize>,
    workspace_names: Option<&HashMap<String, String>>,
) -> i64 {
    if !matches_filters_with_workspaces(page, parsed, dupes, workspace_names) {
        return 0;
    }
    if parsed.words.is_empty() {
        return 1;
    }
    let title = page.title().to_lowercase();
    let url_lower = page.url().to_lowercase();
    let host = host_name_of(page.url());
    let category = page.category.to_lowercase();
    let tags = page.tags.join(" ").to_lowercase();
    let mut total = 0i64;
    for word in &parsed.words {
        let mut best = 0i64;
        if title.starts_with(word.as_str()) {
            best = 100;
        } else if contains_word_boundary(&title, word) {
            best = 80;
        } else if title.contains(word.as_str()) {
            best = 60;
        }
        if best == 0 {
            if host.contains(word.as_str()) {
                best = 40;
            } else if tags.contains(word.as_str()) {
                best = 30;
            } else if category.contains(word.as_str()) {
                best = 20;
            } else if url_lower.contains(word.as_str()) {
                best = 10;
            }
        }
        if best == 0 {
            return 0;
        }
        total += best;
    }
    total
}

pub fn score_tab(page: &Page, parsed: &ParsedQuery, dupes: &HashMap<String, usize>) -> i64 {
    score_tab_with_workspaces(page, parsed, dupes, None)
}

/// Pages matching `parsed`, best match first when it has words and in
/// library order otherwise.
pub fn filter_and_rank_tabs<'a>(
    pages: &'a [Page],
    parsed: &ParsedQuery,
    workspace_names: Option<&HashMap<String, String>>,
) -> Vec<&'a Page> {
    let dupes = build_url_counts(pages);
    let mut hits: Vec<(i64, usize, &Page)> = pages
        .iter()
        .enumerate()
        .filter_map(|(idx, page)| {
            let score = score_tab_with_workspaces(page, parsed, &dupes, workspace_names);
            (score > 0).then_some((score, idx, page))
        })
        .collect();
    if !parsed.words.is_empty() {
        hits.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    }
    hits.into_iter().map(|(_, _, page)| page).collect()
}
