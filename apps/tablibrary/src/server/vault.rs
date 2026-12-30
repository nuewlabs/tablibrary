// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::model::LibraryError;
use crate::paths::AppConfig;
use crate::presence::{PRESENCE_NAME, request_user_presence, user_presence_available};
use crate::storage::now_iso_utc;
use crate::vault::{
    BreachQuery, CredentialStore, EntryUpsert, ExportFormat, GeneratorPolicy, KdfParams,
    MAX_IMPORT_CSV_BYTES, PwnedPasswordsApi, VaultSession, generate_secret,
    generate_totp_secret_b32, hash_token_sha256, mint_ephemeral_token, password_health,
    qr_svg_path, totp_otpauth_uri, validate_kit_passphrase,
};
use axum::Router;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::Response;
use axum::routing::post;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::time::Duration;
use subtle::ConstantTimeEq;
use tokio::time::MissedTickBehavior;
use zeroize::Zeroizing;

use super::credentials::{committed_vault_response, credential_store_for};
use super::{
    AppState, VaultWebSession, db_error_response, json_response, map_library_error,
    read_json_object_body, verify_token,
};

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/vault/status", post(post_vault_status))
        .route("/api/vault/init", post(post_vault_init))
        .route("/api/vault/unlock", post(post_vault_unlock))
        .route("/api/vault/lock", post(post_vault_lock))
        .route("/api/vault/backup", post(post_vault_backup))
        .route("/api/vault/generate", post(post_vault_generate))
        .route("/api/vault/entries/list", post(post_vault_entries_list))
        .route(
            "/api/vault/entries/{entry_id}/reveal",
            post(post_vault_entry_reveal),
        )
        .route("/api/vault/entries/upsert", post(post_vault_entry_upsert))
        .route("/api/vault/health", post(post_vault_health))
        .route("/api/vault/breach-check", post(post_vault_breach_check))
        .route("/api/vault/import/{step}", post(post_vault_import))
        .route("/api/vault/export", post(post_vault_export))
        .route("/api/vault/emergency-kit", post(post_vault_emergency_kit))
        .route("/api/vault/clipboard/copy", post(post_vault_clipboard_copy))
        .route(
            "/api/vault/entries/{entry_id}/delete",
            post(post_vault_entry_delete),
        )
        .route(
            "/api/vault/entries/{entry_id}/password-history",
            post(post_vault_password_history),
        )
        .route(
            "/api/vault/agent-sign-ins/list",
            post(post_vault_agent_sign_ins),
        )
        .route("/api/vault/deleted/list", post(post_vault_deleted_list))
        .route(
            "/api/vault/deleted/{deleted_id}/restore",
            post(post_vault_deleted_restore),
        )
        .route(
            "/api/vault/deleted/{deleted_id}/purge",
            post(post_vault_deleted_purge),
        )
        .route("/api/vault/bindings/bind", post(post_vault_bind_page))
        .route("/api/vault/bindings/unbind", post(post_vault_unbind_page))
        .route("/api/vault/totp/begin", post(post_vault_totp_begin))
        .route("/api/vault/totp/enable", post(post_vault_totp_enable))
        .route("/api/vault/totp/disable", post(post_vault_totp_disable))
        .route("/api/vault/touchid/enable", post(post_vault_touchid_enable))
        .route(
            "/api/vault/touchid/disable",
            post(post_vault_touchid_disable),
        )
}

fn verify_vault_request_headers(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(), Box<Response>> {
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let ok_origin = origin == format!("http://127.0.0.1:{}", state.port)
        || origin == format!("http://localhost:{}", state.port);
    if !ok_origin {
        return Err(Box::new(json_response(
            StatusCode::FORBIDDEN,
            json!({ "error": "Vault requests require a matching loopback Origin header." }),
        )));
    }
    if let Some(sfs) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok())
        && sfs != "same-origin"
    {
        return Err(Box::new(json_response(
            StatusCode::FORBIDDEN,
            json!({ "error": "Vault requests require Sec-Fetch-Site: same-origin." }),
        )));
    }
    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !ct.to_ascii_lowercase().starts_with("application/json") {
        return Err(Box::new(json_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            json!({ "error": "Vault requests require Content-Type: application/json." }),
        )));
    }
    Ok(())
}

fn with_unlocked_vault_session<T, F>(
    state: &AppState,
    headers: &HeaderMap,
    f: F,
) -> Result<T, Box<Response>>
where
    F: FnOnce(&mut VaultSession) -> Result<T, LibraryError>,
{
    verify_vault_request_headers(state, headers)?;
    let provided = headers
        .get("x-vault-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if provided.is_empty() {
        return Err(Box::new(json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "error": "Vault is locked. Unlock to continue." }),
        )));
    }
    let provided_hash = hash_token_sha256(provided);
    let mut guard = state
        .vault_session
        .lock()
        .map_err(|_| Box::new(db_error_response()))?;
    let Some(ref mut active) = *guard else {
        return Err(Box::new(json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "error": "Vault is locked. Unlock to continue." }),
        )));
    };
    if active.session.is_locked() {
        *guard = None;
        return Err(Box::new(json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "error": "Vault session timed out and locked automatically." }),
        )));
    }
    if !bool::from(active.token_hash.ct_eq(&provided_hash)) {
        return Err(Box::new(json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "error": "Invalid vault session token." }),
        )));
    }
    match f(&mut active.session) {
        Ok(value) => Ok(value),
        Err(err) if active.session.is_locked() => {
            *guard = None;
            Err(Box::new(json_response(
                StatusCode::UNAUTHORIZED,
                json!({ "error": err.to_string() }),
            )))
        }
        Err(err) => Err(Box::new(map_library_error("Vault operation failed", err))),
    }
}

fn matches_vault_token(headers: &HeaderMap, session: &VaultWebSession) -> bool {
    headers
        .get("x-vault-token")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|token| bool::from(session.token_hash.ct_eq(&hash_token_sha256(token))))
}

async fn post_vault_status(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(resp) = verify_vault_request_headers(&state, &headers) {
        return *resp;
    }
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    let settings = match store.load_or_create_settings() {
        Ok(s) => s,
        Err(err) => return map_library_error("Vault settings failed", err),
    };
    let unlocked = {
        let Ok(mut guard) = state.vault_session.lock() else {
            return db_error_response();
        };
        match guard.as_mut().filter(|s| matches_vault_token(&headers, s)) {
            Some(active) => match store.session_is_current(&mut active.session) {
                Ok(true) => true,
                Ok(false) => {
                    *guard = None;
                    false
                }
                Err(err) => return map_library_error("Vault status failed", err),
            },
            None => false,
        }
    };
    json_response(
        StatusCode::OK,
        json!({
            "initialized": store.vault_exists(),
            "unlocked": unlocked,
            "totpEnabled": store.has_totp_enabled().unwrap_or(false),
            "touchIdEnabled": store.has_user_presence_unlock().unwrap_or(false),
            "quickUnlockExpiresAt": store.quick_unlock_expires_at(),
            "idleLockSeconds": settings.idle_lock_seconds
        }),
    )
}

async fn post_vault_init(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = verify_vault_request_headers(&state, &headers) {
        return *resp;
    }
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    let obj = match read_json_object_body(
        body,
        8192,
        "Vault init body is too large.",
        Some("Passphrase JSON is required."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };
    let passphrase = obj.get("passphrase").and_then(Value::as_str).unwrap_or("");
    let (token, token_hash) = match mint_ephemeral_token() {
        Ok(pair) => pair,
        Err(err) => return map_library_error("Token generation failed", err),
    };
    let recovery_key = {
        let Ok(mut guard) = state.vault_session.lock() else {
            return db_error_response();
        };
        let (recovery_key, session) = match store.init_vault(passphrase, KdfParams::default()) {
            Ok(pair) => pair,
            Err(err) => return map_library_error("Vault initialization failed", err),
        };
        *guard = Some(VaultWebSession {
            token_hash,
            session,
        });
        recovery_key
    };
    json_response(
        StatusCode::CREATED,
        committed_vault_response(
            &store,
            json!({ "vaultToken": token, "recoveryKey": recovery_key, "unlocked": true }),
        ),
    )
}

async fn post_vault_unlock(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = verify_vault_request_headers(&state, &headers) {
        return *resp;
    }
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    let obj = match read_json_object_body(
        body,
        8192,
        "Vault unlock body is too large.",
        Some("Unlock credentials JSON is required."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };
    let session = if obj.get("quickUnlock").and_then(Value::as_bool) == Some(true) {
        tokio::task::block_in_place(|| {
            store.unlock_with_quick_unlock(|| request_user_presence(TOUCH_ID_UNLOCK_REASON))
        })
    } else if let Some(recovery_key) = obj
        .get("recoveryKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        store.unlock_with_recovery_key(recovery_key)
    } else {
        let passphrase = obj.get("passphrase").and_then(Value::as_str).unwrap_or("");
        let totp_code = obj
            .get("totpCode")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let use_presence =
            totp_code.is_none() && obj.get("userPresence").and_then(Value::as_bool) == Some(true);
        if use_presence {
            tokio::task::block_in_place(|| {
                store.unlock_with_passphrase_and_presence(passphrase, || {
                    request_user_presence(TOUCH_ID_UNLOCK_REASON)
                })
            })
        } else {
            store.unlock_with_passphrase(passphrase, totp_code)
        }
    };
    let session = match session {
        Ok(s) => s,
        Err(err) => return map_library_error("Vault unlock failed", err),
    };
    let (token, token_hash) = match mint_ephemeral_token() {
        Ok(pair) => pair,
        Err(err) => return map_library_error("Token generation failed", err),
    };
    if let Ok(mut guard) = state.vault_session.lock() {
        *guard = Some(VaultWebSession {
            token_hash,
            session,
        });
    }
    let settings = store.load_or_create_settings().ok();
    json_response(
        StatusCode::OK,
        json!({
            "vaultToken": token,
            "unlocked": true,
            "idleLockSeconds": settings.map(|s| s.idle_lock_seconds).unwrap_or(300)
        }),
    )
}

async fn post_vault_lock(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(resp) = verify_vault_request_headers(&state, &headers) {
        return *resp;
    }
    let has_valid_library_token =
        headers.contains_key("x-library-token") && verify_token(&state, &headers).is_ok();
    let Ok(mut guard) = state.vault_session.lock() else {
        return db_error_response();
    };
    let has_valid_vault_token = guard
        .as_ref()
        .is_some_and(|s| matches_vault_token(&headers, s));
    if !has_valid_vault_token && !has_valid_library_token {
        return json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "error": "Authentication required to lock vault." }),
        );
    }
    if let Some(mut active) = guard.take() {
        active.session.lock();
    }
    json_response(StatusCode::OK, json!({ "locked": true }))
}

fn backup_retention(state: &AppState) -> usize {
    state
        .config_path
        .as_deref()
        .map(AppConfig::load)
        .unwrap_or_default()
        .backup_retention()
}

/// Checks hourly, so a computer that was asleep or off catches up soon after
/// it returns.
pub(super) async fn back_up_vault_daily(state: AppState) {
    let mut hourly = tokio::time::interval(Duration::from_secs(3_600));
    hourly.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        hourly.tick().await;
        let state = state.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let Ok(store) = credential_store_for(&state) else {
                return;
            };
            if let Err(err) = store.back_up_vault_if_due(backup_retention(&state)) {
                eprintln!("tablibrary: automatic vault backup failed: {err}");
            }
        })
        .await;
    }
}

/// The copy stays encrypted, so backing up works while the vault is locked.
async fn post_vault_backup(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(resp) = verify_vault_request_headers(&state, &headers) {
        return *resp;
    }
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    if !store.vault_exists() {
        return json_response(
            StatusCode::NOT_FOUND,
            json!({ "error": "There is no Local Vault to back up yet." }),
        );
    }
    match store.create_rotated_vault_backup(backup_retention(&state)) {
        Ok(_) => json_response(
            StatusCode::OK,
            committed_vault_response(&store, json!({ "backedUp": true })),
        ),
        Err(err) => map_library_error("Vault backup failed", err),
    }
}

async fn post_vault_generate(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let policy =
        match read_json_object_body(body, 2048, "Generator policy is too large.", None).await {
            Ok(obj) => {
                serde_json::from_value::<GeneratorPolicy>(Value::Object(obj)).unwrap_or_default()
            }
            Err(_) => GeneratorPolicy::default(),
        };
    match with_unlocked_vault_session(&state, &headers, |_| generate_secret(&policy)) {
        Ok(generated) => json_response(StatusCode::OK, json!({ "generated": generated })),
        Err(resp) => *resp,
    }
}

async fn post_vault_entries_list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    let settings = match store.load_or_create_settings() {
        Ok(s) => s,
        Err(err) => return map_library_error("Vault settings failed", err),
    };
    match with_unlocked_vault_session(&state, &headers, |session| {
        let (entries, bindings) = store.list_entries_and_bindings(session)?;
        let summaries: Vec<Value> = entries
            .into_iter()
            .map(|e| {
                let linked_pages: Vec<String> = bindings
                    .iter()
                    .filter(|b| {
                        b.library_instance_id == settings.library_instance_id && b.entry_id == e.id
                    })
                    .map(|b| b.page_id.clone())
                    .collect();
                let preferred_pages: Vec<String> = bindings
                    .iter()
                    .filter(|b| {
                        b.library_instance_id == settings.library_instance_id
                            && b.entry_id == e.id
                            && b.preferred
                    })
                    .map(|b| b.page_id.clone())
                    .collect();
                // Zero passwords or sensitive-note bodies in list responses.
                json!({
                    "id": e.id,
                    "kind": e.kind,
                    "label": e.label,
                    "username": e.username,
                    "hasPassword": e.password.as_ref().is_some_and(|p| !p.is_empty()),
                    "hasTotp": e.totp.is_some(),
                    "hasSecret": e.secret.is_some(),
                    "loginUrl": e.login_url,
                    "approvedOrigins": e.approved_origins,
                    "matchPathPrefix": e.match_path_prefix,
                    "tenantHint": e.tenant_hint,
                    "linkedPageIds": linked_pages,
                    "preferredPageIds": preferred_pages,
                    "updatedAt": e.updated_at
                })
            })
            .collect();
        Ok(json!({ "entries": summaries }))
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

async fn post_vault_entry_reveal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(entry_id): Path<String>,
) -> Response {
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    match with_unlocked_vault_session(&state, &headers, |session| {
        let entries = store.list_entries(session)?;
        let entry = entries
            .into_iter()
            .find(|e| e.id == entry_id)
            .ok_or_else(|| LibraryError::NotFound(format!("Entry '{entry_id}' not found.")))?;
        Ok(json!({
            "entry": {
                "id": entry.id,
                "kind": entry.kind,
                "label": entry.label,
                "username": entry.username,
                "password": entry.password,
                "secureNote": entry.secure_note,
                "totp": entry.totp,
                "secret": entry.secret,
                "loginUrl": entry.login_url,
                "approvedOrigins": entry.approved_origins,
                "matchPathPrefix": entry.match_path_prefix,
                "tenantHint": entry.tenant_hint,
                "previousPasswordCount": entry.previous_passwords.len(),
                "updatedAt": entry.updated_at
            }
        }))
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

async fn post_vault_health(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    match with_unlocked_vault_session(&state, &headers, |session| {
        let entries = store.list_entries(session)?;
        Ok(json!({ "entries": password_health(&entries) }))
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

/// Checks login passwords against Have I Been Pwned. Only five-character
/// SHA-1 prefixes are sent; the lookup runs after the session lock is
/// released so other vault requests are not held up by the network.
async fn post_vault_breach_check(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    let query = match with_unlocked_vault_session(&state, &headers, |session| {
        Ok(BreachQuery::new(&store.list_entries(session)?))
    }) {
        Ok(q) => q,
        Err(resp) => return *resp,
    };
    match store.load_or_create_settings() {
        Ok(settings) if settings.breach_check_enabled => {}
        Ok(_) => {
            return json_response(
                StatusCode::FORBIDDEN,
                json!({ "error": "Turn on the breach check in Vault settings first." }),
            );
        }
        Err(err) => return map_library_error("Load credential config failed", err),
    }
    if query.login_count() == 0 {
        return json_response(StatusCode::OK, json!({ "entries": [] }));
    }
    let result = tokio::task::spawn_blocking(move || query.run(&PwnedPasswordsApi::new())).await;
    match result {
        Ok(Ok(findings)) => json_response(StatusCode::OK, json!({ "entries": findings })),
        Ok(Err(msg)) => json_response(StatusCode::BAD_GATEWAY, json!({ "error": msg })),
        Err(err) => {
            eprintln!("Breach check task failed: {err}");
            db_error_response()
        }
    }
}

async fn post_vault_clipboard_copy(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = verify_vault_request_headers(&state, &headers) {
        return *resp;
    }
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    let request = match read_json_object_body(
        body,
        256 * 1024,
        "Copy request is too large.",
        Some("Copy request JSON is required."),
    )
    .await
    {
        Ok(o) => Value::Object(o),
        Err(resp) => return *resp,
    };
    match with_unlocked_vault_session(&state, &headers, |session| {
        crate::clipboard::copy_vault_secret(&store, session, &request)
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

async fn post_vault_entry_upsert(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = verify_vault_request_headers(&state, &headers) {
        return *resp;
    }
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    let obj = match read_json_object_body(
        body,
        256 * 1024,
        "Vault entry payload is too large.",
        Some("Vault entry JSON is required."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };
    let Some(entry_val) = obj.get("entry") else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "entry object is required." }),
        );
    };
    let entry: EntryUpsert = match serde_json::from_value(entry_val.clone()) {
        Ok(e) => e,
        Err(err) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": format!("Invalid vault entry: {err}") }),
            );
        }
    };
    let bind_page_id = obj
        .get("bindPageId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let preferred = obj
        .get("preferred")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    match with_unlocked_vault_session(&state, &headers, |session| {
        let saved = store.upsert_entry_with_binding(
            session,
            entry,
            bind_page_id.as_deref().map(|id| (id, preferred)),
        )?;
        Ok(committed_vault_response(
            &store,
            json!({
                "entry": {
                    "id": saved.id,
                    "kind": saved.kind,
                    "label": saved.label,
                    "approvedOrigins": saved.approved_origins,
                    "matchPathPrefix": saved.match_path_prefix
                }
            }),
        ))
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

async fn post_vault_import(
    State(state): State<AppState>,
    Path(step): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = verify_vault_request_headers(&state, &headers) {
        return *resp;
    }
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    let obj = match read_json_object_body(
        body,
        MAX_IMPORT_CSV_BYTES * 2,
        "The CSV file is too large to import.",
        Some("Import JSON is required."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };
    let Some(csv) = obj.get("csv").and_then(Value::as_str) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "csv text is required." }),
        );
    };
    if csv.len() > MAX_IMPORT_CSV_BYTES {
        return json_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            json!({ "error": "The CSV file is too large to import." }),
        );
    }
    let links: HashMap<usize, Option<String>> = obj
        .get("rows")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|r| {
                    let line = usize::try_from(r.get("line")?.as_u64()?).ok()?;
                    let page = r
                        .get("bindPageId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                        .map(str::to_owned);
                    Some((line, page))
                })
                .collect()
        })
        .unwrap_or_default();
    match with_unlocked_vault_session(&state, &headers, |session| match step.as_str() {
        "preview" => store.preview_login_import(session, csv),
        "commit" => {
            let result = store.commit_login_import(session, csv, &links)?;
            Ok(committed_vault_response(&store, result))
        }
        _ => Err(LibraryError::NotFound("Unknown import step.".into())),
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

/// Exports logins as an unencrypted CSV after a fresh approval: the OS
/// presence prompt where available, otherwise the master passphrase.
async fn post_vault_export(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = verify_vault_request_headers(&state, &headers) {
        return *resp;
    }
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    let obj = match read_json_object_body(
        body,
        16 * 1024,
        "Export request is too large.",
        Some("Export JSON is required."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };
    let format = match ExportFormat::parse(obj.get("format").and_then(Value::as_str).unwrap_or(""))
    {
        Ok(f) => f,
        Err(err) => return map_library_error("Export failed", err),
    };
    if let Err(resp) = approve_vault_release(
        &state,
        &headers,
        &store,
        &obj,
        "export your logins to an unencrypted CSV file",
    ) {
        return *resp;
    }
    let date = now_iso_utc().chars().take(10).collect::<String>();
    match with_unlocked_vault_session(&state, &headers, |session| {
        let export = store.export_logins_csv(session, format, &date)?;
        Ok(json!({
            "filename": export.filename,
            "csv": export.csv.as_str(),
            "exported": export.exported,
            "skipped": export.skipped,
        }))
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

/// Confirms an unlocked session, then asks for a fresh approval: the OS
/// presence prompt where available, otherwise the master passphrase in the
/// request's `passphrase` field. `reason` completes "TabLibrary is trying to".
fn approve_vault_release(
    state: &AppState,
    headers: &HeaderMap,
    store: &CredentialStore,
    obj: &serde_json::Map<String, Value>,
    reason: &str,
) -> Result<(), Box<Response>> {
    // Confirm the session first so a locked vault never shows a prompt.
    with_unlocked_vault_session(state, headers, |_| Ok(()))?;
    let passphrase = obj
        .get("passphrase")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
        .map(|p| Zeroizing::new(p.to_owned()));
    tokio::task::block_in_place(|| match passphrase.as_deref() {
        Some(passphrase) => store.verify_passphrase(passphrase),
        None if user_presence_available() => request_user_presence(reason),
        None => Err(LibraryError::Validation(
            "Enter your vault passphrase to continue.".into(),
        )),
    })
    .map_err(|err| Box::new(map_library_error("Approval failed", err)))
}

/// Builds the emergency kit, an offline HTML file holding every vault entry
/// encrypted under a separate kit passphrase, after a fresh approval.
async fn post_vault_emergency_kit(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = verify_vault_request_headers(&state, &headers) {
        return *resp;
    }
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    let obj = match read_json_object_body(
        body,
        16 * 1024,
        "Emergency kit request is too large.",
        Some("Emergency kit JSON is required."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };
    let kit_passphrase = Zeroizing::new(
        obj.get("kitPassphrase")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
    );
    // Reject a weak kit passphrase before showing the approval prompt.
    if let Err(err) = validate_kit_passphrase(&kit_passphrase) {
        return map_library_error("Emergency kit failed", err);
    }
    if let Err(resp) = approve_vault_release(
        &state,
        &headers,
        &store,
        &obj,
        "create an emergency kit with every vault entry",
    ) {
        return *resp;
    }
    let created_at = now_iso_utc();
    let kit = tokio::task::block_in_place(|| {
        with_unlocked_vault_session(&state, &headers, |session| {
            store.create_emergency_kit(session, &kit_passphrase, &created_at)
        })
    });
    match kit {
        Ok(kit) => json_response(
            StatusCode::OK,
            json!({
                "filename": kit.filename,
                "html": kit.html.as_str(),
                "entries": kit.entries,
                "dataDir": store.data_dir().display().to_string(),
            }),
        ),
        Err(resp) => *resp,
    }
}

async fn post_vault_entry_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(entry_id): Path<String>,
) -> Response {
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    match with_unlocked_vault_session(&state, &headers, |session| {
        let deleted_id = store.delete_entry(session, &entry_id)?;
        Ok(committed_vault_response(
            &store,
            json!({ "deleted": true, "entryId": entry_id, "deletedId": deleted_id }),
        ))
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

async fn post_vault_password_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(entry_id): Path<String>,
) -> Response {
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    match with_unlocked_vault_session(&state, &headers, |session| {
        let entries = store.list_entries(session)?;
        let entry = entries
            .iter()
            .find(|e| e.id == entry_id)
            .ok_or_else(|| LibraryError::NotFound(format!("Entry '{entry_id}' not found.")))?;
        Ok(json!({ "previousPasswords": entry.previous_passwords }))
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

/// The log holds no secrets, so it is readable while the vault is locked.
async fn post_vault_agent_sign_ins(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(resp) = verify_vault_request_headers(&state, &headers) {
        return *resp;
    }
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    match store.agent_sign_in_log() {
        Ok(entries) => json_response(StatusCode::OK, json!({ "signIns": entries })),
        Err(err) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": format!("Could not read the agent sign-in log: {err}") }),
        ),
    }
}

async fn post_vault_deleted_list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    match with_unlocked_vault_session(&state, &headers, |session| {
        // Labels and usernames only: a deleted secret is read by restoring it.
        let deleted: Vec<Value> = store
            .list_deleted_entries(session)?
            .iter()
            .map(|d| {
                json!({
                    "id": d.id,
                    "kind": d.entry.kind,
                    "label": d.entry.label,
                    "username": d.entry.username,
                    "deletedEpoch": d.deleted_epoch,
                    "expiresEpoch": d.expires_epoch()
                })
            })
            .collect();
        Ok(json!({ "deleted": deleted }))
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

async fn post_vault_deleted_restore(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(deleted_id): Path<String>,
) -> Response {
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    match with_unlocked_vault_session(&state, &headers, |session| {
        let entry = store.restore_deleted_entry(session, &deleted_id)?;
        Ok(committed_vault_response(
            &store,
            json!({ "restored": true, "entryId": entry.id }),
        ))
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

async fn post_vault_deleted_purge(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(deleted_id): Path<String>,
) -> Response {
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    match with_unlocked_vault_session(&state, &headers, |session| {
        store.purge_deleted_entry(session, &deleted_id)?;
        Ok(json!({ "purged": true }))
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

async fn post_vault_bind_page(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = verify_vault_request_headers(&state, &headers) {
        return *resp;
    }
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    let obj = match read_json_object_body(
        body,
        4096,
        "Binding payload is too large.",
        Some("Binding JSON is required."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };
    let page_id = obj.get("pageId").and_then(Value::as_str).unwrap_or("");
    let entry_id = obj.get("entryId").and_then(Value::as_str).unwrap_or("");
    let preferred = obj
        .get("preferred")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if page_id.is_empty() || entry_id.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "pageId and entryId are required." }),
        );
    }
    match with_unlocked_vault_session(&state, &headers, |session| {
        let binding = store.bind_entry_to_page(session, page_id, entry_id, preferred)?;
        Ok(committed_vault_response(
            &store,
            json!({ "binding": binding }),
        ))
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

async fn post_vault_unbind_page(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = verify_vault_request_headers(&state, &headers) {
        return *resp;
    }
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    let obj = match read_json_object_body(
        body,
        4096,
        "Unbind payload is too large.",
        Some("Unbind JSON is required."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };
    let page_id = obj.get("pageId").and_then(Value::as_str).unwrap_or("");
    let entry_id = obj.get("entryId").and_then(Value::as_str).unwrap_or("");
    if page_id.is_empty() || entry_id.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "pageId and entryId are required." }),
        );
    }
    match with_unlocked_vault_session(&state, &headers, |session| {
        let removed = store.unbind_entry_from_page(session, page_id, entry_id)?;
        Ok(committed_vault_response(
            &store,
            json!({ "unbound": removed }),
        ))
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

async fn post_vault_totp_begin(State(state): State<AppState>, headers: HeaderMap) -> Response {
    match with_unlocked_vault_session(&state, &headers, |_| {
        let secret = generate_totp_secret_b32()?;
        let uri = totp_otpauth_uri(&secret, "LocalVault");
        let (qr_size, qr_path) = qr_svg_path(&uri)?;
        Ok(json!({
            "secret": secret,
            "otpauthUri": uri,
            "qr": { "size": qr_size, "path": qr_path },
            "digits": 6,
            "period": 30
        }))
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

async fn post_vault_totp_enable(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = verify_vault_request_headers(&state, &headers) {
        return *resp;
    }
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    let obj = match read_json_object_body(
        body,
        4096,
        "TOTP setup payload is too large.",
        Some("TOTP secret and 6-digit code are required."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };
    let secret = obj.get("secret").and_then(Value::as_str).unwrap_or("");
    let code = obj.get("code").and_then(Value::as_str).unwrap_or("");
    let now_epoch = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    match with_unlocked_vault_session(&state, &headers, |session| {
        store.enable_totp(session, secret, code, now_epoch)?;
        Ok(committed_vault_response(
            &store,
            json!({ "totpEnabled": true }),
        ))
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

async fn post_vault_totp_disable(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    match with_unlocked_vault_session(&state, &headers, |session| {
        store.disable_totp(session)?;
        Ok(committed_vault_response(
            &store,
            json!({ "totpEnabled": false }),
        ))
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

const TOUCH_ID_UNLOCK_REASON: &str = "unlock your TabLibrary Local Vault";

async fn post_vault_touchid_enable(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    // Check the session first so the OS prompt runs without holding the
    // vault-session lock.
    if let Err(resp) = with_unlocked_vault_session(&state, &headers, |_| Ok(json!({}))) {
        return *resp;
    }
    if let Err(err) = tokio::task::block_in_place(|| {
        request_user_presence(&format!(
            "turn on {PRESENCE_NAME} unlock for your TabLibrary Local Vault"
        ))
    }) {
        return map_library_error(&format!("{PRESENCE_NAME} approval failed"), err);
    }
    let result = with_unlocked_vault_session(&state, &headers, |session| {
        store.enable_user_presence_unlock(session, || Ok(()))?;
        Ok(committed_vault_response(
            &store,
            json!({ "touchIdEnabled": true }),
        ))
    });
    match result {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}

async fn post_vault_touchid_disable(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let store = match credential_store_for(&state) {
        Ok(s) => s,
        Err(resp) => return *resp,
    };
    match with_unlocked_vault_session(&state, &headers, |session| {
        store.disable_user_presence_unlock(session)?;
        Ok(committed_vault_response(
            &store,
            json!({ "touchIdEnabled": false }),
        ))
    }) {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(resp) => *resp,
    }
}
