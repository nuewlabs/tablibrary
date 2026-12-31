// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::document::{LibraryDocument, Page};
use crate::model::{
    DEFAULT_CATEGORY, LibraryError, MAX_BODY_BYTES, MAX_TAGS, PINNED_CATEGORY,
    normalize_tags_array, validate_note_markdown,
};
use crate::storage::{Library, StagedPlan, now_iso_utc};
use axum::Router;
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::Response;
use axum::routing::get;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

use super::{
    AppState, db_error_response, json_attachment_response, json_response, map_library_error,
    optional_string_field, read_json_object_body, verify_token,
};
use crate::pages::{self, NewPage, PageSearch};

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/ws", get(get_ws_list))
        .route("/api/ws/{handle}", get(get_ws_detail))
        .route(
            "/api/ws/{handle}/pages",
            get(get_ws_pages).post(post_ws_page),
        )
        .route(
            "/api/ws/{handle}/pages/{page_id}",
            get(get_ws_page_detail)
                .patch(patch_ws_page)
                .delete(delete_ws_page),
        )
        .route("/api/ws/{handle}/export", get(export_ws))
        .route("/api/ws/{handle}/plans", get(get_ws_plans))
        .route(
            "/api/ws/{handle}/plans/{plan_id}",
            get(get_ws_plan_detail).delete(delete_ws_plan),
        )
}

async fn get_ws_list(State(state): State<AppState>) -> Response {
    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.read()
    };
    let lib_state = match result {
        Ok(s) => s,
        Err(err) => return map_library_error("List workspaces failed", err),
    };
    let doc = &lib_state.data;
    let list: Vec<Value> = doc
        .workspaces
        .iter()
        .map(|ws| {
            let pages: Vec<&Page> = doc.workspace_pages(&ws.id).collect();
            let mut cats: Vec<&str> = pages
                .iter()
                .map(|page| page.category.as_str())
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            cats.sort_unstable();
            let mut summary = json!({
                "id": ws.id,
                "name": ws.name,
                "archived": ws.archived,
                "pageCount": pages.len(),
                "categories": cats,
                "url": format!("/ws/{}", ws.id),
            });
            if let Some(color) = ws.color {
                summary["color"] = json!(color);
            }
            summary
        })
        .collect();
    json_response(StatusCode::OK, json!({ "workspaces": list }))
}

async fn get_ws_detail(State(state): State<AppState>, Path(handle): Path<String>) -> Response {
    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.read()
    };
    let lib_state = match result {
        Ok(s) => s,
        Err(err) => return map_library_error("Get workspace failed", err),
    };
    let doc = &lib_state.data;
    let ws = match doc.workspace(&handle) {
        Ok(w) => w,
        Err(err) => return map_library_error("Get workspace failed", err),
    };
    let tabs: Vec<&Page> = doc.workspace_pages(&ws.id).collect();
    let groups = doc.groups_of(&tabs);
    json_response(
        StatusCode::OK,
        json!({
            "workspace": ws,
            "groups": groups,
            "tabs": tabs,
            "version": lib_state.version
        }),
    )
}

async fn get_ws_pages(
    State(state): State<AppState>,
    Path(handle): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.read()
    };
    let lib_state = match result {
        Ok(s) => s,
        Err(err) => return map_library_error("Get workspace pages failed", err),
    };
    let ws_id = match lib_state.data.workspace(&handle) {
        Ok(ws) => ws.id.clone(),
        Err(err) => return map_library_error("Get workspace pages failed", err),
    };
    let search = PageSearch {
        query: query.get("q").map(String::as_str).unwrap_or(""),
        workspace_id: Some(&ws_id),
        tag: query.get("tag").map(String::as_str),
        category: query
            .get("category")
            .map(String::as_str)
            .filter(|s| !s.is_empty()),
        pinned: query.get("pinned").and_then(|v| match v.as_str() {
            "true" | "1" => Some(true),
            "false" | "0" => Some(false),
            _ => None,
        }),
        include_notes: true,
    };
    let matches = pages::search_pages(&lib_state.data, &search);
    json_response(
        StatusCode::OK,
        json!({
            "workspaceId": ws_id,
            "total": matches.len(),
            "pages": matches
        }),
    )
}

fn header_if_match(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::IF_MATCH)?.to_str().ok()?.trim();
    let unweak = raw.strip_prefix("W/").unwrap_or(raw).trim();
    let trimmed = unweak.trim_matches('"').trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn verify_expected_version(
    current: &str,
    body_version: Option<&str>,
    header_version: Option<&str>,
) -> Result<(), LibraryError> {
    let expected: Vec<&str> = [header_version, body_version]
        .into_iter()
        .flatten()
        .collect();
    pages::check_expected_versions(current, &expected)
}

async fn post_ws_page(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(handle): Path<String>,
    body: Body,
) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }
    let obj = match read_json_object_body(
        body,
        MAX_BODY_BYTES,
        "The request exceeds 8 MB.",
        Some("Page JSON body is required."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };
    let body_version = match optional_string_field(&obj, "version", "version must be text.") {
        Ok(v) => v,
        Err(resp) => return *resp,
    };
    let request = match NewPage::from_json(&obj) {
        Ok(r) => r,
        Err(err) => return map_library_error("Add page validation failed", err),
    };
    let header_version = header_if_match(&headers);
    let expected: Vec<&str> = [header_version.as_deref(), body_version.as_deref()]
        .into_iter()
        .flatten()
        .collect();

    let result = match state.library.connect() {
        Ok(mut library) => pages::add_page(
            &mut library,
            &handle,
            &request,
            &expected,
            "Before API add page",
        ),
        Err(_) => return db_error_response(),
    };
    match result {
        Ok(added) => json_response(
            StatusCode::CREATED,
            json!({
                "page": added.page,
                "version": added.version,
                "snapshotId": added.snapshot_id
            }),
        ),
        Err(err) => map_library_error("Add page failed", err),
    }
}

async fn get_ws_page_detail(
    State(state): State<AppState>,
    Path((handle, page_id)): Path<(String, String)>,
) -> Response {
    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.read()
    };
    let lib_state = match result {
        Ok(s) => s,
        Err(err) => return map_library_error("Get page failed", err),
    };
    let ws_id = match lib_state.data.workspace(&handle) {
        Ok(w) => w.id.as_str(),
        Err(err) => return map_library_error("Get page failed", err),
    };
    let page = lib_state
        .data
        .workspace_pages(ws_id)
        .find(|page| page.library_id == page_id);
    match page {
        Some(p) => json_response(
            StatusCode::OK,
            json!({
                "page": p,
                "workspaceId": ws_id,
                "version": lib_state.version
            }),
        ),
        None => map_library_error(
            "Get page failed",
            LibraryError::NotFound(format!(
                "Page '{page_id}' not found in workspace '{ws_id}'."
            )),
        ),
    }
}

async fn patch_ws_page(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((handle, page_id)): Path<(String, String)>,
    body: Body,
) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }
    let obj = match read_json_object_body(
        body,
        MAX_BODY_BYTES,
        "The request exceeds 8 MB.",
        Some("Patch JSON body is required."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };
    let header_ver = header_if_match(&headers);
    let body_ver = match obj.get("version") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "version must be text." }),
            );
        }
    };

    if obj.contains_key("tags") && (obj.contains_key("addTags") || obj.contains_key("removeTags")) {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "Cannot combine tags with addTags or removeTags." }),
        );
    }

    let has_mutation = [
        "title",
        "url",
        "category",
        "tags",
        "addTags",
        "removeTags",
        "pinned",
        "workspaceId",
        "notesMarkdown",
    ]
    .iter()
    .any(|k| obj.contains_key(*k));
    if !has_mutation {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "No updatable page fields were provided." }),
        );
    }
    let record_snapshot = match obj.get("recordSnapshot") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(b)) => *b,
        Some(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "recordSnapshot must be a boolean." }),
            );
        }
    };

    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.read().and_then(|lib_state| {
            verify_expected_version(&lib_state.version, body_ver, header_ver.as_deref())?;
            let ws_id = lib_state.data.workspace(&handle)?.id.clone();
            let target_ws_id = match obj.get("workspaceId") {
                Some(val) => {
                    let target_handle = val.as_str().ok_or_else(|| {
                        LibraryError::Validation("workspaceId must be text.".into())
                    })?;
                    Some(lib_state.data.workspace(target_handle)?.id.clone())
                }
                None => None,
            };

            let mut next_doc = lib_state.data.clone();
            let page = next_doc
                .tabs
                .iter_mut()
                .find(|page| page.workspace_id == ws_id && page.library_id == page_id)
                .ok_or_else(|| {
                    LibraryError::NotFound(format!(
                        "Page '{page_id}' not found in workspace '{ws_id}'."
                    ))
                })?;
            if let Some(v) = obj.get("title") {
                let text = v
                    .as_str()
                    .ok_or_else(|| LibraryError::Validation("title must be text.".into()))?;
                page.title = Some(text.trim().to_string());
            }
            if let Some(v) = obj.get("url") {
                let text = v
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        LibraryError::Validation("url must be a non-empty URL string.".into())
                    })?;
                page.url = Some(text.to_string());
            }
            if let Some(v) = obj.get("category") {
                let text = v
                    .as_str()
                    .ok_or_else(|| LibraryError::Validation("category must be text.".into()))?;
                let trimmed = text.trim();
                page.category = if trimmed.is_empty() {
                    DEFAULT_CATEGORY
                } else if trimmed.eq_ignore_ascii_case(PINNED_CATEGORY) {
                    PINNED_CATEGORY
                } else {
                    trimmed
                }
                .to_string();
            }
            if let Some(v) = obj.get("pinned") {
                let flag = v
                    .as_bool()
                    .ok_or_else(|| LibraryError::Validation("pinned must be a boolean.".into()))?;
                // Legacy alias: pinned:true moves the page into the Pinned category.
                if flag && !obj.contains_key("category") {
                    page.category = PINNED_CATEGORY.to_string();
                }
            }
            page.extra.remove("pinned");
            if let Some(next_ws_id) = target_ws_id {
                page.workspace_id = next_ws_id;
            }
            if let Some(v) = obj.get("tags") {
                let arr = v.as_array().ok_or_else(|| {
                    LibraryError::Validation("tags must be an array of strings.".into())
                })?;
                page.tags = normalize_tags_array(arr)?;
            } else if obj.contains_key("addTags") || obj.contains_key("removeTags") {
                if let Some(remove_val) = obj.get("removeTags") {
                    let arr = remove_val.as_array().ok_or_else(|| {
                        LibraryError::Validation("removeTags must be an array of strings.".into())
                    })?;
                    let removals: HashSet<String> = normalize_tags_array(arr)?
                        .into_iter()
                        .map(|t| t.to_lowercase())
                        .collect();
                    page.tags.retain(|t| !removals.contains(&t.to_lowercase()));
                }
                if let Some(add_val) = obj.get("addTags") {
                    let arr = add_val.as_array().ok_or_else(|| {
                        LibraryError::Validation("addTags must be an array of strings.".into())
                    })?;
                    let mut seen: HashSet<String> =
                        page.tags.iter().map(|t| t.to_lowercase()).collect();
                    for tag in normalize_tags_array(arr)? {
                        if seen.insert(tag.to_lowercase()) {
                            page.tags.push(tag);
                        }
                    }
                }
                if page.tags.len() > MAX_TAGS {
                    return Err(LibraryError::Validation(format!(
                        "A page can have at most {MAX_TAGS} tags."
                    )));
                }
            }
            if let Some(v) = obj.get("notesMarkdown") {
                let note = match v {
                    Value::Null => None,
                    Value::String(s) => validate_note_markdown(s)?,
                    _ => {
                        return Err(LibraryError::Validation(
                            "notesMarkdown must be text.".into(),
                        ));
                    }
                };
                page.note_updated_at = note.as_ref().map(|_| now_iso_utc());
                page.notes_markdown = note;
            }

            let updated_page = page.clone();
            let note_only = obj.contains_key("notesMarkdown")
                && ![
                    "title",
                    "url",
                    "category",
                    "tags",
                    "addTags",
                    "removeTags",
                    "pinned",
                    "workspaceId",
                ]
                .iter()
                .any(|k| obj.contains_key(*k));
            let label = if note_only {
                "Before updating page note"
            } else {
                "Before API update page"
            };
            let saved = guard.save_with_options(
                &next_doc,
                &lib_state.version,
                Some(label),
                record_snapshot,
            )?;
            Ok((updated_page, saved))
        })
    };

    match result {
        Ok((page, saved)) => json_response(
            StatusCode::OK,
            json!({
                "page": page,
                "version": saved.version,
                "snapshotId": saved.snapshot_id
            }),
        ),
        Err(err) => map_library_error("Update page failed", err),
    }
}

async fn delete_ws_page(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((handle, page_id)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }
    let header_ver = header_if_match(&headers);
    let query_ver = query
        .get("version")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.read().and_then(|lib_state| {
            verify_expected_version(&lib_state.version, query_ver, header_ver.as_deref())?;
            let ws_id = lib_state.data.workspace(&handle)?.id.clone();
            let mut next_doc = lib_state.data.clone();
            let idx = next_doc
                .tabs
                .iter()
                .position(|page| page.workspace_id == ws_id && page.library_id == page_id)
                .ok_or_else(|| {
                    LibraryError::NotFound(format!(
                        "Page '{page_id}' not found in workspace '{ws_id}'."
                    ))
                })?;
            let removed = next_doc.tabs.remove(idx);
            let saved = guard.save_with_label(
                &next_doc,
                &lib_state.version,
                Some("Before API delete page"),
            )?;
            Ok((removed, saved))
        })
    };

    match result {
        Ok((removed, saved)) => json_response(
            StatusCode::OK,
            json!({
                "deleted": true,
                "removed": removed,
                "version": saved.version,
                "snapshotId": saved.snapshot_id
            }),
        ),
        Err(err) => map_library_error("Delete page failed", err),
    }
}

async fn export_ws(State(state): State<AppState>, Path(handle): Path<String>) -> Response {
    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.read()
    };
    let lib_state = match result {
        Ok(s) => s,
        Err(err) => return map_library_error("Export workspace failed", err),
    };
    let doc = &lib_state.data;
    let ws = match doc.workspace(&handle) {
        Ok(w) => w,
        Err(err) => return map_library_error("Export workspace failed", err),
    };
    let ws_id = ws.id.as_str();
    let tabs: Vec<&Page> = doc.workspace_pages(ws_id).collect();
    let export = LibraryDocument {
        workspaces: vec![ws.clone()],
        groups: doc.groups_of(&tabs).into_iter().cloned().collect(),
        tabs: tabs.into_iter().cloned().collect(),
        // The app-wide list can name other libraries' topics.
        shared_categories: Vec::new(),
        ..doc.clone()
    };
    let export = match export.to_value() {
        Ok(value) => value,
        Err(err) => return map_library_error("Export workspace failed", err),
    };
    let safe_name: String = ws_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let filename = if safe_name.is_empty() {
        "workspace-tabs.json".to_string()
    } else {
        format!("{safe_name}-tabs.json")
    };
    json_attachment_response(&filename, &export)
}

fn workspace_plan_checked(
    guard: &Library,
    data: &LibraryDocument,
    handle: &str,
    plan_id: &str,
) -> Result<StagedPlan, LibraryError> {
    let ws_id = data.workspace(handle)?.id.as_str();
    let plan = guard.get_staged_plan(plan_id)?;
    if plan.workspace_id != ws_id {
        return Err(LibraryError::NotFound(format!(
            "No staged plan {plan_id} in workspace '{ws_id}'."
        )));
    }
    Ok(plan)
}

async fn get_ws_plans(State(state): State<AppState>, Path(handle): Path<String>) -> Response {
    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.read().and_then(|lib_state| {
            let ws_id = &lib_state.data.workspace(&handle)?.id;
            guard.list_staged_plans(Some(ws_id))
        })
    };
    match result {
        Ok(plans) => json_response(StatusCode::OK, json!({ "plans": plans })),
        Err(err) => map_library_error("List workspace plans failed", err),
    }
}

async fn get_ws_plan_detail(
    State(state): State<AppState>,
    Path((handle, plan_id)): Path<(String, String)>,
) -> Response {
    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.read().and_then(|lib_state| {
            workspace_plan_checked(&guard, &lib_state.data, &handle, &plan_id)
        })
    };
    match result {
        Ok(plan) => json_response(StatusCode::OK, json!({ "plan": plan })),
        Err(err) => map_library_error("Get workspace plan failed", err),
    }
}

async fn delete_ws_plan(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((handle, plan_id)): Path<(String, String)>,
) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }
    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.read().and_then(|lib_state| {
            let _ = workspace_plan_checked(&guard, &lib_state.data, &handle, &plan_id)?;
            guard.delete_staged_plan(&plan_id)
        })
    };
    match result {
        Ok(()) => json_response(StatusCode::OK, json!({ "ok": true })),
        Err(err) => map_library_error("Delete workspace plan failed", err),
    }
}
