// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::browsers::{self, BrowserError};
use crate::model::MAX_BODY_BYTES;
use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post, put};
use serde_json::{Value, json};
use std::collections::HashSet;
use url::Url;

use super::{AppState, json_response, read_json_object_body, verify_token};

const MAX_OPEN_URLS: usize = 50;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/browsers", get(get_browsers))
        .route("/api/browser-profiles", put(put_browser_profiles))
        .route("/api/open", post(post_open))
}

fn validate_open_urls(raw_urls: &[Value]) -> Result<Vec<String>, String> {
    if raw_urls.is_empty() || raw_urls.len() > MAX_OPEN_URLS {
        return Err(format!("Provide 1 to {MAX_OPEN_URLS} URLs to open."));
    }
    let mut out = Vec::with_capacity(raw_urls.len());
    let mut seen = HashSet::new();
    for item in raw_urls {
        let raw = item
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Every URL must be a non-empty string.".to_string())?;
        let parsed = Url::parse(raw)
            .map_err(|_| "Only valid http and https URLs can be opened.".to_string())?;
        if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
            return Err("Only http and https URLs can be opened.".to_string());
        }
        let normalized = parsed.to_string();
        if seen.insert(normalized.clone()) {
            out.push(normalized);
        }
    }
    Ok(out)
}

fn build_browsers_payload(config_path: Option<&std::path::Path>) -> Value {
    let configured = config_path
        .map(browsers::load_configured_browser_profiles)
        .unwrap_or_default();
    let mut list = browsers::discover_browsers();
    browsers::merge_configured_profiles(&mut list, &configured);
    let any_denied = list.iter().any(|b| b.permission_denied);
    let mut payload = json!({
        "browsers": list,
        "configuredProfiles": configured,
    });
    if let Some(obj) = payload.as_object_mut() {
        if let Some(path) = config_path {
            obj.insert(
                "configPath".into(),
                Value::String(path.display().to_string()),
            );
        }
        if any_denied && let Ok(exe) = std::env::current_exe() {
            obj.insert(
                "serviceExecutable".into(),
                Value::String(exe.to_string_lossy().to_string()),
            );
        }
    }
    payload
}

async fn get_browsers(State(state): State<AppState>) -> Response {
    let config_path = state.config_path.clone();
    match tokio::task::spawn_blocking(move || build_browsers_payload(config_path.as_deref())).await
    {
        Ok(payload) => json_response(StatusCode::OK, payload),
        Err(_) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": "Failed to inspect installed browsers." }),
        ),
    }
}

async fn put_browser_profiles(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }
    let Some(config_path) = state.config_path.clone() else {
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": "Configuration path is unavailable." }),
        );
    };

    let obj = match read_json_object_body(
        body,
        MAX_BODY_BYTES,
        "The request exceeds 8 MB.",
        Some("Browser profile configuration JSON is required."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };

    let Some(browser_id) = obj
        .get("browserId")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "browserId is required." }),
        );
    };

    let Some(raw_profiles) = obj.get("profiles") else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "profiles must be an array." }),
        );
    };
    let profiles: Vec<browsers::BrowserProfileInfo> =
        match serde_json::from_value(raw_profiles.clone()) {
            Ok(list) => list,
            Err(_) => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "profiles must be a valid array of profile objects." }),
                );
            }
        };

    let result = tokio::task::spawn_blocking(move || {
        browsers::save_configured_browser_profiles(&config_path, &browser_id, &profiles)?;
        Ok::<Value, BrowserError>(build_browsers_payload(Some(&config_path)))
    })
    .await;

    match result {
        Ok(Ok(payload)) => json_response(StatusCode::OK, payload),
        Ok(Err(err)) => browser_error_response(&err),
        Err(_) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": "Failed to save browser profile configuration." }),
        ),
    }
}

async fn post_open(State(state): State<AppState>, headers: HeaderMap, body: Body) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }

    let obj = match read_json_object_body(
        body,
        MAX_BODY_BYTES,
        "The request exceeds 8 MB.",
        Some("Open request JSON is required."),
    )
    .await
    {
        Ok(o) => o,
        Err(resp) => return *resp,
    };

    let raw_urls = match obj.get("urls").and_then(Value::as_array) {
        Some(arr) => arr,
        None => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "urls must be an array of URLs." }),
            );
        }
    };

    let new_window = match obj.get("newWindow") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "newWindow must be a boolean." }),
            );
        }
    };

    let target = match browsers::parse_open_target(obj.get("target")) {
        Ok(t) => t,
        Err(msg) => return json_response(StatusCode::BAD_REQUEST, json!({ "error": msg })),
    };

    let urls = match validate_open_urls(raw_urls) {
        Ok(list) => list,
        Err(msg) => return json_response(StatusCode::BAD_REQUEST, json!({ "error": msg })),
    };

    let count = urls.len();
    let config_path = state.config_path.clone();
    let launch_result = tokio::task::spawn_blocking(move || {
        browsers::launch_urls_with_target(
            &urls,
            new_window,
            target.as_ref(),
            config_path.as_deref(),
        )
    })
    .await;

    match launch_result {
        Ok(Ok(opened_in_new_window)) => json_response(
            StatusCode::OK,
            json!({ "ok": true, "opened": count, "newWindow": opened_in_new_window }),
        ),
        Ok(Err(err)) => browser_error_response(&err),
        Err(_) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": "Failed to run browser launcher task." }),
        ),
    }
}

fn browser_error_response(err: &BrowserError) -> Response {
    let status = match err {
        BrowserError::Invalid(_) => StatusCode::BAD_REQUEST,
        BrowserError::Unsupported(_) => StatusCode::NOT_IMPLEMENTED,
        BrowserError::PermissionDenied(_) => StatusCode::FORBIDDEN,
        BrowserError::Failed(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    json_response(status, json!({ "error": err.to_string() }))
}
