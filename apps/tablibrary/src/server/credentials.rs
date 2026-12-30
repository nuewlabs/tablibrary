// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::broker::is_any_native_host_installed;
use crate::model::LibraryError;
use crate::presence::user_presence_available;
use crate::vault::{CredentialProvider, CredentialStore, EntryKind, ExternalManager};
use axum::Router;
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{delete, get, put};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;

use super::{
    AppState, json_response, map_library_error, optional_string_field, read_json_object_body,
    verify_token,
};

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/credentials/status", get(get_credentials_status))
        .route("/api/credentials/config", put(put_credentials_config))
        .route(
            "/api/credentials/external-links",
            get(get_external_links).post(post_external_link),
        )
        .route(
            "/api/credentials/external-links/{link_id}",
            delete(delete_external_link),
        )
}

pub(super) fn credential_store_for(state: &AppState) -> Result<CredentialStore, Box<Response>> {
    let data_dir = match state.config_path.as_ref().and_then(|cfg| cfg.parent()) {
        Some(parent) => parent.to_path_buf(),
        None => state
            .library
            .path()
            .parent()
            .unwrap_or_else(|| std::path::Path::new("."))
            .to_path_buf(),
    };
    Ok(CredentialStore::new(data_dir).with_session_monitor(Arc::clone(&state.session_monitor)))
}

fn build_credentials_status_payload(store: &CredentialStore) -> Result<Value, LibraryError> {
    let settings = store.load_or_create_settings()?;
    let page_counts = store.public_page_counts()?;
    let page_entries = store.public_page_entries()?;
    Ok(json!({
        "provider": settings.provider,
        "externalManager": settings.external_manager,
        "externalManagerName": settings.external_manager.display_name(),
        "idleLockSeconds": settings.idle_lock_seconds,
        "clipboardClearSeconds": settings.clipboard_clear_after().as_secs(),
        "agentSignInWorkspaces": settings.agent_sign_in_workspaces,
        "breachCheck": settings.breach_check_enabled,
        "vaultInitialized": store.vault_exists(),
        "vaultBackup": store.vault_backup_summary().ok(),
        "totpEnabled": store.has_totp_enabled().unwrap_or(false),
        "touchIdEnabled": store.has_user_presence_unlock().unwrap_or(false),
        "touchIdAvailable": user_presence_available(),
        "quickUnlockExpiresAt": store.quick_unlock_expires_at(),
        "nativeHostInstalled": is_any_native_host_installed(),
        "pageCounts": page_counts,
        "pageEntries": page_entries
    }))
}

pub(super) fn committed_vault_response(store: &CredentialStore, mut payload: Value) -> Value {
    match build_credentials_status_payload(store) {
        Ok(status) => payload["status"] = status,
        Err(err) => {
            eprintln!("Vault committed but credential status could not be refreshed: {err}");
            payload["warning"] =
                json!("Vault change saved, but its status could not be refreshed.");
        }
    }
    payload
}

fn parse_agent_sign_in_workspaces(val: &Value) -> Result<Vec<String>, String> {
    const MAX_IDS: usize = 200;
    let err = || format!("agentSignInWorkspaces must be a list of at most {MAX_IDS} library ids.");
    let items = val
        .as_array()
        .filter(|a| a.len() <= MAX_IDS)
        .ok_or_else(err)?;
    let mut ids: Vec<String> = Vec::with_capacity(items.len());
    for item in items {
        let id = item
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .ok_or_else(err)?;
        if !ids.iter().any(|existing| existing == id) {
            ids.push(id.to_string());
        }
    }
    Ok(ids)
}

async fn get_credentials_status(State(state): State<AppState>) -> Response {
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    match build_credentials_status_payload(&store) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(err) => map_library_error("Credential status failed", err),
    }
}

async fn put_credentials_config(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    let obj = match read_json_object_body(
        body,
        16 * 1024,
        "Credential config body is too large.",
        Some("Credential config JSON is required."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };

    let mut settings = match store.load_or_create_settings() {
        Ok(s) => s,
        Err(err) => return map_library_error("Load credential config failed", err),
    };
    if let Some(val) = obj.get("provider") {
        let parsed: CredentialProvider = match serde_json::from_value(val.clone()) {
            Ok(p) => p,
            Err(_) => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "provider must be 'built-in' or 'external'." }),
                );
            }
        };
        settings.provider = parsed;
    }
    if let Some(val) = obj.get("externalManager") {
        let parsed: ExternalManager = match serde_json::from_value(val.clone()) {
            Ok(m) => m,
            Err(_) => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "externalManager must be 'keepassxc', '1password', 'bitwarden', or 'custom'." }),
                );
            }
        };
        settings.external_manager = parsed;
    }
    if let Some(val) = obj.get("idleLockSeconds") {
        let Some(secs) = val.as_u64() else {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "idleLockSeconds must be an integer between 60 and 3600." }),
            );
        };
        if !(60..=3600).contains(&secs) {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "idleLockSeconds must be between 60 and 3600 seconds." }),
            );
        }
        settings.idle_lock_seconds = secs;
    }
    if let Some(val) = obj.get("clipboardClearSeconds") {
        let range = crate::clipboard::CLEAR_SECONDS_RANGE;
        let Some(secs) = val.as_u64().filter(|s| range.contains(s)) else {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": format!(
                    "clipboardClearSeconds must be an integer between {} and {}.",
                    range.start(),
                    range.end()
                ) }),
            );
        };
        settings.clipboard_clear_seconds = secs;
    }
    if let Some(val) = obj.get("agentSignInWorkspaces") {
        match parse_agent_sign_in_workspaces(val) {
            Ok(ids) => settings.agent_sign_in_workspaces = ids,
            Err(msg) => return json_response(StatusCode::BAD_REQUEST, json!({ "error": msg })),
        }
    }
    if let Some(val) = obj.get("breachCheck") {
        let Some(enabled) = val.as_bool() else {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "breachCheck must be true or false." }),
            );
        };
        settings.breach_check_enabled = enabled;
    }

    if let Err(err) = store.save_settings(&settings) {
        return map_library_error("Save credential config failed", err);
    }
    match build_credentials_status_payload(&store) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(err) => map_library_error("Credential status failed", err),
    }
}

async fn get_external_links(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    let page_id = query
        .get("pageId")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match store.list_external_links(page_id) {
        Ok(links) => json_response(StatusCode::OK, json!({ "links": links })),
        Err(err) => map_library_error("List external links failed", err),
    }
}

async fn post_external_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    let obj = match read_json_object_body(
        body,
        16 * 1024,
        "External link body is too large.",
        Some("External link JSON is required."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };

    let page_id = match obj.get("pageId").and_then(Value::as_str) {
        Some(s) => s,
        None => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "pageId is required." }),
            );
        }
    };
    let label = match obj.get("label").and_then(Value::as_str) {
        Some(s) => s,
        None => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "label is required." }),
            );
        }
    };
    let kind: EntryKind = match obj.get("kind") {
        None | Some(Value::Null) => EntryKind::Login,
        Some(v) => match serde_json::from_value(v.clone()) {
            Ok(k) => k,
            Err(_) => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "kind must be 'login', 'sso', 'sensitive-note', 'api-token', or 'ssh-key'." }),
                );
            }
        },
    };
    let settings = match store.load_or_create_settings() {
        Ok(s) => s,
        Err(err) => return map_library_error("Load credential config failed", err),
    };
    let manager: ExternalManager = match obj.get("manager") {
        None | Some(Value::Null) => settings.external_manager,
        Some(v) => match serde_json::from_value(v.clone()) {
            Ok(m) => m,
            Err(_) => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "Invalid external manager." }),
                );
            }
        },
    };
    let login_url = match optional_string_field(&obj, "loginUrl", "loginUrl must be text.") {
        Ok(v) => v,
        Err(resp) => return *resp,
    };
    let manager_item_uri =
        match optional_string_field(&obj, "managerItemUri", "managerItemUri must be text.") {
            Ok(v) => v,
            Err(resp) => return *resp,
        };
    let preferred = obj
        .get("preferred")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    match store.add_external_link(
        page_id,
        kind,
        manager,
        label,
        login_url.as_deref(),
        manager_item_uri.as_deref(),
        preferred,
    ) {
        Ok(link) => match build_credentials_status_payload(&store) {
            Ok(status) => json_response(
                StatusCode::CREATED,
                json!({ "link": link, "status": status }),
            ),
            Err(err) => map_library_error("Credential status failed", err),
        },
        Err(err) => map_library_error("Create external link failed", err),
    }
}

async fn delete_external_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(link_id): Path<String>,
) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    match store.remove_external_link(&link_id) {
        Ok(()) => match build_credentials_status_payload(&store) {
            Ok(status) => json_response(StatusCode::OK, json!({ "ok": true, "status": status })),
            Err(err) => map_library_error("Credential status failed", err),
        },
        Err(err) => map_library_error("Delete external link failed", err),
    }
}
