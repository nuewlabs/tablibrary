// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::categories::{NameChoice, accept_names, decline_names, suggest_names};
use crate::model::LibraryError;
use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::get;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::{AppState, json_response, map_library_error, read_json_object_body, verify_token};
use crate::storage::Library;

const MAX_REQUEST_BYTES: usize = 2 * 1024 * 1024;

pub(super) fn routes() -> Router<AppState> {
    Router::new().route("/api/organize/names", get(get_names).post(post_names))
}

/// Runs one library operation and turns its outcome into a response.
fn respond(
    state: &AppState,
    context: &str,
    run: impl FnOnce(&mut Library) -> Result<Value, LibraryError>,
) -> Response {
    match state
        .library
        .connect()
        .and_then(|mut library| run(&mut library))
    {
        Ok(body) => json_response(StatusCode::OK, body),
        Err(err) => map_library_error(context, err),
    }
}

/// Checks the session token and reads a typed JSON body.
async fn authorized_body<T: DeserializeOwned>(
    state: &AppState,
    headers: &HeaderMap,
    body: Body,
) -> Result<T, Box<Response>> {
    verify_token(state, headers)?;
    let obj =
        read_json_object_body(body, MAX_REQUEST_BYTES, "The request is too large.", None).await?;
    serde_json::from_value(Value::Object(obj)).map_err(|err| {
        Box::new(json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": format!("The request is not valid: {err}.") }),
        ))
    })
}

async fn get_names(State(state): State<AppState>) -> Response {
    respond(&state, "Find similar names failed", |library| {
        let doc = library.read()?.data;
        Ok(json!({ "suggestions": suggest_names(&doc, None, &[]) }))
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NamesRequest {
    version: String,
    #[serde(default)]
    accept: Vec<NameChoice>,
    #[serde(default)]
    decline: Vec<NameChoice>,
}

async fn post_names(State(state): State<AppState>, headers: HeaderMap, body: Body) -> Response {
    let request: NamesRequest = match authorized_body(&state, &headers, body).await {
        Ok(request) => request,
        Err(resp) => return *resp,
    };
    respond(&state, "Apply similar names failed", |library| {
        let mut doc = library.read()?.data;
        accept_names(&mut doc, &request.accept)?;
        decline_names(&mut doc, &request.decline)?;
        // Declining changes no page, so it needs no restore point.
        let saved = library.save_with_options(
            &doc,
            &request.version,
            Some("Before merging similar names"),
            !request.accept.is_empty(),
        )?;
        Ok(serde_json::to_value(saved)?)
    })
}
