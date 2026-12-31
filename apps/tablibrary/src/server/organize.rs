// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::categories::{NameChoice, accept_names, decline_names, suggest_names};
use crate::mcp::ai_setup;
use crate::model::LibraryError;
use axum::Router;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{delete, get, post};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::{AppState, json_response, map_library_error, read_json_object_body, verify_token};
use crate::document::LibraryDocument;
use crate::organize::{self, Decisions, Progress, Scope, apply_review, build_review, scoped_pages};
use crate::organizer::detect_exact_duplicates;
use crate::paths::{AppPaths, DEFAULT_LIVE_PORT};
use crate::storage::Library;
use crate::storage::runs::Run;

const MAX_REQUEST_BYTES: usize = 2 * 1024 * 1024;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/organize", get(get_status))
        .route("/api/organize/setup", get(get_setup))
        .route("/api/organize/names", get(get_names).post(post_names))
        .route("/api/organize/preview", post(post_preview))
        .route("/api/organize/runs", post(post_run))
        .route("/api/organize/runs/{id}", delete(delete_run))
        .route(
            "/api/organize/runs/{id}/batch",
            get(get_batch).post(post_batch),
        )
        .route("/api/organize/review", post(post_review))
        .route("/api/organize/apply", post(post_apply))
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

async fn get_status(State(state): State<AppState>) -> Response {
    respond(&state, "Read organize runs failed", |library| {
        let (doc, runs) = organize::load_runs(library)?;
        let runs: Vec<Progress> = runs
            .iter()
            .map(|run| organize::progress(&doc, run))
            .collect();
        Ok(json!({ "runs": runs, "client": library.last_ai_client()? }))
    })
}

/// What to paste into an AI app so it reaches this library.
async fn get_setup(State(state): State<AppState>) -> Response {
    respond(&state, "Prepare AI app setup failed", |library| {
        let exe = std::env::current_exe()?;
        let data_dir = state
            .config_path
            .as_deref()
            .and_then(|path| path.parent())
            .filter(|dir| !AppPaths::is_default_data_dir(dir));
        let port = (state.port != DEFAULT_LIVE_PORT).then_some(state.port);
        let setup = ai_setup(&exe, data_dir, port);
        Ok(json!({
            "config": setup.config,
            "claudeCodeCommand": setup.claude_code_command,
            "client": library.last_ai_client()?
        }))
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunRequest {
    workspace_ids: Vec<String>,
    #[serde(default)]
    scope: Scope,
    #[serde(default)]
    note: String,
    /// Discard the run that is open, if any.
    #[serde(default)]
    replace: bool,
}

/// What a run would cover: page counts, what the app finds by itself, and one
/// real page exactly as the AI would see it.
async fn post_preview(State(state): State<AppState>, headers: HeaderMap, body: Body) -> Response {
    let request: RunRequest = match authorized_body(&state, &headers, body).await {
        Ok(request) => request,
        Err(resp) => return *resp,
    };
    respond(&state, "Preview organize run failed", |library| {
        let doc = library.read()?.data;
        let mut pages = 0;
        let mut duplicates = 0;
        let mut sample = None;
        for id in &request.workspace_ids {
            let ws = organize::active_library(&doc, id)?;
            let saved: Vec<_> = doc.workspace_pages(&ws.id).collect();
            duplicates += detect_exact_duplicates(&saved).0.len();
            if ws.keep_out_of_ai {
                continue;
            }
            let scoped = scoped_pages(&doc, &ws.id, request.scope);
            pages += scoped.len();
            // A page with a query string shows best what is left out.
            let best = scoped.iter().find(|page| page.url().contains('?'));
            if let Some(page) = best.or(scoped.first())
                && (sample.is_none() || best.is_some())
            {
                sample = Some(organize::sanitized_page(&doc, page, "p1"));
            }
        }
        Ok(json!({
            "pages": pages,
            "similarNames": suggest_names(&doc, Some(&request.workspace_ids), &[]).len(),
            "exactDuplicates": duplicates,
            "sample": sample
        }))
    })
}

async fn post_run(State(state): State<AppState>, headers: HeaderMap, body: Body) -> Response {
    let request: RunRequest = match authorized_body(&state, &headers, body).await {
        Ok(request) => request,
        Err(resp) => return *resp,
    };
    respond(&state, "Start organize run failed", |library| {
        let run = organize::start_run(
            library,
            Some(&request.workspace_ids),
            request.scope,
            &request.note,
            request.replace,
        )?;
        let doc = library.read()?.data;
        Ok(json!({ "run": organize::progress(&doc, &run) }))
    })
}

async fn delete_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(resp) = verify_token(&state, &headers) {
        return *resp;
    }
    respond(&state, "Discard organize run failed", |library| {
        library.delete_run(&id)?;
        Ok(json!({ "ok": true }))
    })
}

fn batch_response(doc: &LibraryDocument, run: &Run) -> Value {
    let batch = organize::next_batch(doc, run);
    json!({
        "run": organize::progress(doc, run),
        "library": batch.as_ref().map(|batch| batch["library"].clone()),
        "pages": batch
            .as_ref()
            .and_then(|batch| batch["pages"].as_array())
            .map_or(0, Vec::len),
        "prompt": batch.as_ref().map(organize::paste_prompt)
    })
}

async fn get_batch(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    respond(&state, "Read organize batch failed", |library| {
        let (doc, run) = organize::load_run(library, &id)?;
        Ok(batch_response(&doc, &run))
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReplyRequest {
    reply: String,
}

/// Takes a pasted reply through the same checks as the MCP tool.
async fn post_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Body,
) -> Response {
    let request: ReplyRequest = match authorized_body(&state, &headers, body).await {
        Ok(request) => request,
        Err(resp) => return *resp,
    };
    respond(&state, "Check organize reply failed", |library| {
        let (doc, run) = organize::load_run(library, &id)?;
        let answer = organize::parse_reply(&request.reply)?;
        let checked = organize::submit(library, &doc, &run, &answer)?;
        let run = library.run(&id)?;
        let mut out = batch_response(&doc, &run);
        out["result"] = serde_json::to_value(checked)?;
        Ok(out)
    })
}

/// A run to review, or libraries to review without AI.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewRequest {
    #[serde(default)]
    run_id: Option<String>,
    #[serde(default)]
    workspace_ids: Vec<String>,
}

impl ReviewRequest {
    fn load_run(&self, library: &mut Library) -> Result<Option<Run>, LibraryError> {
        self.run_id
            .as_deref()
            .map(|id| organize::load_run(library, id).map(|(_, run)| run))
            .transpose()
    }
}

async fn post_review(State(state): State<AppState>, headers: HeaderMap, body: Body) -> Response {
    let request: ReviewRequest = match authorized_body(&state, &headers, body).await {
        Ok(request) => request,
        Err(resp) => return *resp,
    };
    respond(&state, "Prepare review failed", |library| {
        let run = request.load_run(library)?;
        let doc = library.read()?.data;
        Ok(json!({
            "run": run.as_ref().map(|run| organize::progress(&doc, run)),
            "review": build_review(&doc, run.as_ref(), Some(&request.workspace_ids))
        }))
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApplyRequest {
    #[serde(default)]
    run_id: Option<String>,
    #[serde(default)]
    workspace_ids: Vec<String>,
    decisions: Decisions,
}

/// Saves everything the person chose at once, with one restore point, and
/// finishes the run. Pages edited since are skipped, not overwritten.
async fn post_apply(State(state): State<AppState>, headers: HeaderMap, body: Body) -> Response {
    let request: ApplyRequest = match authorized_body(&state, &headers, body).await {
        Ok(request) => request,
        Err(resp) => return *resp,
    };
    respond(&state, "Apply review failed", |library| {
        let source = ReviewRequest {
            run_id: request.run_id.clone(),
            workspace_ids: request.workspace_ids.clone(),
        };
        let run = source.load_run(library)?;
        let mut attempts = 0;
        let (saved, applied) = loop {
            let current = library.read()?;
            let mut doc = current.data;
            let review = build_review(&doc, run.as_ref(), Some(&source.workspace_ids));
            let applied = apply_review(&mut doc, &review, &request.decisions)?;
            let declined = !request.decisions.decline_names.is_empty();
            if applied.is_empty() && !declined {
                break (library.read()?, applied);
            }
            match library.save_with_options(
                &doc,
                &current.version,
                Some("Before organizing"),
                !applied.is_empty(),
            ) {
                Ok(saved) => break (saved, applied),
                // The library changed meanwhile, so apply to the new version.
                Err(LibraryError::Conflict(_)) if attempts < 3 => attempts += 1,
                Err(err) => return Err(err),
            }
        };
        if let Some(run) = &run {
            match library.delete_run(&run.id) {
                Ok(()) | Err(LibraryError::NotFound(_)) => {}
                Err(err) => return Err(err),
            }
        }
        Ok(json!({ "library": saved, "applied": applied }))
    })
}
