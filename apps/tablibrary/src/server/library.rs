// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::document::LibraryDocument;
use crate::model::{MAX_BODY_BYTES, validate_site_icons};
use crate::storage::RestoreOptions;
use axum::Router;
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{delete, get, post};
use serde_json::{Value, json};
use std::collections::HashMap;

use super::{
    AppState, db_error_response, json_attachment_response, json_response, map_library_error,
    optional_string_field, parse_history_id, read_json_object_body, verify_token,
};

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/library", get(get_library).put(put_library))
        .route("/api/icons", get(get_icons).put(put_icons))
        .route("/api/history", get(get_history).post(post_history))
        .route("/api/history/{id}/export", get(export_history))
        .route("/api/history/{id}/restore", post(restore_history))
        .route("/api/history/{id}", delete(delete_history))
        .route("/api/staged-plans", get(get_staged_plans))
        .route(
            "/api/staged-plans/{id}",
            get(get_staged_plan_detail).delete(delete_staged_plan_route),
        )
        .route("/api/ws/{handle}/archive", post(post_archive_ws))
}

async fn get_library(State(state): State<AppState>) -> Response {
    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.read()
    };
    match result {
        Ok(lib_state) => json_response(
            StatusCode::OK,
            serde_json::to_value(lib_state).unwrap_or(Value::Null),
        ),
        Err(err) => {
            eprintln!("Library read failed: {err}");
            db_error_response()
        }
    }
}

async fn get_icons(State(state): State<AppState>) -> Response {
    let result = match state.library.connect() {
        Ok(guard) => guard.site_icons(),
        Err(err) => return map_library_error("Open library failed", err),
    };
    match result {
        Ok(icons) => json_response(StatusCode::OK, json!({ "icons": icons })),
        Err(err) => {
            eprintln!("Site icon read failed: {err}");
            db_error_response()
        }
    }
}

async fn put_icons(State(state): State<AppState>, headers: HeaderMap, body: Body) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }
    let obj = match read_json_object_body(
        body,
        MAX_BODY_BYTES,
        "The request exceeds 8 MB.",
        Some("The request needs an icons object."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };
    let icons = match obj.get("icons").map(validate_site_icons) {
        Some(Ok(icons)) => icons,
        Some(Err(err)) => return map_library_error("Site icon validation failed", err),
        None => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "The request needs an icons object." }),
            );
        }
    };
    let result = match state.library.connect() {
        Ok(mut guard) => guard.save_site_icons(&icons),
        Err(err) => return map_library_error("Open library failed", err),
    };
    match result {
        Ok(saved) => json_response(StatusCode::OK, json!({ "saved": saved })),
        Err(err) => map_library_error("Site icon save failed", err),
    }
}

async fn put_library(State(state): State<AppState>, headers: HeaderMap, body: Body) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }

    let obj = match read_json_object_body(
        body,
        MAX_BODY_BYTES,
        "The request exceeds 8 MB.",
        Some("The request needs data and a version."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };

    let version = match obj.get("version").and_then(Value::as_str) {
        Some(v) => v,
        None => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "The request needs data and a version." }),
            );
        }
    };
    let data = match obj.get("data").cloned().map(LibraryDocument::parse) {
        Some(Ok(d)) => d,
        Some(Err(err)) => return map_library_error("Library save failed", err),
        None => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "The request needs data and a version." }),
            );
        }
    };
    let snapshot_label = match obj.get("snapshotLabel") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "snapshotLabel must be text." }),
            );
        }
    };

    let skip_snapshot = match obj.get("skipSnapshot") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "skipSnapshot must be a boolean." }),
            );
        }
    };

    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.save_with_options(&data, version, snapshot_label, !skip_snapshot)
    };

    match result {
        Ok(lib_state) => json_response(
            StatusCode::OK,
            serde_json::to_value(lib_state).unwrap_or(Value::Null),
        ),
        Err(err) => map_library_error("Library save failed", err),
    }
}

async fn get_history(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let limit = query
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .map(|n| n.clamp(1, 100))
        .unwrap_or(100);
    let result = {
        let guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.history(limit)
    };
    match result {
        Ok(entries) => json_response(StatusCode::OK, json!({ "entries": entries })),
        Err(err) => map_library_error("History read failed", err),
    }
}

async fn post_history(State(state): State<AppState>, headers: HeaderMap, body: Body) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }

    const MAX_SNAPSHOT_BODY: usize = 4096;
    let obj = match read_json_object_body(
        body,
        MAX_SNAPSHOT_BODY,
        "Snapshot request body is too large.",
        None,
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };

    let label = match obj.get("label") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "Snapshot label must be text." }),
            );
        }
    };

    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard
            .create_snapshot(label)
            .and_then(|entry| Ok((entry, guard.history(100)?)))
    };

    match result {
        Ok((entry, entries)) => json_response(
            StatusCode::CREATED,
            json!({ "entry": entry, "entries": entries }),
        ),
        Err(err) => map_library_error("Create snapshot failed", err),
    }
}

async fn export_history(State(state): State<AppState>, Path(id_str): Path<String>) -> Response {
    let id = match parse_history_id(&id_str) {
        Ok(v) => v,
        Err(resp) => return *resp,
    };
    let result = {
        let guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard
            .get_snapshot_document(id)
            .and_then(|(entry, doc)| Ok((entry, doc.to_value()?)))
    };
    match result {
        Ok((entry, doc)) => {
            let filename = if entry.kind == "library-archive" {
                let ws_handle = entry
                    .workspace
                    .as_ref()
                    .and_then(|w| w.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("library");
                format!("tablibrary-archive-{ws_handle}-{id}.json")
            } else {
                format!("tablibrary-snapshot-{id}.json")
            };
            json_attachment_response(&filename, &doc)
        }
        Err(err) => map_library_error("Export snapshot failed", err),
    }
}

async fn restore_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id_str): Path<String>,
    body: Body,
) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }
    let id = match parse_history_id(&id_str) {
        Ok(v) => v,
        Err(resp) => return *resp,
    };
    let obj =
        match read_json_object_body(body, 4096, "Restore request body is too large.", None).await {
            Ok(o) => o,
            Err(resp) => return *resp,
        };
    let name = match optional_string_field(&obj, "name", "Library name must be text.") {
        Ok(v) => v,
        Err(resp) => return *resp,
    };
    let handle = match optional_string_field(&obj, "handle", "Library handle must be text.") {
        Ok(v) => v,
        Err(resp) => return *resp,
    };
    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.restore_with_options(id, RestoreOptions { name, handle })
    };
    match result {
        Ok(lib_state) => json_response(
            StatusCode::OK,
            serde_json::to_value(lib_state).unwrap_or(Value::Null),
        ),
        Err(err) => map_library_error("Restore snapshot failed", err),
    }
}

async fn post_archive_ws(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(handle): Path<String>,
    body: Body,
) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }
    let obj =
        match read_json_object_body(body, 4096, "Archive request body is too large.", None).await {
            Ok(o) => o,
            Err(resp) => return *resp,
        };
    let version = match optional_string_field(&obj, "version", "version must be text.") {
        Ok(v) => v,
        Err(resp) => return *resp,
    };
    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.archive_workspace(&handle, version.as_deref())
    };
    match result {
        Ok(lib_state) => json_response(
            StatusCode::OK,
            serde_json::to_value(lib_state).unwrap_or(Value::Null),
        ),
        Err(err) => map_library_error("Archive workspace failed", err),
    }
}

async fn delete_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id_str): Path<String>,
) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }
    let id = match parse_history_id(&id_str) {
        Ok(v) => v,
        Err(resp) => return *resp,
    };
    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.delete_snapshot(id)
    };
    match result {
        Ok(()) => json_response(StatusCode::OK, json!({ "ok": true })),
        Err(err) => map_library_error("Delete snapshot failed", err),
    }
}

async fn get_staged_plans(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let ws = query
        .get("workspace")
        .map(String::as_str)
        .filter(|s| !s.is_empty());
    let result = {
        let guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.list_staged_plans(ws)
    };
    match result {
        Ok(plans) => json_response(StatusCode::OK, json!({ "plans": plans })),
        Err(err) => map_library_error("List staged plans failed", err),
    }
}

async fn get_staged_plan_detail(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let result = {
        let guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.get_staged_plan(&id)
    };
    match result {
        Ok(plan) => json_response(StatusCode::OK, json!({ "plan": plan })),
        Err(err) => map_library_error("Get staged plan failed", err),
    }
}

async fn delete_staged_plan_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }
    let result = {
        let mut guard = match state.library.connect() {
            Ok(g) => g,
            Err(err) => return map_library_error("Open library failed", err),
        };
        guard.delete_staged_plan(&id)
    };
    match result {
        Ok(()) => json_response(StatusCode::OK, json!({ "ok": true })),
        Err(err) => map_library_error("Delete staged plan failed", err),
    }
}
