// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::model::LibraryError;
use crate::presence::{OsSessionMonitor, SessionMonitor};
use crate::storage::{Library, LibraryHandle, now_iso_utc, set_private_file_perms};
use crate::vault::VaultSession;
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use serde_json::{Value, json};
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

mod credentials;
mod library;
mod open;
mod organize;
mod vault;
mod workspaces;

const EMBED_INDEX_HTML: &[u8] = include_bytes!("../../index.html");
const EMBED_APP_JS: &[u8] = include_bytes!("../../app.js");
const EMBED_QUERY_JS: &[u8] = include_bytes!("../../query.js");
const EMBED_NOTES_JS: &[u8] = include_bytes!("../../notes.js");
const EMBED_ORGANIZER_JS: &[u8] = include_bytes!("../../organizer.js");
const EMBED_PAGE_SIGNALS_JS: &[u8] = include_bytes!("../../page-signals.js");
const EMBED_OPEN_TARGETS_JS: &[u8] = include_bytes!("../../open-targets.js");
const EMBED_EXTENSION_ID_JS: &[u8] = include_bytes!("../../ui/extension-id.js");
const EMBED_STYLES_CSS: &[u8] = include_bytes!("../../styles.css");
const EMBED_MANIFEST: &[u8] = include_bytes!("../../manifest.webmanifest");
const EMBED_ICON_SVG: &[u8] = include_bytes!("../../icon.svg");

const CSP_HEADER: &str = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub port: u16,
    /// Serves dashboard files from this folder instead of the built-in copy.
    pub assets_dir: Option<PathBuf>,
    pub runtime_path: Option<PathBuf>,
    pub config_path: Option<PathBuf>,
    /// Decides when a screen lock or sleep ends an unlocked vault session.
    pub session_monitor: Arc<dyn SessionMonitor>,
}

impl Default for ServerConfig {
    /// An ephemeral port with no dev assets, runtime file, or config path,
    /// following the OS session.
    fn default() -> Self {
        Self {
            port: 0,
            assets_dir: None,
            runtime_path: None,
            config_path: None,
            session_monitor: Arc::new(OsSessionMonitor),
        }
    }
}

struct VaultWebSession {
    token_hash: [u8; 32],
    session: VaultSession,
}

#[derive(Clone)]
struct AppState {
    library: LibraryHandle,
    port: u16,
    assets_dir: Option<PathBuf>,
    config_path: Option<PathBuf>,
    started: Instant,
    vault_session: Arc<Mutex<Option<VaultWebSession>>>,
    session_monitor: Arc<dyn SessionMonitor>,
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

/// Serves the library opened (and migrated) by `library`. Each request opens
/// its own connection, so SQLite coordinates concurrent reads and writes.
pub fn start_server(library: Library, config: ServerConfig) -> Result<ServerHandle, LibraryError> {
    let bind_addr = SocketAddr::from((Ipv4Addr::LOCALHOST, config.port));
    let std_listener = StdTcpListener::bind(bind_addr).map_err(|err| {
        LibraryError::Other(format!("Failed to bind 127.0.0.1:{}: {err}", config.port))
    })?;
    std_listener.set_nonblocking(true)?;
    let actual_port = std_listener.local_addr()?.port();

    // Build the runtime and listener before announcing the server so failures
    // reach the caller instead of panicking in the server thread.
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let listener = {
        let _runtime = rt.enter();
        TcpListener::from_std(std_listener)?
    };

    if let Some(ref runtime_path) = config.runtime_path {
        if let Some(parent) = runtime_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let runtime_doc = json!({
            "pid": std::process::id(),
            "port": actual_port,
            "version": crate::VERSION,
            "startedAt": now_iso_utc(),
        });
        let _ = fs::write(
            runtime_path,
            serde_json::to_string_pretty(&runtime_doc).unwrap_or_default(),
        );
        let _ = set_private_file_perms(runtime_path);
    }

    let library = library.handle();
    let resolved_config_path = config
        .config_path
        .or_else(|| library.path().parent().map(|p| p.join("config.json")));

    let state = AppState {
        library,
        port: actual_port,
        assets_dir: config.assets_dir,
        config_path: resolved_config_path,
        started: Instant::now(),
        vault_session: Arc::new(Mutex::new(None)),
        session_monitor: config.session_monitor,
    };
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

    let thread = thread::spawn(move || {
        rt.block_on(async move {
            tokio::spawn(vault::back_up_vault_daily(state.clone()));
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

const JS_MIME: &str = "text/javascript; charset=utf-8";

/// Dashboard files: served from disk in dev mode, otherwise embedded.
const STATIC_ASSETS: &[(&str, &str, &[u8])] = &[
    ("app.js", JS_MIME, EMBED_APP_JS),
    ("query.js", JS_MIME, EMBED_QUERY_JS),
    ("notes.js", JS_MIME, EMBED_NOTES_JS),
    ("organizer.js", JS_MIME, EMBED_ORGANIZER_JS),
    ("page-signals.js", JS_MIME, EMBED_PAGE_SIGNALS_JS),
    ("open-targets.js", JS_MIME, EMBED_OPEN_TARGETS_JS),
    (
        "shared-categories.js",
        JS_MIME,
        include_bytes!("../../shared-categories.js"),
    ),
    ("ui/extension-id.js", JS_MIME, EMBED_EXTENSION_ID_JS),
    (
        "design-tokens.css",
        "text/css; charset=utf-8",
        include_bytes!("../../design-tokens.css"),
    ),
    (
        "ui/vault-dialogs.js",
        JS_MIME,
        include_bytes!("../../ui/vault-dialogs.js"),
    ),
    (
        "ui/password-history.js",
        JS_MIME,
        include_bytes!("../../ui/password-history.js"),
    ),
    (
        "ui/agent-sign-in-log.js",
        JS_MIME,
        include_bytes!("../../ui/agent-sign-in-log.js"),
    ),
    (
        "ui/sign-in-outcome.js",
        JS_MIME,
        include_bytes!("../../ui/sign-in-outcome.js"),
    ),
    (
        "ui/vault-link.js",
        JS_MIME,
        include_bytes!("../../ui/vault-link.js"),
    ),
    (
        "ui/login-links.js",
        JS_MIME,
        include_bytes!("../../ui/login-links.js"),
    ),
    (
        "ui/login-pane.js",
        JS_MIME,
        include_bytes!("../../ui/login-pane.js"),
    ),
    (
        "ui/logins-view.js",
        JS_MIME,
        include_bytes!("../../ui/logins-view.js"),
    ),
    (
        "ui/vault-backup.js",
        JS_MIME,
        include_bytes!("../../ui/vault-backup.js"),
    ),
    (
        "ui/vault-deleted.js",
        JS_MIME,
        include_bytes!("../../ui/vault-deleted.js"),
    ),
    (
        "ui/vault-health.js",
        JS_MIME,
        include_bytes!("../../ui/vault-health.js"),
    ),
    (
        "ui/vault-import.js",
        JS_MIME,
        include_bytes!("../../ui/vault-import.js"),
    ),
    (
        "ui/vault-export.js",
        JS_MIME,
        include_bytes!("../../ui/vault-export.js"),
    ),
    (
        "ui/vault-emergency-kit.js",
        JS_MIME,
        include_bytes!("../../ui/vault-emergency-kit.js"),
    ),
    (
        "ui/change-password.js",
        JS_MIME,
        include_bytes!("../../ui/change-password.js"),
    ),
    (
        "ui/passkeys.js",
        JS_MIME,
        include_bytes!("../../ui/passkeys.js"),
    ),
    (
        "ui/passkey-sites.json",
        "application/json; charset=utf-8",
        include_bytes!("../../ui/passkey-sites.json"),
    ),
    (
        "ui/browser-profiles.js",
        JS_MIME,
        include_bytes!("../../ui/browser-profiles.js"),
    ),
    (
        "ui/categories.js",
        JS_MIME,
        include_bytes!("../../ui/categories.js"),
    ),
    (
        "ui/category-dialogs.js",
        JS_MIME,
        include_bytes!("../../ui/category-dialogs.js"),
    ),
    ("ui/data.js", JS_MIME, include_bytes!("../../ui/data.js")),
    ("ui/dom.js", JS_MIME, include_bytes!("../../ui/dom.js")),
    (
        "ui/downloads.js",
        JS_MIME,
        include_bytes!("../../ui/downloads.js"),
    ),
    (
        "ui/history.js",
        JS_MIME,
        include_bytes!("../../ui/history.js"),
    ),
    ("ui/icons.js", JS_MIME, include_bytes!("../../ui/icons.js")),
    (
        "ui/import.js",
        JS_MIME,
        include_bytes!("../../ui/import.js"),
    ),
    ("ui/menus.js", JS_MIME, include_bytes!("../../ui/menus.js")),
    (
        "ui/notes-ui.js",
        JS_MIME,
        include_bytes!("../../ui/notes-ui.js"),
    ),
    (
        "ui/opening.js",
        JS_MIME,
        include_bytes!("../../ui/opening.js"),
    ),
    (
        "ui/ordering.js",
        JS_MIME,
        include_bytes!("../../ui/ordering.js"),
    ),
    (
        "ui/connect-ai.js",
        JS_MIME,
        include_bytes!("../../ui/connect-ai.js"),
    ),
    (
        "ui/organize.js",
        JS_MIME,
        include_bytes!("../../ui/organize.js"),
    ),
    (
        "ui/organize-review.js",
        JS_MIME,
        include_bytes!("../../ui/organize-review.js"),
    ),
    (
        "ui/organize-runs.js",
        JS_MIME,
        include_bytes!("../../ui/organize-runs.js"),
    ),
    (
        "ui/page-editor.js",
        JS_MIME,
        include_bytes!("../../ui/page-editor.js"),
    ),
    (
        "ui/page-pane.js",
        JS_MIME,
        include_bytes!("../../ui/page-pane.js"),
    ),
    (
        "ui/page-rows.js",
        JS_MIME,
        include_bytes!("../../ui/page-rows.js"),
    ),
    (
        "ui/palette.js",
        JS_MIME,
        include_bytes!("../../ui/palette.js"),
    ),
    (
        "ui/render.js",
        JS_MIME,
        include_bytes!("../../ui/render.js"),
    ),
    (
        "ui/routing.js",
        JS_MIME,
        include_bytes!("../../ui/routing.js"),
    ),
    (
        "ui/search.js",
        JS_MIME,
        include_bytes!("../../ui/search.js"),
    ),
    (
        "ui/secure-notes.js",
        JS_MIME,
        include_bytes!("../../ui/secure-notes.js"),
    ),
    (
        "ui/shared-categories.js",
        JS_MIME,
        include_bytes!("../../ui/shared-categories.js"),
    ),
    (
        "ui/similar-names.js",
        JS_MIME,
        include_bytes!("../../ui/similar-names.js"),
    ),
    ("ui/state.js", JS_MIME, include_bytes!("../../ui/state.js")),
    (
        "ui/vault-ui.js",
        JS_MIME,
        include_bytes!("../../ui/vault-ui.js"),
    ),
    (
        "ui/workspace-dialogs.js",
        JS_MIME,
        include_bytes!("../../ui/workspace-dialogs.js"),
    ),
    (
        "ui/workspaces.js",
        JS_MIME,
        include_bytes!("../../ui/workspaces.js"),
    ),
    ("styles.css", "text/css; charset=utf-8", EMBED_STYLES_CSS),
    (
        "manifest.webmanifest",
        "application/manifest+json; charset=utf-8",
        EMBED_MANIFEST,
    ),
    ("icon.svg", "image/svg+xml; charset=utf-8", EMBED_ICON_SVG),
];

/// Client-side routes that load the dashboard shell, each also accepted with
/// a trailing slash.
const DASHBOARD_PATHS: &[&str] = &[
    "/history",
    "/logins",
    "/logins/without-page",
    "/organize",
    "/organize/{run_id}",
    "/ws/{handle}",
    "/ws/{handle}/pinned",
    "/ws/{handle}/review",
    "/ws/{handle}/duplicates",
    "/ws/{handle}/organize",
    "/ws/{handle}/category/{category}",
    "/ws/{handle}/plans/{plan_id}",
];

fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/api/health", get(get_health))
        .merge(library::routes())
        .merge(workspaces::routes())
        .merge(organize::routes())
        .merge(open::routes())
        .merge(credentials::routes())
        .merge(vault::routes())
        .merge(dashboard_routes())
        .fallback(not_found)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            security_middleware,
        ))
        .with_state(state)
}

fn dashboard_routes() -> Router<AppState> {
    let mut router = Router::new()
        .route("/", get(get_index))
        .route("/index.html", get(get_index));
    for path in DASHBOARD_PATHS {
        router = router
            .route(path, get(get_index))
            .route(&format!("{path}/"), get(get_index));
    }
    for &(name, mime, embedded) in STATIC_ASSETS {
        router = router.route(
            &format!("/{name}"),
            get(move |State(state): State<AppState>| async move {
                static_response(&state, name, mime, embedded)
            }),
        );
    }
    router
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
    let bytes = match state.assets_dir {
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
            "version": crate::VERSION,
            "pid": std::process::id(),
            "uptimeSeconds": state.started.elapsed().as_secs()
        }),
    )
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
    if !token_matches(received_token.as_deref(), state.library.token()) {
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
    let Ok(event) = crate::win::ShutdownEvent::create(crate::win::StopTarget::Server) else {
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
