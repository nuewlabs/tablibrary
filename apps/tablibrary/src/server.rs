// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::broker::is_any_native_host_installed;
use crate::browsers;
use crate::model::{
    DEFAULT_CATEGORY, LibraryError, MAX_BODY_BYTES, MAX_TAGS, PINNED_CATEGORY, find_workspace,
    is_pinned_tab, new_page_record, normalize_tags_array, validate_note_markdown,
    validate_site_icons, workspace_groups, workspace_tabs,
};
use crate::presence::{PRESENCE_NAME, request_user_presence, user_presence_available};
use crate::query::{build_url_counts, parse_query, score_tab_with_workspaces};
use crate::storage::{Library, RestoreOptions, StagedPlan, now_iso_utc, set_private_file_perms};
use crate::vault::{
    CredentialEntry, CredentialProvider, CredentialStore, EntryKind, ExternalManager,
    GeneratorPolicy, KdfParams, VaultSession, generate_secret, generate_totp_secret_b32,
    hash_token_sha256, mint_ephemeral_token, qr_svg_path, totp_otpauth_uri,
};
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener as StdTcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use url::Url;

const MAX_OPEN_URLS: usize = 50;

const EMBED_INDEX_HTML: &[u8] = include_bytes!("../index.html");
const EMBED_APP_JS: &[u8] = include_bytes!("../app.js");
const EMBED_QUERY_JS: &[u8] = include_bytes!("../query.js");
const EMBED_NOTES_JS: &[u8] = include_bytes!("../notes.js");
const EMBED_ORGANIZER_JS: &[u8] = include_bytes!("../organizer.js");
const EMBED_PAGE_SIGNALS_JS: &[u8] = include_bytes!("../page-signals.js");
const EMBED_OPEN_TARGETS_JS: &[u8] = include_bytes!("../open-targets.js");
const EMBED_STYLES_CSS: &[u8] = include_bytes!("../styles.css");
const EMBED_MANIFEST: &[u8] = include_bytes!("../manifest.webmanifest");
const EMBED_ICON_SVG: &[u8] = include_bytes!("../icon.svg");

const CSP_HEADER: &str = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub port: u16,
    pub dev_assets_dir: Option<PathBuf>,
    pub runtime_path: Option<PathBuf>,
    pub config_path: Option<PathBuf>,
}

struct VaultWebSession {
    token_hash: [u8; 32],
    session: VaultSession,
}

#[derive(Clone)]
struct AppState {
    library: Arc<Mutex<Library>>,
    port: u16,
    dev_assets_dir: Option<PathBuf>,
    config_path: Option<PathBuf>,
    started: Instant,
    vault_session: Arc<Mutex<Option<VaultWebSession>>>,
}

pub struct ServerHandle {
    port: u16,
    shutdown_tx: Mutex<Option<oneshot::Sender<()>>>,
    thread: Option<JoinHandle<()>>,
    runtime_path: Option<PathBuf>,
}

impl ServerHandle {
    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.shutdown_tx.lock()
            && let Some(tx) = guard.take()
        {
            let _ = tx.send(());
        }
    }

    pub fn join(mut self) {
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
        if let Some(path) = self.runtime_path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

impl Drop for ServerHandle {
    fn drop(&mut self) {
        self.shutdown();
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
        if let Some(path) = self.runtime_path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

pub fn start_server(
    library: Arc<Mutex<Library>>,
    config: ServerConfig,
) -> Result<ServerHandle, LibraryError> {
    let bind_addr = SocketAddr::from((Ipv4Addr::LOCALHOST, config.port));
    let std_listener = StdTcpListener::bind(bind_addr).map_err(|err| {
        LibraryError::Other(format!("Failed to bind 127.0.0.1:{}: {err}", config.port))
    })?;
    std_listener.set_nonblocking(true)?;
    let actual_port = std_listener.local_addr()?.port();

    if let Some(ref runtime_path) = config.runtime_path {
        if let Some(parent) = runtime_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let runtime_doc = json!({
            "pid": std::process::id(),
            "port": actual_port,
            "version": env!("CARGO_PKG_VERSION"),
            "startedAt": now_iso_utc(),
        });
        let _ = fs::write(
            runtime_path,
            serde_json::to_string_pretty(&runtime_doc).unwrap_or_default(),
        );
        let _ = set_private_file_perms(runtime_path);
    }

    let resolved_config_path = config.config_path.or_else(|| {
        library
            .lock()
            .ok()
            .and_then(|lib| lib.path().parent().map(|p| p.join("config.json")))
    });

    let state = AppState {
        library,
        port: actual_port,
        dev_assets_dir: config.dev_assets_dir,
        config_path: resolved_config_path,
        started: Instant::now(),
        vault_session: Arc::new(Mutex::new(None)),
    };
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

    let thread = thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("tokio runtime");
        rt.block_on(async move {
            let listener = TcpListener::from_std(std_listener).expect("tokio listener");
            let app = build_router(state);
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(async {
                    let _ = shutdown_rx.await;
                })
                .await;
        });
    });

    Ok(ServerHandle {
        port: actual_port,
        shutdown_tx: Mutex::new(Some(shutdown_tx)),
        thread: Some(thread),
        runtime_path: config.runtime_path,
    })
}

fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/api/health", get(get_health))
        .route("/api/browsers", get(get_browsers))
        .route("/api/browser-profiles", put(put_browser_profiles))
        .route("/api/open", post(post_open))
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
        .route("/api/vault/status", post(post_vault_status))
        .route("/api/vault/init", post(post_vault_init))
        .route("/api/vault/unlock", post(post_vault_unlock))
        .route("/api/vault/lock", post(post_vault_lock))
        .route("/api/vault/generate", post(post_vault_generate))
        .route("/api/vault/entries/list", post(post_vault_entries_list))
        .route(
            "/api/vault/entries/{entry_id}/reveal",
            post(post_vault_entry_reveal),
        )
        .route("/api/vault/entries/upsert", post(post_vault_entry_upsert))
        .route(
            "/api/vault/entries/{entry_id}/delete",
            post(post_vault_entry_delete),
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
        .route("/api/ws/{handle}/archive", post(post_archive_ws))
        .route("/api/ws/{handle}/plans", get(get_ws_plans))
        .route(
            "/api/ws/{handle}/plans/{plan_id}",
            get(get_ws_plan_detail).delete(delete_ws_plan),
        )
        .route("/", get(get_index))
        .route("/index.html", get(get_index))
        .route("/history", get(get_index))
        .route("/history/", get(get_index))
        .route("/ws/{handle}", get(get_index))
        .route("/ws/{handle}/", get(get_index))
        .route("/ws/{handle}/pinned", get(get_index))
        .route("/ws/{handle}/pinned/", get(get_index))
        .route("/ws/{handle}/review", get(get_index))
        .route("/ws/{handle}/review/", get(get_index))
        .route("/ws/{handle}/duplicates", get(get_index))
        .route("/ws/{handle}/duplicates/", get(get_index))
        .route("/ws/{handle}/organize", get(get_index))
        .route("/ws/{handle}/organize/", get(get_index))
        .route("/ws/{handle}/category/{category}", get(get_index))
        .route("/ws/{handle}/category/{category}/", get(get_index))
        .route("/ws/{handle}/plans/{plan_id}", get(get_index))
        .route("/ws/{handle}/plans/{plan_id}/", get(get_index))
        .route(
            "/app.js",
            get(|State(s): State<AppState>| async move {
                static_response(&s, "app.js", "text/javascript; charset=utf-8", EMBED_APP_JS)
            }),
        )
        .route(
            "/query.js",
            get(|State(s): State<AppState>| async move {
                static_response(
                    &s,
                    "query.js",
                    "text/javascript; charset=utf-8",
                    EMBED_QUERY_JS,
                )
            }),
        )
        .route(
            "/notes.js",
            get(|State(s): State<AppState>| async move {
                static_response(
                    &s,
                    "notes.js",
                    "text/javascript; charset=utf-8",
                    EMBED_NOTES_JS,
                )
            }),
        )
        .route(
            "/organizer.js",
            get(|State(s): State<AppState>| async move {
                static_response(
                    &s,
                    "organizer.js",
                    "text/javascript; charset=utf-8",
                    EMBED_ORGANIZER_JS,
                )
            }),
        )
        .route(
            "/page-signals.js",
            get(|State(s): State<AppState>| async move {
                static_response(
                    &s,
                    "page-signals.js",
                    "text/javascript; charset=utf-8",
                    EMBED_PAGE_SIGNALS_JS,
                )
            }),
        )
        .route(
            "/open-targets.js",
            get(|State(s): State<AppState>| async move {
                static_response(
                    &s,
                    "open-targets.js",
                    "text/javascript; charset=utf-8",
                    EMBED_OPEN_TARGETS_JS,
                )
            }),
        )
        .route(
            "/styles.css",
            get(|State(s): State<AppState>| async move {
                static_response(
                    &s,
                    "styles.css",
                    "text/css; charset=utf-8",
                    EMBED_STYLES_CSS,
                )
            }),
        )
        .route(
            "/manifest.webmanifest",
            get(|State(s): State<AppState>| async move {
                static_response(
                    &s,
                    "manifest.webmanifest",
                    "application/manifest+json; charset=utf-8",
                    EMBED_MANIFEST,
                )
            }),
        )
        .route(
            "/icon.svg",
            get(|State(s): State<AppState>| async move {
                static_response(
                    &s,
                    "icon.svg",
                    "image/svg+xml; charset=utf-8",
                    EMBED_ICON_SVG,
                )
            }),
        )
        .fallback(not_found)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            security_middleware,
        ))
        .with_state(state)
}

async fn security_middleware(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let origin = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    let allowed_1 = format!("127.0.0.1:{}", state.port);
    let allowed_2 = format!("localhost:{}", state.port);

    let valid_host = host
        .as_deref()
        .is_some_and(|h| h == allowed_1 || h == allowed_2);
    let valid_origin = match (&host, &origin) {
        (Some(h), Some(o)) => o == &format!("http://{h}"),
        (_, None) => true,
        _ => false,
    };

    if !valid_host || !valid_origin {
        let mut resp = json_response(
            StatusCode::FORBIDDEN,
            json!({ "error": "This app is available on loopback only." }),
        );
        apply_security_headers(resp.headers_mut());
        return resp;
    }

    let mut resp = next.run(request).await;
    apply_security_headers(resp.headers_mut());
    resp
}

fn apply_security_headers(headers: &mut HeaderMap) {
    for (name, val) in [
        (header::CACHE_CONTROL, "no-store"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::CONTENT_SECURITY_POLICY, CSP_HEADER),
    ] {
        headers.insert(name, HeaderValue::from_static(val));
    }
}

fn json_response(status: StatusCode, body: Value) -> Response {
    let bytes = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn static_response(state: &AppState, filename: &str, mime: &str, embedded: &[u8]) -> Response {
    let bytes = match state.dev_assets_dir {
        Some(ref dir) => match fs::read(dir.join(filename)) {
            Ok(disk_bytes) => disk_bytes,
            Err(err) => {
                eprintln!("Failed reading dev asset {filename}: {err}");
                return json_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "error": "Unable to read static asset." }),
                );
            }
        },
        None => embedded.to_vec(),
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn get_health(State(state): State<AppState>) -> Response {
    json_response(
        StatusCode::OK,
        json!({
            "ok": true,
            "version": env!("CARGO_PKG_VERSION"),
            "pid": std::process::id(),
            "uptimeSeconds": state.started.elapsed().as_secs()
        }),
    )
}

async fn get_library(State(state): State<AppState>) -> Response {
    let result = {
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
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
    let result = match state.library.lock() {
        Ok(guard) => guard.site_icons(),
        Err(_) => return db_error_response(),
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
    let result = match state.library.lock() {
        Ok(mut guard) => guard.save_site_icons(&icons),
        Err(_) => return db_error_response(),
    };
    match result {
        Ok(saved) => json_response(StatusCode::OK, json!({ "saved": saved })),
        Err(err) => map_library_error("Site icon save failed", err),
    }
}

fn db_error_response() -> Response {
    json_response(
        StatusCode::INTERNAL_SERVER_ERROR,
        json!({ "error": "Unable to access the library database. Check the server log." }),
    )
}

fn map_library_error(context: &str, err: LibraryError) -> Response {
    match err {
        LibraryError::Conflict(msg) => json_response(StatusCode::CONFLICT, json!({ "error": msg })),
        LibraryError::ArchiveConflict(payload) => json_response(StatusCode::CONFLICT, payload),
        LibraryError::Validation(msg) => {
            json_response(StatusCode::BAD_REQUEST, json!({ "error": msg }))
        }
        LibraryError::NotFound(msg) => {
            json_response(StatusCode::NOT_FOUND, json!({ "error": msg }))
        }
        other => {
            eprintln!("{context}: {other}");
            db_error_response()
        }
    }
}

fn verify_token(state: &AppState, headers: &HeaderMap) -> Result<(), Box<Response>> {
    let received_token = headers
        .get("x-library-token")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let expected_token = state
        .library
        .lock()
        .map(|g| g.token().to_string())
        .map_err(|_| Box::new(db_error_response()))?;
    if !token_matches(received_token.as_deref(), &expected_token) {
        return Err(Box::new(json_response(
            StatusCode::FORBIDDEN,
            json!({ "error": "Invalid local request." }),
        )));
    }
    Ok(())
}

fn parse_history_id(raw: &str) -> Result<i64, Box<Response>> {
    raw.parse::<i64>().ok().filter(|&id| id > 0).ok_or_else(|| {
        Box::new(json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "Invalid snapshot ID." }),
        ))
    })
}

fn json_attachment_response(filename: &str, doc: &Value) -> Response {
    let mut bytes = serde_json::to_vec_pretty(doc).unwrap_or_else(|_| b"{}".to_vec());
    bytes.push(b'\n');
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{filename}\""),
        )
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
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
        Ok::<Value, (StatusCode, String)>(build_browsers_payload(Some(&config_path)))
    })
    .await;

    match result {
        Ok(Ok(payload)) => json_response(StatusCode::OK, payload),
        Ok(Err((code, msg))) => json_response(code, json!({ "error": msg })),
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
        Ok(Err((code, msg))) => json_response(code, json!({ "error": msg })),
        Err(_) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": "Failed to run browser launcher task." }),
        ),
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
    let data = match obj.get("data") {
        Some(d) => d,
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
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
        };
        guard.save_with_options(data, version, snapshot_label, !skip_snapshot)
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
        let guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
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
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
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
        let guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
        };
        guard.get_snapshot_document(id)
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

fn optional_string_field(
    obj: &serde_json::Map<String, Value>,
    key: &str,
    err_msg: &str,
) -> Result<Option<String>, Box<Response>> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(Box::new(json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": err_msg }),
        ))),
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
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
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
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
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
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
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
        let guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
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
        let guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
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
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
        };
        guard.delete_staged_plan(&id)
    };
    match result {
        Ok(()) => json_response(StatusCode::OK, json!({ "ok": true })),
        Err(err) => map_library_error("Delete staged plan failed", err),
    }
}

async fn get_ws_list(State(state): State<AppState>) -> Response {
    let result = {
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
        };
        guard.read()
    };
    let lib_state = match result {
        Ok(s) => s,
        Err(err) => return map_library_error("List workspaces failed", err),
    };
    let tabs = lib_state.data["tabs"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let workspaces = lib_state.data["workspaces"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let list: Vec<Value> = workspaces
        .into_iter()
        .map(|ws| {
            let id = ws.get("id").and_then(Value::as_str).unwrap_or("");
            let ws_tabs: Vec<&Value> = tabs
                .iter()
                .filter(|t| t.get("workspaceId").and_then(Value::as_str) == Some(id))
                .collect();
            let mut cats: Vec<String> = ws_tabs
                .iter()
                .filter_map(|t| {
                    t.get("category")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            cats.sort();
            let mut obj = serde_json::Map::new();
            obj.insert("id".into(), Value::String(id.to_string()));
            obj.insert(
                "name".into(),
                ws.get("name").cloned().unwrap_or(Value::Null),
            );
            if let Some(c) = ws.get("color").filter(|v| !v.is_null()) {
                obj.insert("color".into(), c.clone());
            }
            obj.insert(
                "archived".into(),
                Value::Bool(ws.get("archived").and_then(Value::as_bool).unwrap_or(false)),
            );
            obj.insert("pageCount".into(), json!(ws_tabs.len()));
            obj.insert("categories".into(), json!(cats));
            obj.insert("url".into(), json!(format!("/ws/{id}")));
            Value::Object(obj)
        })
        .collect();
    json_response(StatusCode::OK, json!({ "workspaces": list }))
}

async fn get_ws_detail(State(state): State<AppState>, Path(handle): Path<String>) -> Response {
    let result = {
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
        };
        guard.read()
    };
    let lib_state = match result {
        Ok(s) => s,
        Err(err) => return map_library_error("Get workspace failed", err),
    };
    let ws = match find_workspace(&lib_state.data, &handle) {
        Ok(w) => w.clone(),
        Err(err) => return map_library_error("Get workspace failed", err),
    };
    let ws_id = ws["id"].as_str().unwrap_or("");
    let tabs = workspace_tabs(&lib_state.data, ws_id);
    let groups = workspace_groups(&lib_state.data, &tabs);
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
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
        };
        guard.read()
    };
    let lib_state = match result {
        Ok(s) => s,
        Err(err) => return map_library_error("Get workspace pages failed", err),
    };
    let ws = match find_workspace(&lib_state.data, &handle) {
        Ok(w) => w,
        Err(err) => return map_library_error("Get workspace pages failed", err),
    };
    let ws_id = ws["id"].as_str().unwrap_or("");
    let ws_names: HashMap<String, String> = lib_state.data["workspaces"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|w| {
                    Some((
                        w.get("id")?.as_str()?.to_string(),
                        w.get("name")?.as_str()?.to_string(),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    let cat_filter = query
        .get("category")
        .map(String::as_str)
        .filter(|s| !s.is_empty());
    let tag_filter = query
        .get("tag")
        .map(|s| s.trim().trim_start_matches('#').to_lowercase())
        .filter(|s| !s.is_empty());
    let pinned_filter = query.get("pinned").and_then(|v| match v.as_str() {
        "true" | "1" => Some(true),
        "false" | "0" => Some(false),
        _ => None,
    });
    let parsed_q = parse_query(query.get("q").map(String::as_str).unwrap_or(""));
    let ws_tabs = workspace_tabs(&lib_state.data, ws_id);
    let dupes = build_url_counts(&ws_tabs);

    let mut scored: Vec<(i64, usize, Value)> = ws_tabs
        .into_iter()
        .enumerate()
        .filter_map(|(idx, tab)| {
            if let Some(cat) = cat_filter
                && tab.get("category").and_then(Value::as_str) != Some(cat)
            {
                return None;
            }
            if let Some(ref tag) = tag_filter {
                let has_tag = tab
                    .get("tags")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .any(|t| t.to_lowercase() == *tag)
                    });
                if !has_tag {
                    return None;
                }
            }
            if let Some(pinned) = pinned_filter
                && is_pinned_tab(&tab) != pinned
            {
                return None;
            }
            let score = score_tab_with_workspaces(&tab, &parsed_q, &dupes, Some(&ws_names));
            if score <= 0 {
                return None;
            }
            Some((score, idx, tab))
        })
        .collect();

    if !parsed_q.words.is_empty() {
        scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    }
    let pages: Vec<Value> = scored.into_iter().map(|(_, _, tab)| tab).collect();

    let total = pages.len();
    json_response(
        StatusCode::OK,
        json!({
            "workspaceId": ws_id,
            "total": total,
            "pages": pages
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
    for expected in [header_version, body_version].into_iter().flatten() {
        if expected != current {
            return Err(LibraryError::Conflict(
                "Changes from another window or process arrived first. Reload and retry.".into(),
            ));
        }
    }
    Ok(())
}

async fn read_json_object_body(
    body: Body,
    max_bytes: usize,
    too_large_err: &str,
    empty_err: Option<&str>,
) -> Result<serde_json::Map<String, Value>, Box<Response>> {
    let bytes = to_bytes(body, max_bytes).await.map_err(|_| {
        Box::new(json_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            json!({ "error": too_large_err }),
        ))
    })?;
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        if let Some(msg) = empty_err {
            return Err(Box::new(json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": msg }),
            )));
        }
        return Ok(serde_json::Map::new());
    }
    let parsed: Value = serde_json::from_slice(&bytes).map_err(|_| {
        Box::new(json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "The request must contain valid JSON." }),
        ))
    })?;
    parsed.as_object().cloned().ok_or_else(|| {
        Box::new(json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "The request body must be a JSON object." }),
        ))
    })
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

    let raw_url = match obj.get("url").and_then(Value::as_str).map(str::trim) {
        Some(u) if !u.is_empty() => u,
        _ => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "url is required." }),
            );
        }
    };
    let title = match obj.get("title") {
        None | Some(Value::Null) => raw_url.to_string(),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                raw_url.to_string()
            } else {
                t.to_string()
            }
        }
        Some(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "title must be text." }),
            );
        }
    };
    let category = match obj.get("category") {
        None | Some(Value::Null) => DEFAULT_CATEGORY.to_string(),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                DEFAULT_CATEGORY.to_string()
            } else {
                t.to_string()
            }
        }
        Some(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "category must be text." }),
            );
        }
    };
    let tags = match obj.get("tags") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(arr)) => match normalize_tags_array(arr) {
            Ok(t) => t,
            Err(err) => return map_library_error("Add page validation failed", err),
        },
        Some(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "tags must be an array of strings." }),
            );
        }
    };
    let explicit_category =
        matches!(obj.get("category"), Some(Value::String(s)) if !s.trim().is_empty());
    let pinned = match obj.get("pinned") {
        None => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "pinned must be a boolean." }),
            );
        }
    };
    let category =
        if category.eq_ignore_ascii_case(PINNED_CATEGORY) || (pinned && !explicit_category) {
            PINNED_CATEGORY.to_string()
        } else {
            category
        };
    let notes_markdown = match obj.get("notesMarkdown") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => match validate_note_markdown(s) {
            Ok(v) => v,
            Err(err) => return map_library_error("Add page validation failed", err),
        },
        Some(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "notesMarkdown must be text." }),
            );
        }
    };

    let result = {
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
        };
        guard.read().and_then(|lib_state| {
            verify_expected_version(&lib_state.version, body_ver, header_ver.as_deref())?;
            let ws_id = find_workspace(&lib_state.data, &handle)?["id"]
                .as_str()
                .unwrap_or("")
                .to_string();
            let mut next_doc = lib_state.data.clone();
            let tabs = next_doc
                .get_mut("tabs")
                .and_then(Value::as_array_mut)
                .ok_or_else(|| LibraryError::Validation("Library is missing tabs array.".into()))?;
            let now = now_iso_utc();
            let (_, mut new_page) =
                new_page_record(&ws_id, tabs.len(), raw_url, &title, &category, tags, &now);
            if let Some(ref note) = notes_markdown
                && let Some(page_obj) = new_page.as_object_mut()
            {
                page_obj.insert("notesMarkdown".into(), json!(note));
                page_obj.insert("noteUpdatedAt".into(), json!(now));
            }
            tabs.push(new_page.clone());
            let saved = guard.save_with_label(
                &next_doc,
                &lib_state.version,
                Some("Before API add page"),
            )?;
            Ok((new_page, saved))
        })
    };

    match result {
        Ok((page, saved)) => json_response(
            StatusCode::CREATED,
            json!({
                "page": page,
                "version": saved.version,
                "snapshotId": saved.snapshot_id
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
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
        };
        guard.read()
    };
    let lib_state = match result {
        Ok(s) => s,
        Err(err) => return map_library_error("Get page failed", err),
    };
    let ws = match find_workspace(&lib_state.data, &handle) {
        Ok(w) => w,
        Err(err) => return map_library_error("Get page failed", err),
    };
    let ws_id = ws["id"].as_str().unwrap_or("");
    let page = lib_state.data["tabs"]
        .as_array()
        .and_then(|arr| {
            arr.iter().find(|t| {
                t.get("workspaceId").and_then(Value::as_str) == Some(ws_id)
                    && t.get("libraryId").and_then(Value::as_str) == Some(page_id.as_str())
            })
        })
        .cloned();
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
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
        };
        guard.read().and_then(|lib_state| {
            verify_expected_version(&lib_state.version, body_ver, header_ver.as_deref())?;
            let ws = find_workspace(&lib_state.data, &handle)?;
            let ws_id = ws["id"].as_str().unwrap_or("").to_string();

            let target_ws_id = if let Some(val) = obj.get("workspaceId") {
                let target_handle = val
                    .as_str()
                    .ok_or_else(|| LibraryError::Validation("workspaceId must be text.".into()))?;
                let target_ws = find_workspace(&lib_state.data, target_handle)?;
                Some(target_ws["id"].as_str().unwrap_or("").to_string())
            } else {
                None
            };

            let mut next_doc = lib_state.data.clone();
            let tabs = next_doc
                .get_mut("tabs")
                .and_then(Value::as_array_mut)
                .ok_or_else(|| LibraryError::Validation("Library is missing tabs array.".into()))?;
            let idx = tabs
                .iter()
                .position(|t| {
                    t.get("workspaceId").and_then(Value::as_str) == Some(ws_id.as_str())
                        && t.get("libraryId").and_then(Value::as_str) == Some(page_id.as_str())
                })
                .ok_or_else(|| {
                    LibraryError::NotFound(format!(
                        "Page '{page_id}' not found in workspace '{ws_id}'."
                    ))
                })?;

            let tab_obj = tabs[idx]
                .as_object_mut()
                .ok_or_else(|| LibraryError::Validation("Invalid page record.".into()))?;

            if let Some(v) = obj.get("title") {
                let text = v
                    .as_str()
                    .ok_or_else(|| LibraryError::Validation("title must be text.".into()))?;
                tab_obj.insert("title".into(), json!(text.trim()));
            }
            if let Some(v) = obj.get("url") {
                let text = v
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        LibraryError::Validation("url must be a non-empty URL string.".into())
                    })?;
                tab_obj.insert("url".into(), json!(text));
            }
            if let Some(v) = obj.get("category") {
                let text = v
                    .as_str()
                    .ok_or_else(|| LibraryError::Validation("category must be text.".into()))?;
                let trimmed = text.trim();
                let next_cat = if trimmed.is_empty() {
                    DEFAULT_CATEGORY
                } else if trimmed.eq_ignore_ascii_case(PINNED_CATEGORY) {
                    PINNED_CATEGORY
                } else {
                    trimmed
                };
                tab_obj.insert("category".into(), json!(next_cat));
            }
            if let Some(v) = obj.get("pinned") {
                let flag = v
                    .as_bool()
                    .ok_or_else(|| LibraryError::Validation("pinned must be a boolean.".into()))?;
                // Legacy alias: pinned:true moves the page into the Pinned category.
                if flag && !obj.contains_key("category") {
                    tab_obj.insert("category".into(), json!(PINNED_CATEGORY));
                }
            }
            tab_obj.remove("pinned");
            if let Some(ref next_ws_id) = target_ws_id {
                tab_obj.insert("workspaceId".into(), json!(next_ws_id));
            }
            if let Some(v) = obj.get("tags") {
                let arr = v.as_array().ok_or_else(|| {
                    LibraryError::Validation("tags must be an array of strings.".into())
                })?;
                let normalized = normalize_tags_array(arr)?;
                tab_obj.insert("tags".into(), json!(normalized));
            } else if obj.contains_key("addTags") || obj.contains_key("removeTags") {
                let mut current: Vec<String> = tab_obj
                    .get("tags")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                if let Some(remove_val) = obj.get("removeTags") {
                    let arr = remove_val.as_array().ok_or_else(|| {
                        LibraryError::Validation("removeTags must be an array of strings.".into())
                    })?;
                    let removals: HashSet<String> = normalize_tags_array(arr)?
                        .into_iter()
                        .map(|t| t.to_lowercase())
                        .collect();
                    current.retain(|t| !removals.contains(&t.to_lowercase()));
                }
                if let Some(add_val) = obj.get("addTags") {
                    let arr = add_val.as_array().ok_or_else(|| {
                        LibraryError::Validation("addTags must be an array of strings.".into())
                    })?;
                    let additions = normalize_tags_array(arr)?;
                    let mut seen: HashSet<String> =
                        current.iter().map(|t| t.to_lowercase()).collect();
                    for tag in additions {
                        if seen.insert(tag.to_lowercase()) {
                            current.push(tag);
                        }
                    }
                }
                if current.len() > MAX_TAGS {
                    return Err(LibraryError::Validation(format!(
                        "A page can have at most {MAX_TAGS} tags."
                    )));
                }
                tab_obj.insert("tags".into(), json!(current));
            }
            if let Some(v) = obj.get("notesMarkdown") {
                match v {
                    Value::Null => {
                        tab_obj.remove("notesMarkdown");
                        tab_obj.remove("noteUpdatedAt");
                    }
                    Value::String(s) => match validate_note_markdown(s)? {
                        Some(note) => {
                            tab_obj.insert("notesMarkdown".into(), json!(note));
                            tab_obj.insert("noteUpdatedAt".into(), json!(now_iso_utc()));
                        }
                        None => {
                            tab_obj.remove("notesMarkdown");
                            tab_obj.remove("noteUpdatedAt");
                        }
                    },
                    _ => {
                        return Err(LibraryError::Validation(
                            "notesMarkdown must be text.".into(),
                        ));
                    }
                }
            }

            let updated_page = tabs[idx].clone();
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
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
        };
        guard.read().and_then(|lib_state| {
            verify_expected_version(&lib_state.version, query_ver, header_ver.as_deref())?;
            let ws = find_workspace(&lib_state.data, &handle)?;
            let ws_id = ws["id"].as_str().unwrap_or("").to_string();
            let mut next_doc = lib_state.data.clone();
            let tabs = next_doc
                .get_mut("tabs")
                .and_then(Value::as_array_mut)
                .ok_or_else(|| LibraryError::Validation("Library is missing tabs array.".into()))?;
            let idx = tabs
                .iter()
                .position(|t| {
                    t.get("workspaceId").and_then(Value::as_str) == Some(ws_id.as_str())
                        && t.get("libraryId").and_then(Value::as_str) == Some(page_id.as_str())
                })
                .ok_or_else(|| {
                    LibraryError::NotFound(format!(
                        "Page '{page_id}' not found in workspace '{ws_id}'."
                    ))
                })?;
            let removed = tabs.remove(idx);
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
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
        };
        guard.read()
    };
    let lib_state = match result {
        Ok(s) => s,
        Err(err) => return map_library_error("Export workspace failed", err),
    };
    let ws = match find_workspace(&lib_state.data, &handle) {
        Ok(w) => w,
        Err(err) => return map_library_error("Export workspace failed", err),
    };
    let ws_id = ws["id"].as_str().unwrap_or("workspace");
    let tabs = workspace_tabs(&lib_state.data, ws_id);
    let groups = workspace_groups(&lib_state.data, &tabs);
    let mut doc = lib_state.data.as_object().cloned().unwrap_or_default();
    doc.insert("workspaces".into(), json!([ws.clone()]));
    doc.insert("groups".into(), json!(groups));
    doc.insert("tabs".into(), json!(tabs));

    let safe_name: String = ws_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let filename = if safe_name.is_empty() {
        "workspace-tabs.json".to_string()
    } else {
        format!("{safe_name}-tabs.json")
    };
    json_attachment_response(&filename, &Value::Object(doc))
}

fn workspace_plan_checked(
    guard: &Library,
    data: &Value,
    handle: &str,
    plan_id: &str,
) -> Result<StagedPlan, LibraryError> {
    let ws = find_workspace(data, handle)?;
    let ws_id = ws["id"].as_str().unwrap_or("");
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
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
        };
        guard.read().and_then(|lib_state| {
            let ws = find_workspace(&lib_state.data, &handle)?;
            let ws_id = ws["id"].as_str().unwrap_or("");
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
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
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
        let mut guard = match state.library.lock() {
            Ok(g) => g,
            Err(_) => return db_error_response(),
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

async fn get_index(State(state): State<AppState>) -> Response {
    static_response(
        &state,
        "index.html",
        "text/html; charset=utf-8",
        EMBED_INDEX_HTML,
    )
}

async fn not_found() -> Response {
    json_response(StatusCode::NOT_FOUND, json!({ "error": "Not found." }))
}

fn token_matches(received: Option<&str>, expected: &str) -> bool {
    let left = received.unwrap_or("").as_bytes();
    let right = expected.as_bytes();
    left.len() == right.len() && bool::from(left.ct_eq(right))
}

pub fn wait_for_shutdown_signal() {
    if let Ok(rt) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        rt.block_on(async {
            #[cfg(unix)]
            {
                use tokio::signal::unix::{SignalKind, signal};
                let mut sigterm = signal(SignalKind::terminate()).ok();
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = async {
                        if let Some(ref mut s) = sigterm {
                            s.recv().await;
                        } else {
                            std::future::pending::<()>().await;
                        }
                    } => {}
                }
            }
            #[cfg(not(unix))]
            {
                tokio::select! {
                    // Without a console, registration can fail; keep running.
                    result = tokio::signal::ctrl_c() => {
                        if result.is_err() {
                            std::future::pending::<()>().await;
                        }
                    }
                    _ = stop_requested() => {}
                }
            }
        });
    }
}

/// Resolves when `tablibrary service stop` asks this process to exit.
#[cfg(windows)]
async fn stop_requested() {
    let Ok(event) = crate::win::ShutdownEvent::create() else {
        return std::future::pending().await;
    };
    let (tx, rx) = oneshot::channel();
    thread::spawn(move || {
        event.wait();
        let _ = tx.send(());
    });
    if rx.await.is_err() {
        std::future::pending::<()>().await;
    }
}

#[cfg(not(any(unix, windows)))]
async fn stop_requested() {
    std::future::pending().await
}

fn credential_store_for(state: &AppState) -> Result<CredentialStore, Box<Response>> {
    if let Some(ref cfg) = state.config_path
        && let Some(parent) = cfg.parent()
    {
        return Ok(CredentialStore::new(parent));
    }
    let guard = state
        .library
        .lock()
        .map_err(|_| Box::new(db_error_response()))?;
    let parent = guard
        .path()
        .parent()
        .unwrap_or_else(|| std::path::Path::new("."))
        .to_path_buf();
    Ok(CredentialStore::new(parent))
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
        "vaultInitialized": store.vault_exists(),
        "totpEnabled": store.has_totp_enabled().unwrap_or(false),
        "touchIdEnabled": store.has_user_presence_unlock().unwrap_or(false),
        "touchIdAvailable": user_presence_available(),
        "quickUnlockExpiresAt": store.quick_unlock_expires_at(),
        "nativeHostInstalled": is_any_native_host_installed(),
        "pageCounts": page_counts,
        "pageEntries": page_entries
    }))
}

fn committed_vault_response(store: &CredentialStore, mut payload: Value) -> Value {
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
        4096,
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
                    json!({ "error": "kind must be 'login', 'sso', or 'sensitive-note'." }),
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
                "loginUrl": entry.login_url,
                "approvedOrigins": entry.approved_origins,
                "matchPathPrefix": entry.match_path_prefix,
                "tenantHint": entry.tenant_hint,
                "updatedAt": entry.updated_at
            }
        }))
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
    let entry: CredentialEntry = match serde_json::from_value(entry_val.clone()) {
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
        store.delete_entry(session, &entry_id)?;
        Ok(committed_vault_response(
            &store,
            json!({ "deleted": true, "entryId": entry_id }),
        ))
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

pub fn probe_health(port: u16) -> Option<Value> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(500)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    let req =
        format!("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    stream.write_all(req.as_bytes()).ok()?;
    let mut response = String::new();
    stream.read_to_string(&mut response).ok()?;
    let (headers, body) = response.split_once("\r\n\r\n")?;
    if !headers.starts_with("HTTP/1.1 200") && !headers.starts_with("HTTP/1.0 200") {
        return None;
    }
    serde_json::from_str(body.trim()).ok()
}
