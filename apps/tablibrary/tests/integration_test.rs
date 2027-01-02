// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::sync::Arc;
use tablibrary::browsers::dashboard_url;
use tablibrary::document::{LibraryDocument, Page};
use tablibrary::extension::stage_extension;
use tablibrary::mcp::{McpServer, render_mcp_config_snippet};
use tablibrary::model::{
    DEFAULT_CATEGORY, LibraryError, load_seed_library, normalize_library, read_json_library,
};
use tablibrary::organizer::{
    canonical_url_key, detect_domain_clusters, detect_exact_duplicates, is_search_engine_host,
    sanitize_page_for_mcp,
};
use tablibrary::presence::ControlledSessionMonitor;
use tablibrary::query::{build_url_counts, filter_and_rank_tabs, parse_query, score_tab};
use tablibrary::server::{ServerConfig, probe_health, start_server};
use tablibrary::service::{render_launchd_plist, render_task_scheduler_xml};
use tablibrary::storage::{Library, migrate_db, now_iso_utc};
use tempfile::TempDir;

/// Cases shared with the dashboard's `tests/parity_test.js`.
fn parity(section: &str) -> Value {
    let all: Value = serde_json::from_str(include_str!("fixtures/parity.json")).unwrap();
    all[section].clone()
}

/// A page from test JSON, with the fields every stored page has filled in the
/// way an import fills them.
fn typed_page(value: &Value) -> Page {
    let mut value = value.clone();
    let fields = value.as_object_mut().unwrap();
    for (key, default) in [
        ("libraryId", json!("")),
        ("workspaceId", json!("default")),
        ("groupId", json!(-1)),
        ("category", json!(DEFAULT_CATEGORY)),
        ("tags", json!([])),
        ("title", Value::Null),
        ("url", Value::Null),
    ] {
        fields.entry(key).or_insert(default);
    }
    serde_json::from_value(value).unwrap()
}

fn typed_pages(values: &Value) -> Vec<Page> {
    values.as_array().unwrap().iter().map(typed_page).collect()
}

fn str_field<'a>(case: &'a Value, field: &str) -> &'a str {
    case[field].as_str().unwrap()
}

#[test]
fn canonical_url_keys_match_the_shared_parity_cases() {
    for case in parity("canonicalUrlKey").as_array().unwrap() {
        assert_eq!(
            canonical_url_key(str_field(case, "url")),
            str_field(case, "key"),
            "{}",
            str_field(case, "name")
        );
    }
}

#[test]
fn search_engine_hosts_match_the_shared_parity_cases() {
    for case in parity("searchEngineHost").as_array().unwrap() {
        let host = str_field(case, "host");
        assert_eq!(
            is_search_engine_host(host),
            case["expected"].as_bool().unwrap(),
            "{host}"
        );
    }
}

#[test]
fn search_results_and_ranking_match_the_shared_parity_cases() {
    let search = parity("search");
    let pages = typed_pages(&search["pages"]);
    for case in search["cases"].as_array().unwrap() {
        let found: Vec<Value> =
            filter_and_rank_tabs(&pages, &parse_query(str_field(case, "query")), None)
                .into_iter()
                .map(|page| json!(page.library_id))
                .collect();
        assert_eq!(
            Value::Array(found),
            case["ids"],
            "{}",
            str_field(case, "name")
        );
    }
}

#[test]
fn duplicate_keepers_match_the_shared_parity_cases() {
    for case in parity("exactDuplicates").as_array().unwrap() {
        let pages = typed_pages(&case["pages"]);
        let page_refs: Vec<&Page> = pages.iter().collect();
        let (duplicates, unique) = detect_exact_duplicates(&page_refs);
        let duplicates: Vec<Value> = duplicates
            .into_iter()
            .map(|d| {
                json!({
                    "libraryId": d.library_id,
                    "duplicateOf": d.duplicate_of_library_id,
                    "reason": d.reason
                })
            })
            .collect();
        let unique: Vec<Value> = unique.into_iter().map(|p| json!(p.library_id)).collect();
        let name = str_field(case, "name");
        assert_eq!(Value::Array(duplicates), case["duplicates"], "{name}");
        assert_eq!(Value::Array(unique), case["uniqueIds"], "{name}");
    }
}

fn fixture() -> Value {
    json!({
        "schemaVersion": 1,
        "exportedAt": "2026-11-21T00:00:00Z",
        "groups": [{ "id": 7, "title": "Research", "color": "blue", "windowId": 10 }],
        "tabs": [
            {
                "id": 1,
                "windowId": 10,
                "index": 0,
                "title": "Alpha reference",
                "url": "https://example.test/alpha",
                "groupId": 7,
                "incognito": false,
                "category": "Research",
                "tags": ["reference"]
            },
            {
                "id": 2,
                "windowId": 11,
                "index": 0,
                "title": "Beta operations",
                "url": "https://example.test/beta",
                "groupId": -1,
                "incognito": false,
                "category": "Pinned",
                "tags": ["runbook"]
            }
        ]
    })
}

fn http_request(
    port: u16,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
) -> (u16, String, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    let mut has_host = false;
    let mut req = format!("{method} {path} HTTP/1.1\r\n");
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("Host") {
            has_host = true;
        }
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    if !has_host {
        req.push_str(&format!("Host: 127.0.0.1:{port}\r\n"));
    }
    if let Some(b) = body {
        req.push_str(&format!("Content-Length: {}\r\n", b.len()));
    }
    req.push_str("Connection: close\r\n\r\n");
    if let Some(b) = body {
        req.push_str(b);
    }
    stream.write_all(req.as_bytes()).expect("write");

    let mut raw = String::new();
    stream.read_to_string(&mut raw).expect("read");
    let (head, resp_body) = raw.split_once("\r\n\r\n").expect("http split");
    let status: u16 = head
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    (status, head.to_string(), resp_body.to_string())
}

#[test]
fn round_trip_wal_permissions_and_history() {
    let dir = TempDir::new().unwrap();
    let json_path = dir.path().join("library.json");
    let db_path = dir.path().join("library.db");
    fs::write(&json_path, serde_json::to_string(&fixture()).unwrap()).unwrap();

    let seed = read_json_library(&json_path, None).unwrap();
    let mut library =
        Library::open_with_seed(&db_path, None, None, || Ok(Some(seed.clone()))).unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&db_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    let journal: String = library
        .connection()
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .unwrap();
    assert_eq!(journal.to_lowercase(), "wal");

    let mut state = library.read().unwrap();
    assert_eq!(state.data, seed);

    state.data.tabs[0].category = "New category".into();
    state.data.tabs[0].tags = vec!["edited".into(), "reference".into()];
    let saved = library.save(&state.data, &state.version).unwrap();
    assert_eq!(
        saved.data.to_value().unwrap()["tabs"][0]["category"],
        "New category"
    );
    assert_eq!(library.history(20).unwrap().len(), 1);
    drop(library);

    let mut reopened = Library::open_with_seed(&db_path, None, None, || {
        panic!("initialized database must not be reseeded");
    })
    .unwrap();
    let restarted = reopened.read().unwrap();
    assert_eq!(
        restarted.data.to_value().unwrap()["tabs"][0]["category"],
        "New category"
    );
    assert_eq!(restarted.data.tabs[1], seed.tabs[1]);

    // Stale save conflicts
    assert!(matches!(
        reopened.save(&state.data, &state.version),
        Err(LibraryError::Conflict(_))
    ));

    // External SQLite edit bumps revision and triggers conflict
    let ext = Connection::open(&db_path).unwrap();
    ext.execute(
        "UPDATE pages SET title = 'Changed elsewhere' WHERE position = 0",
        [],
    )
    .unwrap();
    drop(ext);
    assert!(matches!(
        reopened.save(&restarted.data, &restarted.version),
        Err(LibraryError::Conflict(_))
    ));

    let hist_id = reopened.history(20).unwrap()[0].id;
    let restored = reopened.restore(hist_id).unwrap();
    assert_eq!(restored.data, seed);
}

#[test]
fn validation_and_seed_fallback() {
    let dir = TempDir::new().unwrap();
    let categorized = dir.path().join("chrome-tabs-categorized.json");
    let raw_path = dir.path().join("chrome-tabs.json");

    let mut raw = fixture();
    raw["tabs"][0]["category"] = Value::Null;
    raw["tabs"][1]["category"] = json!("");
    fs::write(&raw_path, serde_json::to_string(&raw).unwrap()).unwrap();

    let (chosen, loaded) =
        load_seed_library(&[categorized.clone(), raw_path.clone()], DEFAULT_CATEGORY)
            .unwrap()
            .unwrap();
    assert_eq!(chosen, raw_path);
    assert_eq!(loaded.tabs[0].category, "Needs Review");
    assert_eq!(loaded.tabs[1].category, "Needs Review");

    fs::write(&categorized, serde_json::to_string(&fixture()).unwrap()).unwrap();
    let (chosen2, loaded2) = load_seed_library(&[categorized, raw_path], DEFAULT_CATEGORY)
        .unwrap()
        .unwrap();
    assert_eq!(loaded2.tabs[0].category, "Research");
    assert!(chosen2.ends_with("chrome-tabs-categorized.json"));

    let missing = load_seed_library(&[dir.path().join("nope.json")], DEFAULT_CATEGORY).unwrap();
    assert!(missing.is_none());

    let base = normalize_library(fixture(), None)
        .unwrap()
        .to_value()
        .unwrap();
    let mut extension_page = base.clone();
    extension_page["tabs"][0]["url"] = json!("chrome-extension://abcdefghijklmnop/options.html");
    assert!(LibraryDocument::parse(extension_page).is_ok());
    for mutate in [
        (|d: &mut Value| d["schemaVersion"] = json!(2)) as fn(&mut Value),
        |d| d["tabs"][0]["url"] = json!("javascript:alert(1)"),
        |d| d["tabs"][1]["libraryId"] = d["tabs"][0]["libraryId"].clone(),
        |d| d["tabs"][0]["groupId"] = json!(999),
        |d| d["tabs"][0]["workspaceId"] = json!("missing"),
        |d| d["workspaces"] = json!([]),
        |d| d["workspaces"][0]["id"] = json!("all"),
        |d| d["workspaces"][0]["id"] = json!("a/b"),
        |d| d["workspaces"][0]["archived"] = json!(true),
        |d| d["workspaces"][0]["color"] = json!(400),
    ] {
        let mut candidate = base.clone();
        mutate(&mut candidate);
        assert!(matches!(
            LibraryDocument::parse(candidate),
            Err(LibraryError::Validation(_))
        ));
    }
}

#[test]
fn legacy_migration_creates_premigrate_backup_and_restores_history() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("legacy.db");
    let backups_dir = dir.path().join("backups");

    let sql = Connection::open(&db_path).unwrap();
    sql.execute_batch(
        r#"
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE tab_groups (
          id INTEGER PRIMARY KEY,
          position INTEGER NOT NULL,
          title TEXT,
          color TEXT,
          extra TEXT NOT NULL CHECK (json_valid(extra))
        );
        CREATE TABLE pages (
          library_id TEXT PRIMARY KEY,
          position INTEGER NOT NULL,
          title TEXT,
          url TEXT,
          category TEXT NOT NULL,
          group_id INTEGER REFERENCES tab_groups(id),
          pinned INTEGER,
          extra TEXT NOT NULL CHECK (json_valid(extra))
        );
        CREATE TABLE page_tags (
          library_id TEXT NOT NULL REFERENCES pages(library_id) ON DELETE CASCADE,
          position INTEGER NOT NULL,
          tag TEXT NOT NULL,
          PRIMARY KEY (library_id, position)
        );
        CREATE TABLE history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          revision INTEGER NOT NULL,
          saved_at TEXT NOT NULL,
          document TEXT NOT NULL
        );
        INSERT INTO meta (key, value) VALUES ('revision', '3'), ('document', '{"schemaVersion":1}');
        INSERT INTO pages (library_id, position, title, url, category, group_id, pinned, extra)
        VALUES ('legacy-1', 0, 'Legacy Page', 'https://example.test/legacy', 'Reference', NULL, 1, '{}');
        INSERT INTO page_tags (library_id, position, tag) VALUES ('legacy-1', 0, 'ops');
        "#,
    )
    .unwrap();
    sql.execute(
        "INSERT INTO history (revision, saved_at, document) VALUES (1, '2026-11-21T00:00:00Z', ?1)",
        [serde_json::to_string(&fixture()).unwrap()],
    )
    .unwrap();
    drop(sql);

    let mut lib = Library::open(&db_path, None, Some(&backups_dir)).unwrap();
    let state = lib.read().unwrap();
    assert_eq!(
        state.data.to_value().unwrap()["workspaces"],
        json!([{ "id": "default", "name": "Default", "archived": false }])
    );
    assert_eq!(
        state.data.to_value().unwrap()["tabs"][0]["workspaceId"],
        "default"
    );
    assert_eq!(
        state.data.to_value().unwrap()["tabs"][0]["category"],
        "Pinned"
    );
    assert!(
        state.data.to_value().unwrap()["tabs"][0]
            .get("pinned")
            .is_none()
    );
    let page_columns: Vec<String> = lib
        .connection()
        .prepare("SELECT name FROM pragma_table_info('pages')")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert!(!page_columns.iter().any(|name| name == "pinned"));
    let schema_version: i64 = lib
        .connection()
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(
        schema_version, 2,
        "legacy databases are versioned once upgraded"
    );

    let premigrate_files: Vec<_> = fs::read_dir(&backups_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("tablibrary-premigrate-")
        })
        .collect();
    assert_eq!(premigrate_files.len(), 1);

    let restored = lib.restore(1).unwrap();
    assert_eq!(
        restored.data.to_value().unwrap()["tabs"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        restored.data.to_value().unwrap()["tabs"][0]["workspaceId"],
        "default"
    );
}

#[test]
fn rotated_backups_and_db_migration() {
    let dir = TempDir::new().unwrap();
    let src_db = dir.path().join("src.db");
    let dst_db = dir.path().join("dst.db");
    let backups_dir = dir.path().join("backups");

    let seed = normalize_library(fixture(), None).unwrap();
    let lib = Library::open_with_seed(&src_db, None, None, || Ok(Some(seed))).unwrap();
    for _ in 0..4 {
        lib.create_rotated_backup(&backups_dir, 2, None).unwrap();
    }
    let kept: Vec<_> = fs::read_dir(&backups_dir).unwrap().collect();
    assert_eq!(kept.len(), 2);
    drop(lib);

    migrate_db(&src_db, &dst_db, false).unwrap();
    assert!(src_db.exists());
    let mut migrated = Library::open(&dst_db, None, None).unwrap();
    assert_eq!(
        migrated.read().unwrap().data.to_value().unwrap()["tabs"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(migrate_db(&src_db, &dst_db, false).is_err());
    migrate_db(&src_db, &dst_db, true).unwrap();
}

#[test]
fn http_api_health_assets_and_security() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("api.db");
    let runtime_path = dir.path().join("runtime.json");
    let seed = normalize_library(fixture(), None).unwrap();
    let library = Library::open_with_seed(&db_path, None, None, || Ok(Some(seed))).unwrap();

    let handle = start_server(
        library,
        ServerConfig {
            runtime_path: Some(runtime_path.clone()),
            ..ServerConfig::default()
        },
    )
    .unwrap();
    let port = handle.port();
    assert!(runtime_path.is_file());

    let health = probe_health(port).expect("health probe");
    assert_eq!(health["ok"], true);

    let (status, head, _) = http_request(port, "GET", "/", &[], None);
    assert_eq!(status, 200);
    let head_lower = head.to_ascii_lowercase();
    assert!(head_lower.contains("cache-control: no-store"));
    assert!(head_lower.contains("content-security-policy:"));

    for ws_path in [
        "/ws/test-ws-1",
        "/ws/test-ws-1/",
        "/ws/all",
        "/ws/test-ws-1/pinned",
        "/ws/test-ws-1/review",
        "/ws/test-ws-1/duplicates",
        "/ws/test-ws-1/organize",
        "/ws/test-ws-1/category/Research",
        "/ws/test-ws-1/plans/abc",
        "/organize",
        "/organize/abc",
        "/history",
        "/logins",
        "/logins/without-page",
    ] {
        let (ws_status, _, ws_body) = http_request(port, "GET", ws_path, &[], None);
        assert_eq!(ws_status, 200, "failed {ws_path}");
        assert!(ws_body.contains("<title>TabLibrary</title>"));
    }

    // RESTful workspace APIs
    let (ws_list_st, _, ws_list_body) = http_request(port, "GET", "/api/ws", &[], None);
    assert_eq!(ws_list_st, 200);
    let ws_list_json: Value = serde_json::from_str(&ws_list_body).unwrap();
    assert_eq!(ws_list_json["workspaces"][0]["url"], "/ws/default");
    assert_eq!(ws_list_json["workspaces"][0]["pageCount"], 2);

    let (ws_one_st, _, ws_one_body) = http_request(port, "GET", "/api/ws/default", &[], None);
    assert_eq!(ws_one_st, 200);
    let ws_one_json: Value = serde_json::from_str(&ws_one_body).unwrap();
    assert_eq!(ws_one_json["tabs"].as_array().unwrap().len(), 2);

    let (ws_missing, _, _) = http_request(port, "GET", "/api/ws/missing", &[], None);
    assert_eq!(ws_missing, 404);

    let (ws_pages_st, _, ws_pages_body) = http_request(
        port,
        "GET",
        "/api/ws/default/pages?category=Research&tag=reference&pinned=false",
        &[],
        None,
    );
    assert_eq!(ws_pages_st, 200);
    let ws_pages_json: Value = serde_json::from_str(&ws_pages_body).unwrap();
    assert_eq!(ws_pages_json["total"], 1);
    assert_eq!(ws_pages_json["pages"][0]["title"], "Alpha reference");

    let (ws_exp_st, ws_exp_head, ws_exp_body) =
        http_request(port, "GET", "/api/ws/default/export", &[], None);
    assert_eq!(ws_exp_st, 200);
    assert!(
        ws_exp_head
            .to_ascii_lowercase()
            .contains("filename=\"default-tabs.json\"")
    );
    let ws_exp_json: Value = serde_json::from_str(&ws_exp_body).unwrap();
    assert_eq!(ws_exp_json["tabs"].as_array().unwrap().len(), 2);

    let (manifest_status, _, manifest_body) =
        http_request(port, "GET", "/manifest.webmanifest", &[], None);
    assert_eq!(manifest_status, 200);
    assert!(manifest_body.contains("\"TabLibrary\""));

    let (query_js_st, _, query_js_body) = http_request(port, "GET", "/query.js", &[], None);
    assert_eq!(query_js_st, 200);
    assert!(query_js_body.contains("parseStructuredQuery"));

    let (icon_status, _, icon_body) = http_request(port, "GET", "/icon.svg", &[], None);
    assert_eq!(icon_status, 200);
    assert!(icon_body.contains("<svg"));

    let (get_status, _, body) = http_request(port, "GET", "/api/library", &[], None);
    assert_eq!(get_status, 200);
    let mut initial: Value = serde_json::from_str(&body).unwrap();
    let token = initial["token"].as_str().unwrap().to_string();
    let version = initial["version"].as_str().unwrap().to_string();

    // Browser profiles config endpoint security + round-trip
    let origin_header = format!("http://127.0.0.1:{port}");
    let (bp_denied, _, _) = http_request(
        port,
        "PUT",
        "/api/browser-profiles",
        &[("Origin", &origin_header)],
        Some(r#"{"browserId":"chrome","profiles":[]}"#),
    );
    assert_eq!(bp_denied, 403);

    let (bp_invalid, _, _) = http_request(
        port,
        "PUT",
        "/api/browser-profiles",
        &[("Origin", &origin_header), ("X-Library-Token", &token)],
        Some(r#"{"browserId":"chrome","profiles":[{"id":"../bad","name":"Nope"}]}"#),
    );
    assert_eq!(bp_invalid, 400);

    let (bp_saved_st, _, bp_saved_body) = http_request(
        port,
        "PUT",
        "/api/browser-profiles",
        &[("Origin", &origin_header), ("X-Library-Token", &token)],
        Some(
            r#"{"browserId":"chrome","profiles":[{"id":"Default","name":"Personal","email":"me@test.local"},{"id":"Profile 2","name":"Work"}]}"#,
        ),
    );
    assert_eq!(bp_saved_st, 200);
    let bp_saved_json: Value = serde_json::from_str(&bp_saved_body).unwrap();
    assert_eq!(
        bp_saved_json["configuredProfiles"]["chrome"]
            .as_array()
            .unwrap()
            .len(),
        2
    );

    let (browsers_st, _, browsers_body) = http_request(port, "GET", "/api/browsers", &[], None);
    assert_eq!(browsers_st, 200);
    let browsers_json: Value = serde_json::from_str(&browsers_body).unwrap();
    assert_eq!(
        browsers_json["configuredProfiles"]["chrome"][1]["id"],
        "Profile 2"
    );

    // Granular single-page CRUD + structured query operators
    let (add_denied, _, _) = http_request(
        port,
        "POST",
        "/api/ws/default/pages",
        &[("Origin", &format!("http://127.0.0.1:{port}"))],
        Some(r#"{"title":"Denied","url":"https://docs.github.com/denied"}"#),
    );
    assert_eq!(add_denied, 403);

    let (add_bad, _, _) = http_request(
        port,
        "POST",
        "/api/ws/default/pages",
        &[
            ("Origin", &format!("http://127.0.0.1:{port}")),
            ("X-Library-Token", &token),
        ],
        Some(r#"{"title":"Missing URL"}"#),
    );
    assert_eq!(add_bad, 400);

    let (add_ok, _, add_body) = http_request(
        port,
        "POST",
        "/api/ws/default/pages",
        &[
            ("Origin", &format!("http://127.0.0.1:{port}")),
            ("X-Library-Token", &token),
        ],
        Some(
            r##"{"title":"GitHub Actions Guide","url":"https://docs.github.com/en/actions","category":"Developer Tools","tags":["#ci","docs"],"pinned":true}"##,
        ),
    );
    assert_eq!(add_ok, 201);
    let added: Value = serde_json::from_str(&add_body).unwrap();
    let page_id = added["page"]["libraryId"].as_str().unwrap().to_string();
    let v_after_add = added["version"].as_str().unwrap().to_string();
    assert_eq!(added["page"]["tags"], json!(["ci", "docs"]));
    assert!(
        added["page"]["savedAt"]
            .as_str()
            .is_some_and(|t| t.ends_with('Z'))
    );

    let (get_page_st, _, get_page_body) = http_request(
        port,
        "GET",
        &format!("/api/ws/default/pages/{page_id}"),
        &[],
        None,
    );
    assert_eq!(get_page_st, 200);
    let get_page_json: Value = serde_json::from_str(&get_page_body).unwrap();
    assert_eq!(get_page_json["page"]["title"], "GitHub Actions Guide");

    let (patch_conflict, _, _) = http_request(
        port,
        "PATCH",
        &format!("/api/ws/default/pages/{page_id}"),
        &[
            ("Origin", &format!("http://127.0.0.1:{port}")),
            ("X-Library-Token", &token),
            ("If-Match", &format!("\"{version}\"")),
        ],
        Some(r#"{"category":"Stale"}"#),
    );
    assert_eq!(patch_conflict, 409);

    let (patch_ok, _, patch_body) = http_request(
        port,
        "PATCH",
        &format!("/api/ws/default/pages/{page_id}"),
        &[
            ("Origin", &format!("http://127.0.0.1:{port}")),
            ("X-Library-Token", &token),
            ("If-Match", &v_after_add),
        ],
        Some(r##"{"addTags":["stale","#deploy"],"removeTags":["docs"],"pinned":false}"##),
    );
    assert_eq!(patch_ok, 200);
    let patched: Value = serde_json::from_str(&patch_body).unwrap();
    let v_after_patch = patched["version"].as_str().unwrap().to_string();
    assert_eq!(patched["page"]["tags"], json!(["ci", "stale", "deploy"]));
    assert_eq!(patched["page"]["category"], "Developer Tools");
    assert!(patched["page"].get("pinned").is_none());

    let (q_st, _, q_body) = http_request(
        port,
        "GET",
        "/api/ws/default/pages?q=site:github.com%20is:stale%20cat:developer%20-is:pinned",
        &[],
        None,
    );
    assert_eq!(q_st, 200);
    let q_json: Value = serde_json::from_str(&q_body).unwrap();
    assert_eq!(q_json["total"], 1);
    assert_eq!(q_json["pages"][0]["libraryId"], page_id);

    let (del_ok, _, del_body) = http_request(
        port,
        "DELETE",
        &format!("/api/ws/default/pages/{page_id}?version={v_after_patch}"),
        &[
            ("Origin", &format!("http://127.0.0.1:{port}")),
            ("X-Library-Token", &token),
        ],
        None,
    );
    assert_eq!(del_ok, 200);
    let deleted: Value = serde_json::from_str(&del_body).unwrap();
    assert_eq!(deleted["deleted"], true);
    let v_after_delete = deleted["version"].as_str().unwrap().to_string();

    let (missing_page_st, _, _) = http_request(
        port,
        "GET",
        &format!("/api/ws/default/pages/{page_id}"),
        &[],
        None,
    );
    assert_eq!(missing_page_st, 404);

    let (hist_st, _, hist_body) = http_request(port, "GET", "/api/history?limit=5", &[], None);
    assert_eq!(hist_st, 200);
    let hist_json: Value = serde_json::from_str(&hist_body).unwrap();
    assert_eq!(hist_json["entries"][0]["label"], "Before API delete page");
    assert_eq!(hist_json["entries"][1]["label"], "Before API update page");
    assert_eq!(hist_json["entries"][2]["label"], "Before API add page");

    let version = v_after_delete;
    let ws_id = initial["data"]["workspaces"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();

    initial["data"]["tabs"].as_array_mut().unwrap().push(json!({
        "libraryId": "added-1",
        "workspaceId": ws_id,
        "title": "Added page",
        "url": "https://example.test/added",
        "category": "Inbox",
        "tags": [],
        "groupId": -1
    }));
    let put_body = serde_json::to_string(&json!({
        "data": initial["data"],
        "version": version
    }))
    .unwrap();

    // Missing token -> 403
    let origin = format!("http://127.0.0.1:{port}");
    let (denied_status, _, _) = http_request(
        port,
        "PUT",
        "/api/library",
        &[("Origin", &origin)],
        Some(&put_body),
    );
    assert_eq!(denied_status, 403);

    // Bad origin -> 403
    let (bad_origin, _, _) = http_request(
        port,
        "PUT",
        "/api/library",
        &[("Origin", "https://evil.test"), ("X-Library-Token", &token)],
        Some(&put_body),
    );
    assert_eq!(bad_origin, 403);

    // Valid PUT -> 200
    let (ok_status, _, saved_body) = http_request(
        port,
        "PUT",
        "/api/library",
        &[("Origin", &origin), ("X-Library-Token", &token)],
        Some(&put_body),
    );
    assert_eq!(ok_status, 200);
    let saved: Value = serde_json::from_str(&saved_body).unwrap();
    assert_eq!(saved["data"]["tabs"].as_array().unwrap().len(), 3);

    // Stale version -> 409
    let (conflict_status, _, _) = http_request(
        port,
        "PUT",
        "/api/library",
        &[("Origin", &origin), ("X-Library-Token", &token)],
        Some(&put_body),
    );
    assert_eq!(conflict_status, 409);

    // /api/open requires token and validates HTTP(S) URLs cleanly without launching a browser
    let (open_denied, _, _) = http_request(
        port,
        "POST",
        "/api/open",
        &[("Origin", &origin)],
        Some(r#"{"urls":["https://example.test"]}"#),
    );
    assert_eq!(open_denied, 403);

    for bad_open in [
        json!({ "urls": [] }),
        json!({ "urls": ["file:///etc/passwd"] }),
        json!({ "urls": ["javascript:alert(1)"] }),
        json!({ "urls": ["https://example.test"], "newWindow": "yes" }),
        json!({ "urls": (0..51).map(|i| format!("https://example.test/{i}")).collect::<Vec<_>>() }),
    ] {
        let body = serde_json::to_string(&bad_open).unwrap();
        let (st, _, _) = http_request(
            port,
            "POST",
            "/api/open",
            &[("Origin", &origin), ("X-Library-Token", &token)],
            Some(&body),
        );
        assert_eq!(st, 400, "expected 400 for {body}");
    }

    handle.shutdown();
    handle.join();
    assert!(!runtime_path.exists());
}

#[test]
fn launchd_plist_and_open_url_formatting() {
    let plist = render_launchd_plist(
        Path::new("/usr/local/bin/tablibrary"),
        8765,
        Path::new("/Users/me/Library/Logs/TabLibrary/server.log"),
        Some(Path::new("/Users/me/Custom&Home")),
    );
    assert!(plist.contains("<string>com.nuewlabs.tablibrary</string>"));
    assert!(plist.contains("<string>/usr/local/bin/tablibrary</string>"));
    assert!(plist.contains("<string>8765</string>"));
    assert!(plist.contains("<key>TABLIBRARY_HOME</key>"));
    assert!(plist.contains("<string>/Users/me/Custom&amp;Home</string>"));
    // The server rotates its own log, so launchd passes the path to it.
    assert!(plist.contains(
        "<string>--background-log</string>\n    <string>/Users/me/Library/Logs/TabLibrary/server.log</string>"
    ));
    assert!(plist.contains("<key>ExitTimeOut</key>"));

    assert_eq!(dashboard_url(8765, None, None), "http://localhost:8765/");
    assert_eq!(
        dashboard_url(8765, Some("client-a"), Some("tag:aws deploy")),
        "http://localhost:8765/ws/client-a?q=tag%3Aaws+deploy"
    );
}

#[test]
fn task_scheduler_xml_quotes_and_escapes_arguments() {
    let xml = render_task_scheduler_xml(
        Path::new(r"C:\Program Files\TabLibrary\tablibrary.exe"),
        8765,
        Path::new(r"C:\Users\me\AppData\Local\TabLibrary\server.log"),
        Some(Path::new(r"D:\Data & Notes\")),
        r"PC\me",
    );
    assert!(xml.contains(r"<Command>C:\Program Files\TabLibrary\tablibrary.exe</Command>"));
    assert!(xml.contains(
        r#"<Arguments>serve --port 8765 --background-log &quot;C:\Users\me\AppData\Local\TabLibrary\server.log&quot; --data-dir &quot;D:\Data &amp; Notes\\&quot;</Arguments>"#
    ));
    assert_eq!(xml.matches(r"<UserId>PC\me</UserId>").count(), 2);
    assert!(xml.contains("<LogonType>InteractiveToken</LogonType>"));
    assert!(xml.contains("<RestartOnFailure>"));
}

#[test]
fn dev_mode_serves_disk_assets_and_concurrent_wal_reads() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("dev.db");
    let seed = normalize_library(fixture(), None).unwrap();
    let library = Library::open_with_seed(&db_path, None, None, || Ok(Some(seed))).unwrap();

    let handle = start_server(
        library,
        ServerConfig {
            assets_dir: Some(Path::new(env!("CARGO_MANIFEST_DIR")).to_path_buf()),
            ..ServerConfig::default()
        },
    )
    .unwrap();
    let port = handle.port();

    let (index_status, _, index_body) = http_request(port, "GET", "/", &[], None);
    assert_eq!(index_status, 200);
    assert!(index_body.contains("<title>TabLibrary</title>"));

    let (health_status, _, health_body) = http_request(port, "GET", "/api/health", &[], None);
    assert_eq!(health_status, 200);
    assert!(health_body.contains("\"ok\":true"));

    let reader = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let count_before: i64 = reader
        .query_row("SELECT COUNT(*) FROM pages", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count_before, 2);

    let (_, _, raw_lib) = http_request(port, "GET", "/api/library", &[], None);
    let mut initial: Value = serde_json::from_str(&raw_lib).unwrap();
    let token = initial["token"].as_str().unwrap().to_string();
    let version = initial["version"].as_str().unwrap().to_string();
    let ws_id = initial["data"]["workspaces"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    initial["data"]["tabs"].as_array_mut().unwrap().push(json!({
        "libraryId": "wal-page",
        "workspaceId": ws_id,
        "title": "WAL concurrent",
        "url": "https://example.test/wal",
        "category": "Ops",
        "tags": [],
        "groupId": -1
    }));
    let origin = format!("http://127.0.0.1:{port}");
    let body = serde_json::to_string(&json!({
        "data": initial["data"],
        "version": version
    }))
    .unwrap();
    let (put_status, _, _) = http_request(
        port,
        "PUT",
        "/api/library",
        &[("Origin", &origin), ("X-Library-Token", &token)],
        Some(&body),
    );
    assert_eq!(put_status, 200);

    let count_after: i64 = reader
        .query_row("SELECT COUNT(*) FROM pages", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count_after, 3);

    handle.shutdown();
    handle.join();
}

#[test]
fn extension_staging_writes_bundle_and_custom_port() {
    let dir = TempDir::new().unwrap();
    let ext_dir = dir.path().join("extension");
    stage_extension(&ext_dir, 9123).unwrap();

    for rel in [
        "manifest.json",
        "config.js",
        "background.js",
        "popup.html",
        "popup.css",
        "popup.js",
        "icons/icon-16.png",
        "icons/icon-32.png",
        "icons/icon-48.png",
        "icons/icon-128.png",
    ] {
        assert!(ext_dir.join(rel).is_file(), "missing {rel}");
    }

    let config_js = fs::read_to_string(ext_dir.join("config.js")).unwrap();
    assert_eq!(
        config_js,
        "// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors\n\
         // SPDX-License-Identifier: AGPL-3.0-only\n\
         \n\
         export const DEFAULT_PORT = 9123;\n"
    );

    let manifest: Value =
        serde_json::from_str(&fs::read_to_string(ext_dir.join("manifest.json")).unwrap()).unwrap();
    assert!(manifest.get("host_permissions").is_none());
    assert!(manifest["key"].as_str().unwrap().len() > 100);
    assert_eq!(manifest["action"]["default_popup"], "popup.html");
}

#[test]
fn history_snapshots_migration_export_restore_and_delete() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("legacy-hist.db");

    // Create a DB whose `history` table lacks the `label` column to verify migration
    let sql = Connection::open(&db_path).unwrap();
    sql.execute_batch(
        r#"
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE workspaces (
          id TEXT PRIMARY KEY,
          position INTEGER NOT NULL,
          name TEXT NOT NULL,
          color INTEGER,
          archived INTEGER NOT NULL DEFAULT 0,
          extra TEXT NOT NULL CHECK (json_valid(extra))
        );
        CREATE TABLE tab_groups (
          id INTEGER PRIMARY KEY,
          position INTEGER NOT NULL,
          title TEXT,
          color TEXT,
          extra TEXT NOT NULL CHECK (json_valid(extra))
        );
        CREATE TABLE pages (
          library_id TEXT PRIMARY KEY,
          position INTEGER NOT NULL,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          title TEXT,
          url TEXT,
          category TEXT NOT NULL,
          group_id INTEGER REFERENCES tab_groups(id),
          pinned INTEGER,
          extra TEXT NOT NULL CHECK (json_valid(extra))
        );
        CREATE TABLE page_tags (
          library_id TEXT NOT NULL REFERENCES pages(library_id) ON DELETE CASCADE,
          position INTEGER NOT NULL,
          tag TEXT NOT NULL,
          PRIMARY KEY (library_id, position)
        );
        CREATE TABLE history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          revision INTEGER NOT NULL,
          saved_at TEXT NOT NULL,
          document TEXT NOT NULL
        );
        INSERT INTO meta (key, value) VALUES ('revision', '2'), ('document', '{"schemaVersion":1}');
        INSERT INTO workspaces (id, position, name, color, archived, extra)
        VALUES ('default', 0, 'Default', NULL, 0, '{}');
        INSERT INTO pages (library_id, position, workspace_id, title, url, category, group_id, pinned, extra)
        VALUES ('p1', 0, 'default', 'One', 'https://example.test/1', 'Research', NULL, 0, '{}');
        "#,
    )
    .unwrap();
    sql.execute(
        "INSERT INTO history (revision, saved_at, document) VALUES (1, '2026-11-21T00:00:00Z', ?1)",
        [serde_json::to_string(&normalize_library(fixture(), None).unwrap()).unwrap()],
    )
    .unwrap();
    drop(sql);

    let library = Library::open(&db_path, None, None).unwrap();
    let handle = start_server(library, ServerConfig::default()).unwrap();
    let port = handle.port();
    let origin = format!("http://127.0.0.1:{port}");

    // Static /organizer.js is served
    let (org_status, _, org_body) = http_request(port, "GET", "/organizer.js", &[], None);
    assert_eq!(org_status, 200);
    assert!(org_body.contains("canonicalUrlKey"));

    // Read token and current state
    let (_, _, raw_lib) = http_request(port, "GET", "/api/library", &[], None);
    let mut lib_state: Value = serde_json::from_str(&raw_lib).unwrap();
    let token = lib_state["token"].as_str().unwrap().to_string();
    let version = lib_state["version"].as_str().unwrap().to_string();

    // GET /api/history lists pre-migration unlabeled snapshot cleanly
    let (hist_status, _, hist_body) = http_request(port, "GET", "/api/history", &[], None);
    assert_eq!(hist_status, 200);
    let hist_json: Value = serde_json::from_str(&hist_body).unwrap();
    assert_eq!(hist_json["entries"].as_array().unwrap().len(), 1);
    assert_eq!(hist_json["entries"][0]["label"], Value::Null);

    // PUT /api/library with snapshotLabel returns snapshotId and saves label
    lib_state["data"]["tabs"][0]["category"] = json!("Engineering");
    let put_body = serde_json::to_string(&json!({
        "data": lib_state["data"],
        "version": version,
        "snapshotLabel": "Before AI organize · Default"
    }))
    .unwrap();
    let (put_status, _, put_resp) = http_request(
        port,
        "PUT",
        "/api/library",
        &[("Origin", &origin), ("X-Library-Token", &token)],
        Some(&put_body),
    );
    assert_eq!(put_status, 200);
    let put_json: Value = serde_json::from_str(&put_resp).unwrap();
    let labeled_id = put_json["snapshotId"].as_i64().unwrap();

    // POST /api/history requires token and validates length <= 120
    let (no_tok, _, _) = http_request(
        port,
        "POST",
        "/api/history",
        &[("Origin", &origin)],
        Some(r#"{"label":"Manual"}"#),
    );
    assert_eq!(no_tok, 403);

    let long_label = "a".repeat(121);
    let (too_long, _, _) = http_request(
        port,
        "POST",
        "/api/history",
        &[("Origin", &origin), ("X-Library-Token", &token)],
        Some(&serde_json::to_string(&json!({ "label": long_label })).unwrap()),
    );
    assert_eq!(too_long, 400);

    let (post_status, _, post_body) = http_request(
        port,
        "POST",
        "/api/history",
        &[("Origin", &origin), ("X-Library-Token", &token)],
        Some(r#"{"label":"Manual Checkpoint"}"#),
    );
    assert_eq!(post_status, 201);
    let post_json: Value = serde_json::from_str(&post_body).unwrap();
    assert_eq!(post_json["entry"]["label"], "Manual Checkpoint");
    let manual_id = post_json["entry"]["id"].as_i64().unwrap();

    // GET /api/history/:id/export returns JSON with Content-Disposition attachment
    let (exp_status, exp_head, exp_body) = http_request(
        port,
        "GET",
        &format!("/api/history/{labeled_id}/export"),
        &[],
        None,
    );
    assert_eq!(exp_status, 200);
    assert!(exp_head.to_ascii_lowercase().contains(&format!(
        "filename=\"tablibrary-snapshot-{labeled_id}.json\""
    )));
    let exp_doc: Value = serde_json::from_str(&exp_body).unwrap();
    assert_eq!(exp_doc["tabs"][0]["category"], "Research");

    let (exp_missing, _, _) = http_request(port, "GET", "/api/history/99999/export", &[], None);
    assert_eq!(exp_missing, 404);

    // POST /api/history/:id/restore requires token, restores, and labels pre-restore snapshot
    let (res_no_tok, _, _) = http_request(
        port,
        "POST",
        &format!("/api/history/{labeled_id}/restore"),
        &[("Origin", &origin)],
        None,
    );
    assert_eq!(res_no_tok, 403);

    let (res_status, _, res_body) = http_request(
        port,
        "POST",
        &format!("/api/history/{labeled_id}/restore"),
        &[("Origin", &origin), ("X-Library-Token", &token)],
        None,
    );
    assert_eq!(res_status, 200);
    let res_json: Value = serde_json::from_str(&res_body).unwrap();
    assert_eq!(res_json["data"]["tabs"][0]["category"], "Research");
    let pre_restore_id = res_json["snapshotId"].as_i64().unwrap();

    let (_, _, hist_after_restore) = http_request(port, "GET", "/api/history", &[], None);
    let entries_after: Value = serde_json::from_str(&hist_after_restore).unwrap();
    let pre_entry = entries_after["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["id"].as_i64() == Some(pre_restore_id))
        .unwrap();
    assert_eq!(
        pre_entry["label"],
        format!("Before restoring snapshot #{labeled_id}")
    );

    // DELETE /api/history/:id requires token and deletes entry
    let (del_no_tok, _, _) = http_request(
        port,
        "DELETE",
        &format!("/api/history/{manual_id}"),
        &[("Origin", &origin)],
        None,
    );
    assert_eq!(del_no_tok, 403);

    let (del_status, _, _) = http_request(
        port,
        "DELETE",
        &format!("/api/history/{manual_id}"),
        &[("Origin", &origin), ("X-Library-Token", &token)],
        None,
    );
    assert_eq!(del_status, 200);

    let (del_again, _, _) = http_request(
        port,
        "DELETE",
        &format!("/api/history/{manual_id}"),
        &[("Origin", &origin), ("X-Library-Token", &token)],
        None,
    );
    assert_eq!(del_again, 404);

    handle.shutdown();
    handle.join();
}

#[test]
fn organizer_canonical_dedup_domain_clusters_and_validation() {
    assert_eq!(
        canonical_url_key("http://Example.COM:80/docs/guide/?utm_source=x&id=2"),
        canonical_url_key("https://example.com/docs/guide?id=2&fbclid=abc")
    );
    assert!(is_search_engine_host("www.google.com"));
    assert!(is_search_engine_host("google.co.uk"));
    assert!(is_search_engine_host("perplexity.ai"));
    assert!(!is_search_engine_host("jira.acme.test"));

    let tabs = vec![
        json!({
            "libraryId": "p1",
            "workspaceId": "default",
            "title": "PROJ-1",
            "url": "https://jira.acme.test/browse/PROJ-1?token=secret",
            "category": "Needs Review",
            "tags": []
        }),
        json!({
            "libraryId": "p2",
            "workspaceId": "default",
            "title": "PROJ-2",
            "url": "https://jira.acme.test/browse/PROJ-2",
            "category": "Needs Review",
            "tags": ["jira"]
        }),
        json!({
            "libraryId": "p3",
            "workspaceId": "default",
            "title": "PROJ-3",
            "url": "https://jira.acme.test/browse/PROJ-3",
            "category": "Pinned",
            "tags": []
        }),
        json!({
            "libraryId": "p3-dup",
            "workspaceId": "default",
            "title": "PROJ-3",
            "url": "http://jira.acme.test/browse/PROJ-3/?utm_source=slack",
            "category": "Needs Review",
            "tags": []
        }),
        json!({
            "libraryId": "g1",
            "workspaceId": "default",
            "title": "rust sqlite - Google Search",
            "url": "https://www.google.com/search?q=rust+sqlite",
            "category": "Needs Review",
            "tags": []
        }),
        json!({
            "libraryId": "g2",
            "workspaceId": "default",
            "title": "axum routes - Google Search",
            "url": "https://www.google.com/search?q=axum+routes",
            "category": "Needs Review",
            "tags": []
        }),
        json!({
            "libraryId": "g3",
            "workspaceId": "default",
            "title": "k8s probes - Google Search",
            "url": "https://www.google.com/search?q=k8s+probes",
            "category": "Needs Review",
            "tags": []
        }),
    ];

    let tabs = typed_pages(&Value::Array(tabs));
    let tab_refs: Vec<&Page> = tabs.iter().collect();
    let (exact_dups, unique_tabs) = detect_exact_duplicates(&tab_refs);
    assert_eq!(exact_dups.len(), 1);
    assert_eq!(exact_dups[0].library_id, "p3-dup");
    assert_eq!(exact_dups[0].duplicate_of_library_id, "p3");

    let clusters = detect_domain_clusters(&unique_tabs, 3);
    assert_eq!(clusters, vec![("jira.acme.test".to_string(), 3)]);

    let mut group_names = HashMap::new();
    group_names.insert(9i64, "Q4 Sprint".to_string());
    let mut tab_with_group = tabs[0].clone();
    tab_with_group.group_id = 9;
    let sanitized = sanitize_page_for_mcp(&tab_with_group, true, Some(&group_names));
    assert_eq!(sanitized["host"], "jira.acme.test");
    assert_eq!(sanitized["path"], "/browse/PROJ-1");
    assert_eq!(sanitized["group"], "Q4 Sprint");
    assert!(!sanitized.to_string().contains("secret"));
}

#[test]
fn a_library_kept_out_of_ai_appears_in_no_mcp_response() {
    let dir = TempDir::new().unwrap();
    let page = |id: &str, ws: &str, category: &str, group: i64| {
        json!({ "libraryId": id, "workspaceId": ws, "title": format!("{id} title"),
            "url": format!("https://{id}.example/shared"), "category": category,
            "tags": [format!("{id}-tag")], "groupId": group })
    };
    let seed = normalize_library(
        json!({
            "schemaVersion": 1,
            "workspaces": [
                { "id": "open", "name": "Open", "archived": false },
                { "id": "secret", "name": "Canary Client", "archived": false, "keepOutOfAi": true }
            ],
            "groups": [{ "id": 5, "title": "Canary Group" }],
            "tabs": [page("open-1", "open", "Email", -1), page("canary-1", "secret", "Canary Topic", 5)]
        }),
        None,
    )
    .unwrap();
    let library =
        Library::open_with_seed(&dir.path().join("mcp.db"), None, None, || Ok(Some(seed))).unwrap();
    let before = {
        let mut library = Library::connect(&library.handle()).unwrap();
        library.read().unwrap().version
    };
    let mut mcp = McpServer::new(library, 8765, true);
    let mut call = |name: &str, arguments: Value| {
        mcp.handle_json_rpc(
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": { "name": name, "arguments": arguments } })
            .to_string(),
        )
        .unwrap()
        .to_lowercase()
    };
    let update = json!([{ "libraryId": "canary-1", "category": "Email" }]);
    for (name, arguments, refused) in [
        ("list_workspaces", json!({}), false),
        (
            "next_organize_batch",
            json!({ "workspaceIds": ["secret"], "scope": "all" }),
            true,
        ),
        ("next_organize_batch", json!({ "scope": "all" }), false),
        (
            "submit_organize_batch",
            json!({ "pages": [{ "id": "p2" }] }),
            false,
        ),
        ("search_pages", json!({ "query": "" }), false),
        ("search_pages", json!({ "query": "canary" }), false),
        ("search_pages", json!({ "workspaceId": "secret" }), false),
        (
            "get_workspace_summary",
            json!({ "workspaceId": "open" }),
            false,
        ),
        (
            "get_workspace_pages",
            json!({ "workspaceId": "open" }),
            false,
        ),
        (
            "get_workspace_summary",
            json!({ "workspaceId": "secret" }),
            true,
        ),
        (
            "get_workspace_pages",
            json!({ "workspaceId": "secret" }),
            true,
        ),
        (
            "stage_organization_plan",
            json!({ "workspaceId": "secret", "updates": update }),
            true,
        ),
        (
            "apply_organization_plan",
            json!({ "workspaceId": "secret", "updates": update }),
            true,
        ),
        (
            "add_page",
            json!({ "workspaceId": "secret", "url": "https://new.example/" }),
            true,
        ),
    ] {
        let reply = call(name, arguments);
        // A refusal names only what the caller sent.
        assert!(
            !reply.replace("query", "").contains("canary client"),
            "{name}: {reply}"
        );
        assert!(
            !reply.contains("canary topic") && !reply.contains("canary group"),
            "{name}: {reply}"
        );
        assert!(
            !reply.contains("canary-1 title") && !reply.contains("canary-1-tag"),
            "{name}: {reply}"
        );
        assert_eq!(reply.contains("not found"), refused, "{name}: {reply}");
    }
    let state = mcp.library_mut().read().unwrap();
    assert_eq!(state.version, before);
    assert!(state.data.workspaces[1].keep_out_of_ai);
}

#[test]
fn an_ai_app_organizes_in_batches_and_the_person_applies() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("run.db");
    let mut tabs: Vec<Value> = (0..6)
        .map(|n| {
            json!({ "libraryId": format!("p{n}"), "workspaceId": "w", "title": format!("Page {n}"),
                "url": format!("https://site{n}.example/"), "category": "Inbox", "tags": [], "groupId": -1 })
        })
        .collect();
    tabs.push(
        json!({ "libraryId": "dup", "workspaceId": "w", "title": "Page 0",
        "url": "https://site0.example/?utm_source=x", "category": "Inbox", "tags": [], "groupId": -1 }),
    );
    let seed = normalize_library(
        json!({ "schemaVersion": 1, "groups": [], "tabs": tabs,
            "sharedCategories": [{ "name": "Email" }],
            "workspaces": [{ "id": "w", "name": "Work", "archived": false }] }),
        None,
    )
    .unwrap();
    let library = Library::open_with_seed(&db_path, None, None, || Ok(Some(seed))).unwrap();
    let mut mcp = McpServer::new(library, 8765, false);
    let mut call = |name: &str, arguments: Value| -> Value {
        let reply = mcp
            .handle_json_rpc(
                &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                    "params": { "name": name, "arguments": arguments } })
                .to_string(),
            )
            .unwrap();
        let reply: Value = serde_json::from_str(&reply).unwrap();
        let text = reply["result"]["content"][0]["text"].as_str().unwrap();
        serde_json::from_str(text).unwrap_or_else(|_| json!({ "error": text }))
    };
    assert!(call("submit_organize_batch", json!({ "pages": [] }))["error"].is_string());
    let first = call("next_organize_batch", json!({}));
    assert_eq!(first["batch"]["pages"].as_array().unwrap().len(), 6);
    assert_eq!(first["complete"], false);
    let answers: Vec<Value> = first["batch"]["pages"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .map(|(n, page)| {
            json!({ "id": page["id"], "category": if n < 3 { "Launch" } else { "email" },
                "tags": if n == 5 { json!("bad") } else { json!(["t"]) } })
        })
        .collect();
    let sent = call("submit_organize_batch", json!({ "pages": answers }));
    assert_eq!(sent["result"]["accepted"], 5);
    assert_eq!(sent["complete"], false);
    let rest = call("next_organize_batch", json!({}));
    assert_eq!(rest["batch"]["pages"].as_array().unwrap().len(), 1);
    assert_eq!(rest["batch"]["proposedCategories"], json!(["Launch"]));
    let last = json!([{ "id": rest["batch"]["pages"][0]["id"], "category": "Email" }]);
    let done = call("submit_organize_batch", json!({ "pages": last }));
    assert_eq!(done["complete"], true);
    let review_url = done["reviewUrl"].as_str().unwrap();
    let run_id = review_url.rsplit('/').next().unwrap().to_string();
    drop(mcp);

    let library = Library::open(&db_path, None, None).unwrap();
    let handle = start_server(library, ServerConfig::default()).unwrap();
    let port = handle.port();
    let origin = format!("http://127.0.0.1:{port}");
    let (_, _, raw) = http_request(port, "GET", "/api/library", &[], None);
    let raw: Value = serde_json::from_str(&raw).unwrap();
    let auth = [
        ("Origin", origin.as_str()),
        ("X-Library-Token", raw["token"].as_str().unwrap()),
        ("Content-Type", "application/json"),
    ];
    let post = |path: &str, body: Value| {
        let (status, _, body) = http_request(port, "POST", path, &auth, Some(&body.to_string()));
        (status, serde_json::from_str::<Value>(&body).unwrap())
    };
    // One run at a time, until it is applied or discarded.
    let again = json!({ "workspaceIds": ["w"], "scope": "all" });
    assert_eq!(post("/api/organize/runs", again.clone()).0, 409);
    let (_, preview) = post("/api/organize/preview", again.clone());
    assert_eq!(preview["pages"], 6);
    assert_eq!(preview["exactDuplicates"], 1);

    let (_, review) = post("/api/organize/review", json!({ "runId": run_id }));
    let review = &review["review"];
    assert_eq!(review["newCategories"][0]["name"], "Launch");
    let ids = |pages: &Value| -> Vec<String> {
        let pages = pages.as_array().unwrap().iter();
        pages
            .map(|p| p["libraryId"].as_str().unwrap().to_string())
            .collect()
    };
    let mut pages = ids(&review["filing"][0]["pages"]);
    pages.extend(ids(&review["newCategories"][0]["pages"]));
    let (status, applied) = post(
        "/api/organize/apply",
        json!({ "runId": run_id, "decisions": {
            "newCategories": [{ "name": "Launch", "choice": "local" }],
            "pages": pages,
            "remove": ids(&review["exactDuplicates"])
        } }),
    );
    assert_eq!(status, 200, "{applied}");
    assert_eq!(
        applied["applied"],
        json!({ "renamed": 0, "filed": 6, "removed": 1, "skipped": 0 })
    );
    assert!(applied["library"]["snapshotId"].is_number());
    let (_, _, status) = http_request(port, "GET", "/api/organize", &[], None);
    assert_eq!(status, r#"{"client":null,"runs":[]}"#);

    // Copy and paste runs through the same checks.
    let (_, started) = post("/api/organize/runs", again);
    let batch_path = format!(
        "/api/organize/runs/{}/batch",
        started["run"]["id"].as_str().unwrap()
    );
    let (_, _, batch) = http_request(port, "GET", &batch_path, &[], None);
    assert!(batch.contains("Reply with one JSON object"));
    let reply = "Sure: {\"pages\":[{\"id\":\"p1\",\"category\":\"Email\"},{\"id\":\"p77\"}]}";
    let (_, checked) = post(&batch_path, json!({ "reply": reply }));
    assert_eq!(checked["result"]["accepted"], 1);
    assert_eq!(checked["result"]["invalid"][0]["id"], "p77");
    assert_eq!(checked["pages"], 5);
    assert_eq!(post(&batch_path, json!({ "reply": "sorry" })).0, 400);
    handle.shutdown();
    handle.join();
}

#[test]
fn pending_plans_become_runs_when_the_database_is_upgraded() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("plans.db");
    let page = |id: &str| {
        json!({ "libraryId": id, "workspaceId": "w", "title": id, "tags": ["a"],
            "url": format!("https://{id}.example/"), "category": "Inbox", "groupId": -1 })
    };
    let seed = normalize_library(
        json!({ "schemaVersion": 1, "groups": [], "tabs": [page("one"), page("two"), page("three")],
            "sharedCategories": [{ "name": "Email" }],
            "workspaces": [{ "id": "w", "name": "Work", "archived": false }] }),
        None,
    )
    .unwrap();
    let library = Library::open_with_seed(&db_path, None, None, || Ok(Some(seed))).unwrap();
    // Put the database back to how version 1 left it.
    let plan = json!({
        "updates": [{ "libraryId": "one", "oldCategory": "Inbox", "newCategory": "Email",
            "oldTags": ["a"], "newTags": ["b"] }],
        "removals": [
            { "libraryId": "two", "reason": "Broken", "duplicateOfLibraryId": null, "source": "ai" },
            { "libraryId": "three", "reason": "Same", "duplicateOfLibraryId": "one", "source": "exact" }
        ]
    });
    let raw = library.connection();
    raw.execute_batch(
        "DROP TABLE organize_same_names; DROP TABLE organize_pages; DROP TABLE organize_runs;
         CREATE TABLE staged_plans (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL,
           created_at TEXT NOT NULL, summary TEXT NOT NULL, plan_json TEXT NOT NULL);
         PRAGMA user_version = 1;",
    )
    .unwrap();
    raw.execute(
        "INSERT INTO staged_plans VALUES ('old-plan', 'w', ?1, 'Tidy', ?2)",
        [now_iso_utc(), plan.to_string()],
    )
    .unwrap();
    drop(library);

    let mut library = Library::open(&db_path, None, None).unwrap();
    let (doc, run) = tablibrary::organize::load_run(&mut library, "old-plan").unwrap();
    let review = tablibrary::organize::build_review(&doc, Some(&run), None);
    assert_eq!(review.filing[0].category, "Email");
    assert_eq!(review.filing[0].pages[0].library_id, "one");
    assert_eq!(review.suggested_removals[0].library_id, "two");
    assert_eq!(review.suggested_removals.len(), 1);
}

#[test]
fn mcp_stdio_protocol_staged_review_and_allow_writes() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("mcp.db");
    let seed = normalize_library(
        json!({
            "schemaVersion": 1,
            "workspaces": [{ "id": "default", "name": "Default", "archived": false }],
            "groups": [{ "id": 5, "title": "Inbox Triage" }],
            "tabs": [
                {
                    "libraryId": "mail-1",
                    "workspaceId": "default",
                    "title": "Inbox - Gmail",
                    "url": "https://mail.google.com/mail/u/0/?zx=secret#inbox",
                    "category": "Needs Review",
                    "tags": [],
                    "groupId": 5
                },
                {
                    "libraryId": "mail-2",
                    "workspaceId": "default",
                    "title": "Outlook Web",
                    "url": "https://outlook.office.com/mail/inbox",
                    "category": "Needs Review",
                    "tags": [],
                    "groupId": -1
                },
                {
                    "libraryId": "mail-2-dup",
                    "workspaceId": "default",
                    "title": "Outlook Web",
                    "url": "https://outlook.office.com/mail/inbox/?utm_source=bookmark",
                    "category": "Needs Review",
                    "tags": [],
                    "groupId": -1
                }
            ]
        }),
        None,
    )
    .unwrap();

    let library = Library::open_with_seed(&db_path, None, None, || Ok(Some(seed))).unwrap();
    let mut mcp = McpServer::new(library, 8765, false);

    // Notification returns None
    assert!(
        mcp.handle_json_rpc(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
            .is_none()
    );

    // initialize
    let init: Value = serde_json::from_str(
        &mcp.handle_json_rpc(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","clientInfo":{"name":"Claude"}}}"#,
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(init["result"]["serverInfo"]["name"], "tablibrary");

    // tools/list hides write tools when allow_writes=false
    let tools: Value = serde_json::from_str(
        &mcp.handle_json_rpc(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#)
            .unwrap(),
    )
    .unwrap();
    let tool_names: Vec<&str> = tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert!(tool_names.contains(&"stage_organization_plan"));
    assert!(!tool_names.contains(&"apply_organization_plan"));

    // get_workspace_pages strips query & excludes exact duplicate
    let pages_resp: Value = serde_json::from_str(
        &mcp.handle_json_rpc(
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_workspace_pages","arguments":{"workspaceId":"default"}}}"#,
        )
        .unwrap(),
    )
    .unwrap();
    let pages_payload: Value =
        serde_json::from_str(pages_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(pages_payload["exactDuplicatesExcluded"], 1);
    assert_eq!(pages_payload["pages"].as_array().unwrap().len(), 2);
    assert_eq!(pages_payload["pages"][0]["group"], "Inbox Triage");
    assert!(!pages_payload.to_string().contains("zx=secret"));

    // prompts/get includes Email / Jira / Google guidelines
    let prompt_resp: Value = serde_json::from_str(
        &mcp.handle_json_rpc(
            r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"list_workspaces"}}"#,
        )
        .unwrap(),
    )
    .unwrap();
    assert!(prompt_resp["result"]["isError"].is_null());

    let get_prompt: Value = serde_json::from_str(
        &mcp.handle_json_rpc(
            r#"{"jsonrpc":"2.0","id":5,"method":"prompts/get","params":{"name":"organize_workspace","arguments":{"workspace":"default"}}}"#,
        )
        .unwrap(),
    )
    .unwrap();
    let prompt_text = get_prompt["result"]["messages"][0]["content"]["text"]
        .as_str()
        .unwrap();
    assert!(prompt_text.contains("Gmail"));
    assert!(prompt_text.contains("Jira"));
    assert!(prompt_text.contains("never by vendor"));
    assert!(prompt_text.contains("next_organize_batch"));

    // stage_organization_plan persists staged draft & returns reviewUrl
    let stage_resp: Value = serde_json::from_str(
        &mcp.handle_json_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 6,
                "method": "tools/call",
                "params": {
                    "name": "stage_organization_plan",
                    "arguments": {
                        "workspaceId": "default",
                        "summary": "Group Gmail and Outlook under Email",
                        "updates": [
                            { "libraryId": "mail-1", "category": "Email", "tags": ["email", "gmail"] },
                            { "libraryId": "mail-2", "category": "Email", "tags": ["email", "outlook"] },
                            { "libraryId": "gone", "category": "Email" }
                        ]
                    }
                }
            })
            .to_string(),
        )
        .unwrap(),
    )
    .unwrap();
    let stage_payload: Value =
        serde_json::from_str(stage_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let plan_id = stage_payload["planId"].as_str().unwrap().to_string();
    assert!(
        stage_payload["reviewUrl"]
            .as_str()
            .unwrap()
            .ends_with(&format!("/organize/{plan_id}"))
    );
    assert_eq!(stage_payload["removalsCount"], 1);
    assert_eq!(stage_payload["noClearFitCount"], 2, "two pages are too few");
    assert_eq!(stage_payload["invalid"][0]["id"], "gone");

    // Calling apply_organization_plan while allow_writes=false returns isError=true
    let denied_apply: Value = serde_json::from_str(
        &mcp.handle_json_rpc(
            r#"{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"apply_organization_plan","arguments":{"workspaceId":"default"}}}"#,
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(denied_apply["result"]["isError"], true);
    drop(mcp);

    // The dashboard reviews and discards the staged plan.
    let http_lib = Library::open(&db_path, None, None).unwrap();
    let handle = start_server(http_lib, ServerConfig::default()).unwrap();
    let port = handle.port();
    let origin = format!("http://127.0.0.1:{port}");
    let (_, _, lib_raw) = http_request(port, "GET", "/api/library", &[], None);
    let lib_json: Value = serde_json::from_str(&lib_raw).unwrap();
    let token = lib_json["token"].as_str().unwrap();
    let auth = [
        ("Origin", origin.as_str()),
        ("X-Library-Token", token),
        ("Content-Type", "application/json"),
    ];
    let (_, _, status) = http_request(port, "GET", "/api/organize", &[], None);
    let status: Value = serde_json::from_str(&status).unwrap();
    assert_eq!(status["runs"][0]["id"], plan_id);
    assert_eq!(status["client"]["name"], "Claude");
    let (_, _, setup) = http_request(port, "GET", "/api/organize/setup", &[], None);
    let setup: Value = serde_json::from_str(&setup).unwrap();
    assert!(setup["config"].as_str().unwrap().contains("mcpServers"));
    assert_eq!(status["runs"][0]["ready"], true);
    let body = json!({ "runId": plan_id }).to_string();
    let (st, _, review) = http_request(port, "POST", "/api/organize/review", &auth, Some(&body));
    assert_eq!(st, 200, "{review}");
    let review: Value = serde_json::from_str(&review).unwrap();
    assert_eq!(review["review"]["noClearFit"].as_array().unwrap().len(), 2);
    assert_eq!(
        review["review"]["exactDuplicates"][0]["libraryId"],
        "mail-2-dup"
    );

    let run_path = format!("/api/organize/runs/{plan_id}");
    let (denied, _, _) = http_request(port, "DELETE", &run_path, &[("Origin", &origin)], None);
    assert_eq!(denied, 403);
    let (deleted, _, _) = http_request(port, "DELETE", &run_path, &auth, None);
    assert_eq!(deleted, 200);
    handle.shutdown();
    handle.join();

    // Reopen MCP with allow_writes=true and test apply_organization_plan + add_page
    let write_lib = Library::open(&db_path, None, None).unwrap();
    let mut write_lib = write_lib;
    let state = write_lib.read().unwrap();
    let mut shared = state.data.to_value().unwrap();
    shared["sharedCategories"] = json!([{ "name": "Email" }]);
    let shared = normalize_library(shared, None).unwrap();
    write_lib.save(&shared, &state.version).unwrap();
    let mut mcp_write = McpServer::new(write_lib, 8765, true);
    let apply_resp: Value = serde_json::from_str(
        &mcp_write
            .handle_json_rpc(
                &json!({
                    "jsonrpc": "2.0",
                    "id": 8,
                    "method": "tools/call",
                    "params": {
                        "name": "apply_organization_plan",
                        "arguments": {
                            "workspaceId": "default",
                            "summary": "Group Gmail and Outlook under Email",
                            "updates": [
                                { "libraryId": "mail-1", "category": "Email", "tags": ["email"] },
                                { "libraryId": "mail-2", "category": "Email", "tags": ["email"] }
                            ]
                        }
                    }
                })
                .to_string(),
            )
            .unwrap(),
    )
    .unwrap();
    let apply_payload: Value =
        serde_json::from_str(apply_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(apply_payload["applied"], true);
    assert_eq!(apply_payload["updatedCount"], 2);
    assert_eq!(apply_payload["removedCount"], 1);
    assert_eq!(
        mcp_write.library().history(5).unwrap()[0].label.as_deref(),
        Some("Before MCP organize · Default")
    );

    let add_resp: Value = serde_json::from_str(
        &mcp_write
            .handle_json_rpc(
                r#"{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"add_page","arguments":{"workspaceId":"default","title":"Saved Docs","url":"https://docs.example.test/","category":"Docs"}}}"#,
            )
            .unwrap(),
    )
    .unwrap();
    let add_payload: Value =
        serde_json::from_str(add_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(add_payload["added"], true);
    assert_eq!(
        mcp_write
            .library_mut()
            .read()
            .unwrap()
            .data
            .to_value()
            .unwrap()["tabs"]
            .as_array()
            .unwrap()
            .len(),
        3
    );

    let cfg = render_mcp_config_snippet(Path::new("/usr/local/bin/tablibrary"), true);
    assert!(cfg.contains("\"tablibrary\""));
    assert!(cfg.contains("\"--allow-writes\""));

    // MCP search_pages supports structured operators
    let mcp_search: Value = serde_json::from_str(
        &mcp_write
            .handle_json_rpc(
                r#"{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"search_pages","arguments":{"workspaceId":"default","query":"site:mail.google.com cat:Email -is:stale"}}}"#,
            )
            .unwrap(),
    )
    .unwrap();
    let search_payload: Value =
        serde_json::from_str(mcp_search["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(search_payload["totalMatches"], 1);
    assert_eq!(search_payload["matches"][0]["libraryId"], "mail-1");

    // Rust query module unit checks
    let parsed_q = parse_query(
        r#"tag: ci, docs site:github.com -cat:"Needs Review" -is:stale localhost:8765"#,
    );
    let parsed_spaced = parse_query(
        r#"tag:ci, docs site: github.com -cat: "Needs Review" -is: stale localhost:8765"#,
    );
    assert_eq!(parsed_q, parsed_spaced);
    assert_eq!(
        parsed_q.tags,
        vec![vec!["ci".to_string(), "docs".to_string()]]
    );
    assert_eq!(parsed_q.sites, vec![vec!["github.com".to_string()]]);
    assert_eq!(
        parsed_q.neg_categories,
        vec![vec!["needs review".to_string()]]
    );
    assert_eq!(parsed_q.words, vec!["localhost:8765".to_string()]);
    assert!(parsed_q.has_structured);

    let prose_q = parse_query("what is: something");
    assert!(prose_q.states.is_empty());
    assert_eq!(
        prose_q.words,
        vec![
            "what".to_string(),
            "is:".to_string(),
            "something".to_string()
        ]
    );

    let hash_short = parse_query("#chat,docs -#stale t:ops -t:temp #123 C# # foo");
    assert_eq!(
        hash_short.tags,
        vec![
            vec!["chat".to_string(), "docs".to_string()],
            vec!["ops".to_string()]
        ]
    );
    assert_eq!(
        hash_short.neg_tags,
        vec![vec!["stale".to_string()], vec!["temp".to_string()]]
    );
    assert_eq!(
        hash_short.words,
        vec!["#123".to_string(), "c#".to_string(), "foo".to_string()]
    );

    let sample = json!([
        {
            "libraryId": "a",
            "title": "GitHub Actions",
            "url": "https://docs.github.com/actions",
            "category": "Pinned",
            "tags": ["ci"]
        },
        {
            "libraryId": "b",
            "title": "Old Note",
            "url": "https://docs.github.com/actions",
            "category": "Needs Review",
            "tags": ["stale"]
        }
    ]);
    let sample_arr = typed_pages(&sample);
    let dupes = build_url_counts(&sample_arr);
    let dupe_q = parse_query("is:dupe -is:pinned");
    assert_eq!(score_tab(&sample_arr[0], &dupe_q, &dupes), 0);
    assert!(score_tab(&sample_arr[1], &dupe_q, &dupes) > 0);

    let lib_q = parse_query("lib:default -ws:archive docs");
    assert_eq!(lib_q.libraries, vec![vec!["default".to_string()]]);
    assert_eq!(lib_q.neg_libraries, vec![vec!["archive".to_string()]]);
    assert_eq!(lib_q.words, vec!["docs".to_string()]);
    assert!(
        score_tab(
            &typed_page(&json!({
                "libraryId": "x",
                "workspaceId": "default",
                "title": "Docs",
                "url": "https://example.test/docs",
                "category": "Docs",
                "tags": []
            })),
            &lib_q,
            &dupes
        ) > 0
    );
    assert_eq!(
        score_tab(
            &typed_page(&json!({
                "libraryId": "y",
                "workspaceId": "archive",
                "title": "Docs",
                "url": "https://example.test/docs",
                "category": "Docs",
                "tags": []
            })),
            &lib_q,
            &dupes
        ),
        0
    );
}

#[test]
fn page_notes_crud_limits_coalescing_query_and_mcp_exclusion() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("notes.db");
    let lib = Library::open(&db_path, None, None).unwrap();
    let lib_db = lib.handle();
    let handle = start_server(lib, ServerConfig::default()).unwrap();
    let port = handle.port();
    let origin = format!("http://127.0.0.1:{port}");

    // Static /notes.js is served
    let (js_status, _, js_body) = http_request(port, "GET", "/notes.js", &[], None);
    assert_eq!(js_status, 200);
    assert!(js_body.contains("renderSafeMarkdown"));

    let (_, _, init_raw) = http_request(port, "GET", "/api/library", &[], None);
    let init_json: Value = serde_json::from_str(&init_raw).unwrap();
    let token = init_json["token"].as_str().unwrap().to_string();
    let mut version = init_json["version"].as_str().unwrap().to_string();

    // POST page with initial capture-time note
    let (post_st, _, post_body) = http_request(
        port,
        "POST",
        "/api/ws/default/pages",
        &[
            ("Origin", &origin),
            ("X-Library-Token", &token),
            ("Content-Type", "application/json"),
        ],
        Some(
            &json!({
                "version": version,
                "title": "Acme Prod Console",
                "url": "https://console.acme.example/prod",
                "category": "Operations",
                "notesMarkdown": "## Runbook\n- [ ] Check canary-needle-123"
            })
            .to_string(),
        ),
    );
    assert_eq!(post_st, 201, "{post_body}");
    let post_json: Value = serde_json::from_str(&post_body).unwrap();
    let page_id = post_json["page"]["libraryId"].as_str().unwrap().to_string();
    assert_eq!(
        post_json["page"]["notesMarkdown"],
        "## Runbook\n- [ ] Check canary-needle-123"
    );
    assert!(post_json["page"]["noteUpdatedAt"].as_str().is_some());
    version = post_json["version"].as_str().unwrap().to_string();

    // Exact 256 KiB UTF-8 note succeeds; 256 KiB + 1 byte fails with 400
    let exact_limit = "a".repeat(256 * 1024);
    let (ok_limit_st, _, ok_limit_body) = http_request(
        port,
        "PATCH",
        &format!("/api/ws/default/pages/{page_id}"),
        &[
            ("Origin", &origin),
            ("X-Library-Token", &token),
            ("Content-Type", "application/json"),
        ],
        Some(
            &json!({
                "version": version,
                "notesMarkdown": exact_limit,
                "recordSnapshot": true
            })
            .to_string(),
        ),
    );
    assert_eq!(ok_limit_st, 200, "{ok_limit_body}");
    let ok_limit_json: Value = serde_json::from_str(&ok_limit_body).unwrap();
    let stale_version = version.clone();
    version = ok_limit_json["version"].as_str().unwrap().to_string();

    let over_limit = "a".repeat(256 * 1024 + 1);
    let (over_st, _, _) = http_request(
        port,
        "PATCH",
        &format!("/api/ws/default/pages/{page_id}"),
        &[
            ("Origin", &origin),
            ("X-Library-Token", &token),
            ("Content-Type", "application/json"),
        ],
        Some(
            &json!({
                "version": version,
                "notesMarkdown": over_limit
            })
            .to_string(),
        ),
    );
    assert_eq!(over_st, 400);

    // Optimistic conflict check rejects stale version without overwriting
    let (conflict_st, _, _) = http_request(
        port,
        "PATCH",
        &format!("/api/ws/default/pages/{page_id}"),
        &[
            ("Origin", &origin),
            ("X-Library-Token", &token),
            ("Content-Type", "application/json"),
        ],
        Some(
            &json!({
                "version": stale_version,
                "notesMarkdown": "stale write"
            })
            .to_string(),
        ),
    );
    assert_eq!(conflict_st, 409);

    // Coalesced autosave (recordSnapshot: false) updates note without adding a history row
    let history_before = lib_db.connect().unwrap().history(50).unwrap().len();
    let (coal_st, _, coal_body) = http_request(
        port,
        "PATCH",
        &format!("/api/ws/default/pages/{page_id}"),
        &[
            ("Origin", &origin),
            ("X-Library-Token", &token),
            ("Content-Type", "application/json"),
        ],
        Some(
            &json!({
                "version": version,
                "notesMarkdown": "## Runbook\n- [x] Checked canary-needle-123",
                "recordSnapshot": false
            })
            .to_string(),
        ),
    );
    assert_eq!(coal_st, 200, "{coal_body}");
    let coal_json: Value = serde_json::from_str(&coal_body).unwrap();
    version = coal_json["version"].as_str().unwrap().to_string();
    assert_eq!(
        lib_db.connect().unwrap().history(50).unwrap().len(),
        history_before
    );

    // Query API: plain query ignores note bodies; is:note and note: match
    let (plain_st, _, plain_body) = http_request(
        port,
        "GET",
        "/api/ws/default/pages?q=canary-needle-123",
        &[],
        None,
    );
    assert_eq!(plain_st, 200);
    assert_eq!(
        serde_json::from_str::<Value>(&plain_body).unwrap()["pages"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    let (note_q_st, _, note_q_body) = http_request(
        port,
        "GET",
        "/api/ws/default/pages?q=is:note%20note:canary-needle-123",
        &[],
        None,
    );
    assert_eq!(note_q_st, 200);
    assert_eq!(
        serde_json::from_str::<Value>(&note_q_body).unwrap()["pages"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // Clearing a note omits notesMarkdown and noteUpdatedAt
    let (clear_st, _, clear_body) = http_request(
        port,
        "PATCH",
        &format!("/api/ws/default/pages/{page_id}"),
        &[
            ("Origin", &origin),
            ("X-Library-Token", &token),
            ("Content-Type", "application/json"),
        ],
        Some(
            &json!({
                "version": version,
                "notesMarkdown": "   ",
                "recordSnapshot": true
            })
            .to_string(),
        ),
    );
    assert_eq!(clear_st, 200, "{clear_body}");
    let clear_json: Value = serde_json::from_str(&clear_body).unwrap();
    assert!(clear_json["page"].get("notesMarkdown").is_none());
    assert!(clear_json["page"].get("noteUpdatedAt").is_none());

    // Restore the pre-clear snapshot and verify note comes back
    let restore_id = clear_json["snapshotId"].as_i64().unwrap();
    let (res_st, _, res_body) = http_request(
        port,
        "POST",
        &format!("/api/history/{restore_id}/restore"),
        &[
            ("Origin", &origin),
            ("X-Library-Token", &token),
            ("Content-Type", "application/json"),
        ],
        Some("{}"),
    );
    assert_eq!(res_st, 200, "{res_body}");
    assert!(res_body.contains("canary-needle-123"));

    handle.shutdown();
    handle.join();

    // MCP omits note bodies from list_pages and cannot probe them via search_pages
    let mcp_lib = Library::open(&db_path, None, None).unwrap();
    let mut mcp = McpServer::new(mcp_lib, 8765, false);
    let list_resp = mcp
        .handle_json_rpc(
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_pages","arguments":{"workspaceId":"default"}}}"#,
        )
        .unwrap();
    assert!(!list_resp.contains("canary-needle-123"));
    assert!(!list_resp.contains("notesMarkdown"));

    let probe_resp: Value = serde_json::from_str(
        &mcp.handle_json_rpc(
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search_pages","arguments":{"workspaceId":"default","query":"note:canary-needle-123"}}}"#,
        )
        .unwrap(),
    )
    .unwrap();
    let probe_text = probe_resp["result"]["content"][0]["text"].as_str().unwrap();
    assert!(!probe_text.contains("canary-needle-123"));
    assert!(!probe_text.contains("notesMarkdown"));
}

#[test]
fn credentials_http_metadata_external_links_and_vault_canary_isolation() {
    use tablibrary::vault::{CredentialEntry, CredentialStore, EntryKind, KdfParams};

    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("tablibrary.db");
    let config_path = dir.path().join("config.json");
    let lib = Library::open(&db_path, None, None).unwrap();
    // The vault follows this fake session, not the host's screen lock.
    let session_monitor = Arc::new(ControlledSessionMonitor::default());
    let handle = start_server(
        lib,
        ServerConfig {
            config_path: Some(config_path),
            session_monitor: session_monitor.clone(),
            ..ServerConfig::default()
        },
    )
    .unwrap();
    let port = handle.port();
    let origin = format!("http://127.0.0.1:{port}");

    let (_, _, init_raw) = http_request(port, "GET", "/api/library", &[], None);
    let init_json: Value = serde_json::from_str(&init_raw).unwrap();
    let token = init_json["token"].as_str().unwrap().to_string();
    let version = init_json["version"].as_str().unwrap().to_string();

    // Add a page
    let (post_st, _, post_body) = http_request(
        port,
        "POST",
        "/api/ws/default/pages",
        &[
            ("Origin", &origin),
            ("X-Library-Token", &token),
            ("Content-Type", "application/json"),
        ],
        Some(
            &json!({
                "version": version,
                "title": "Acme Portal",
                "url": "https://app.acme.example/home",
                "category": "Operations"
            })
            .to_string(),
        ),
    );
    assert_eq!(post_st, 201, "{post_body}");
    let page_id = serde_json::from_str::<Value>(&post_body).unwrap()["page"]["libraryId"]
        .as_str()
        .unwrap()
        .to_string();

    // Initialize built-in encrypted vault directly via CredentialStore and bind a secret canary
    let store = CredentialStore::new(dir.path()).with_session_monitor(session_monitor.clone());
    let (_, mut session) = store
        .init_vault("integration-vault-passphrase", KdfParams::default())
        .unwrap();
    let entry = store
        .upsert_entry(
            &mut session,
            CredentialEntry {
                id: String::new(),
                kind: EntryKind::Login,
                label: "Prod Admin".into(),
                username: Some("canary-user@acme.example".into()),
                password: Some("canary-secret-pass-404".into()),
                pending_password: None,
                previous_passwords: Vec::new(),
                login_url: Some("https://login.acme.example/sign-in".into()),
                approved_origins: vec![],
                match_path_prefix: None,
                tenant_hint: None,
                secure_note: Some("canary-secret-note-808".into()),
                totp: None,
                secret: None,
                created_at: String::new(),
                updated_at: String::new(),
            },
        )
        .unwrap();
    store
        .bind_entry_to_page(&mut session, &page_id, &entry.id, true)
        .unwrap();
    session.lock();

    // Status exposes non-secret metadata and generic page count only — zero secret canaries
    let (st, _, status_body) = http_request(port, "GET", "/api/credentials/status", &[], None);
    assert_eq!(st, 200, "{status_body}");
    let status_json: Value = serde_json::from_str(&status_body).unwrap();
    assert_eq!(status_json["provider"], "built-in");
    assert_eq!(status_json["vaultInitialized"], true);
    assert_eq!(status_json["pageCounts"][&page_id]["loginCount"], 1);
    assert_eq!(
        status_json["pageEntries"][&page_id][0]["label"],
        "Prod Admin"
    );
    assert!(!status_body.contains("canary-secret-pass-404"));
    assert!(!status_body.contains("canary-secret-note-808"));
    assert!(!status_body.contains("canary-user@acme.example"));

    // Verify library JSON, export, and SQLite DB file contain zero secret canaries
    let (_, _, lib_body) = http_request(port, "GET", "/api/library", &[], None);
    let (_, _, export_body) = http_request(port, "GET", "/api/ws/default/export", &[], None);
    let db_bytes = fs::read(&db_path).unwrap();
    let db_lossy = String::from_utf8_lossy(&db_bytes);
    for surface in [&lib_body, &export_body, &db_lossy.to_string()] {
        assert!(!surface.contains("canary-secret-pass-404"));
        assert!(!surface.contains("canary-secret-note-808"));
        assert!(!surface.contains("canary-user@acme.example"));
    }

    // Switch to External Manager mode (KeePassXC) — requires token
    let (denied, _, _) = http_request(
        port,
        "PUT",
        "/api/credentials/config",
        &[("Origin", &origin), ("Content-Type", "application/json")],
        Some(r#"{"provider":"external","externalManager":"keepassxc"}"#),
    );
    assert_eq!(denied, 403);

    let config_headers = [
        ("Origin", origin.as_str()),
        ("X-Library-Token", token.as_str()),
        ("Content-Type", "application/json"),
    ];
    let (clear_too_long, _, _) = http_request(
        port,
        "PUT",
        "/api/credentials/config",
        &config_headers,
        Some(r#"{"clipboardClearSeconds":600}"#),
    );
    assert_eq!(clear_too_long, 400);
    let (clear_ok, _, clear_body) = http_request(
        port,
        "PUT",
        "/api/credentials/config",
        &config_headers,
        Some(r#"{"clipboardClearSeconds":60}"#),
    );
    assert_eq!(clear_ok, 200, "{clear_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&clear_body).unwrap()["clipboardClearSeconds"],
        60
    );
    assert_eq!(
        serde_json::from_str::<Value>(&clear_body).unwrap()["breachCheck"],
        false
    );
    for (body, want) in [
        (r#"{"breachCheck":"yes"}"#, 400),
        (r#"{"breachCheck":true}"#, 200),
    ] {
        let (st, _, resp) = http_request(
            port,
            "PUT",
            "/api/credentials/config",
            &config_headers,
            Some(body),
        );
        assert_eq!(st, want, "{resp}");
    }
    let (_, _, toggled) = http_request(
        port,
        "PUT",
        "/api/credentials/config",
        &config_headers,
        Some(r#"{"breachCheck":false}"#),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&toggled).unwrap()["breachCheck"],
        false
    );

    let (cfg_ok, _, cfg_body) = http_request(
        port,
        "PUT",
        "/api/credentials/config",
        &[
            ("Origin", &origin),
            ("X-Library-Token", &token),
            ("Content-Type", "application/json"),
        ],
        Some(r#"{"provider":"external","externalManager":"keepassxc"}"#),
    );
    assert_eq!(cfg_ok, 200, "{cfg_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&cfg_body).unwrap()["provider"],
        "external"
    );

    // Path A external link rejects HTTP loginUrl and dangerous managerItemUri schemes
    let (bad_http, _, _) = http_request(
        port,
        "POST",
        "/api/credentials/external-links",
        &[
            ("Origin", &origin),
            ("X-Library-Token", &token),
            ("Content-Type", "application/json"),
        ],
        Some(
            &json!({
                "pageId": page_id,
                "kind": "login",
                "label": "Insecure",
                "loginUrl": "http://login.acme.example/sign-in"
            })
            .to_string(),
        ),
    );
    assert_eq!(bad_http, 400);

    let (bad_scheme, _, _) = http_request(
        port,
        "POST",
        "/api/credentials/external-links",
        &[
            ("Origin", &origin),
            ("X-Library-Token", &token),
            ("Content-Type", "application/json"),
        ],
        Some(
            &json!({
                "pageId": page_id,
                "kind": "login",
                "label": "Bad Link",
                "loginUrl": "https://login.acme.example/sign-in",
                "managerItemUri": "javascript:alert(1)"
            })
            .to_string(),
        ),
    );
    assert_eq!(bad_scheme, 400);

    // Valid Path A external link succeeds and unlinks cleanly
    let (link_ok, _, link_body) = http_request(
        port,
        "POST",
        "/api/credentials/external-links",
        &[
            ("Origin", &origin),
            ("X-Library-Token", &token),
            ("Content-Type", "application/json"),
        ],
        Some(
            &json!({
                "pageId": page_id,
                "kind": "login",
                "label": "Work Admin",
                "loginUrl": "https://login.acme.example/sign-in",
                "managerItemUri": "keepassxc://entry/work-admin",
                "preferred": true
            })
            .to_string(),
        ),
    );
    assert_eq!(link_ok, 201, "{link_body}");
    let link_id = serde_json::from_str::<Value>(&link_body).unwrap()["link"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let (del_ok, _, _) = http_request(
        port,
        "DELETE",
        &format!("/api/credentials/external-links/{link_id}"),
        &[("Origin", &origin), ("X-Library-Token", &token)],
        None,
    );
    assert_eq!(del_ok, 200);

    handle.shutdown();
    handle.join();

    // MCP never exposes vault canaries
    let mcp_lib = Library::open(&db_path, None, None).unwrap();
    let mut mcp = McpServer::new(mcp_lib, 8765, false);
    let mcp_list = mcp
        .handle_json_rpc(
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_pages","arguments":{"workspaceId":"default"}}}"#,
        )
        .unwrap();
    assert!(!mcp_list.contains("canary-secret-pass-404"));
    assert!(!mcp_list.contains("canary-user@acme.example"));
}

#[test]
fn in_app_vault_api_enforces_token_origin_reveal_and_canary_isolation() {
    use tablibrary::vault::{CredentialStore, KdfParams};

    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("tablibrary.db");
    let config_path = dir.path().join("config.json");
    let lib = Library::open(&db_path, None, None).unwrap();
    // The vault follows this fake session, not the host's screen lock.
    let session_monitor = Arc::new(ControlledSessionMonitor::default());
    let handle = start_server(
        lib,
        ServerConfig {
            config_path: Some(config_path),
            session_monitor: session_monitor.clone(),
            ..ServerConfig::default()
        },
    )
    .unwrap();
    let port = handle.port();
    let origin = format!("http://127.0.0.1:{port}");

    let (_, _, init_raw) = http_request(port, "GET", "/api/library", &[], None);
    let init_json: Value = serde_json::from_str(&init_raw).unwrap();
    let lib_token = init_json["token"].as_str().unwrap().to_string();

    // Add a saved page
    let (_, _, post_body) = http_request(
        port,
        "POST",
        "/api/ws/default/pages",
        &[
            ("Origin", &origin),
            ("X-Library-Token", &lib_token),
            ("Content-Type", "application/json"),
        ],
        Some(
            &json!({
                "title": "Acme Portal",
                "url": "https://app.acme.example/dashboard"
            })
            .to_string(),
        ),
    );
    let page_id = serde_json::from_str::<Value>(&post_body).unwrap()["page"]["libraryId"]
        .as_str()
        .unwrap()
        .to_string();

    // Pre-initialize fast-KDF vault so test runs quickly while exercising real HTTP unlock.
    let store = CredentialStore::new(dir.path()).with_session_monitor(session_monitor.clone());
    let (_, mut s) = store
        .init_vault(
            "in-app-master-pass-2026",
            KdfParams {
                memory_kib: 65_536,
                iterations: 2,
                parallelism: 1,
            },
        )
        .unwrap();
    s.lock();

    // 1. Missing Origin, cross-site Sec-Fetch-Site, non-JSON, and missing/wrong vault token must fail.
    let (no_origin, _, _) = http_request(
        port,
        "POST",
        "/api/vault/status",
        &[("Content-Type", "application/json")],
        Some("{}"),
    );
    assert_eq!(no_origin, 403);

    let (cross_site, _, _) = http_request(
        port,
        "POST",
        "/api/vault/status",
        &[
            ("Origin", &origin),
            ("Sec-Fetch-Site", "cross-site"),
            ("Content-Type", "application/json"),
        ],
        Some("{}"),
    );
    assert_eq!(cross_site, 403);

    let (bad_ct, _, _) = http_request(
        port,
        "POST",
        "/api/vault/status",
        &[("Origin", &origin), ("Content-Type", "text/plain")],
        Some("{}"),
    );
    assert_eq!(bad_ct, 415);

    // Library token cannot unlock or read vault entries.
    let (wrong_tok, _, _) = http_request(
        port,
        "POST",
        "/api/vault/entries/list",
        &[
            ("Origin", &origin),
            ("Sec-Fetch-Site", "same-origin"),
            ("Content-Type", "application/json"),
            ("X-Vault-Token", &lib_token),
        ],
        Some("{}"),
    );
    assert_eq!(wrong_tok, 401);

    // 2. Unlock with passphrase -> mints ephemeral X-Vault-Token.
    let (unlock_st, _, unlock_body) = http_request(
        port,
        "POST",
        "/api/vault/unlock",
        &[
            ("Origin", &origin),
            ("Sec-Fetch-Site", "same-origin"),
            ("Content-Type", "application/json"),
        ],
        Some(r#"{"passphrase":"in-app-master-pass-2026"}"#),
    );
    assert_eq!(unlock_st, 200, "{unlock_body}");
    let vault_token = serde_json::from_str::<Value>(&unlock_body).unwrap()["vaultToken"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(!vault_token.is_empty());
    for (token, unlocked) in [(&vault_token, true), (&lib_token, false)] {
        let (status, _, body) = http_request(
            port,
            "POST",
            "/api/vault/status",
            &[
                ("Origin", &origin),
                ("Sec-Fetch-Site", "same-origin"),
                ("Content-Type", "application/json"),
                ("X-Vault-Token", token),
            ],
            Some("{}"),
        );
        assert_eq!(status, 200, "{body}");
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["unlocked"],
            unlocked
        );
    }

    // 3. Upsert a Sensitive Note bound to the page, verify list hides plaintext, reveal returns it.
    let (up_st, _, up_body) = http_request(
        port,
        "POST",
        "/api/vault/entries/upsert",
        &[
            ("Origin", &origin),
            ("Sec-Fetch-Site", "same-origin"),
            ("Content-Type", "application/json"),
            ("X-Vault-Token", &vault_token),
        ],
        Some(
            &json!({
                "entry": {
                    "id": "",
                    "kind": "sensitive-note",
                    "label": "Break-glass codes",
                    "secureNote": "canary-inapp-recovery-999",
                    "approvedOrigins": [],
                    "createdAt": "",
                    "updatedAt": ""
                },
                "bindPageId": page_id,
                "preferred": true
            })
            .to_string(),
        ),
    );
    assert_eq!(up_st, 200, "{up_body}");
    let note_id = serde_json::from_str::<Value>(&up_body).unwrap()["entry"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(!up_body.contains("canary-inapp-recovery-999"));

    let (list_st, _, list_body) = http_request(
        port,
        "POST",
        "/api/vault/entries/list",
        &[
            ("Origin", &origin),
            ("Sec-Fetch-Site", "same-origin"),
            ("Content-Type", "application/json"),
            ("X-Vault-Token", &vault_token),
        ],
        Some("{}"),
    );
    assert_eq!(list_st, 200, "{list_body}");
    assert!(list_body.contains("Break-glass codes"));
    assert!(!list_body.contains("canary-inapp-recovery-999"));

    let (rev_st, _, rev_body) = http_request(
        port,
        "POST",
        &format!("/api/vault/entries/{note_id}/reveal"),
        &[
            ("Origin", &origin),
            ("Sec-Fetch-Site", "same-origin"),
            ("Content-Type", "application/json"),
            ("X-Vault-Token", &vault_token),
        ],
        Some("{}"),
    );
    assert_eq!(rev_st, 200, "{rev_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&rev_body).unwrap()["entry"]["secureNote"],
        "canary-inapp-recovery-999"
    );

    // 3b. A login with a one-time code: lists flag it without the seed, and
    // health reports reuse and strength without passwords.
    let vault_post = |path: &str, body: Value| {
        http_request(
            port,
            "POST",
            path,
            &[
                ("Origin", &origin),
                ("Sec-Fetch-Site", "same-origin"),
                ("Content-Type", "application/json"),
                ("X-Vault-Token", &vault_token),
            ],
            Some(&body.to_string()),
        )
    };
    for (id, totp) in [
        ("login-a", Some("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ")),
        ("login-b", None),
    ] {
        let (st, _, body) = vault_post(
            "/api/vault/entries/upsert",
            json!({ "entry": {
                "id": id, "kind": "login", "label": id,
                "password": "canary12", "totp": totp,
            }}),
        );
        assert_eq!(st, 200, "{body}");
    }
    let (_, _, list_body) = vault_post("/api/vault/entries/list", json!({}));
    let listed: Value = serde_json::from_str(&list_body).unwrap();
    let login_a = listed["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["id"] == "login-a")
        .unwrap();
    assert_eq!(login_a["hasTotp"], true);
    assert!(!list_body.contains("GEZDGNBV"), "{list_body}");
    let (health_st, _, health_body) = vault_post("/api/vault/health", json!({}));
    assert_eq!(health_st, 200, "{health_body}");
    assert!(!health_body.contains("canary12"), "{health_body}");
    let health: Value = serde_json::from_str(&health_body).unwrap();
    let finding = health["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["id"] == "login-b")
        .unwrap();
    assert_eq!(finding["reusedWith"], json!(["login-a"]));
    assert_eq!(finding["hasTotp"], false);
    assert_eq!(finding["strength"], "weak");
    // The breach check stays off, and makes no request, until turned on.
    let (breach_st, _, breach_body) = vault_post("/api/vault/breach-check", json!({}));
    assert_eq!(breach_st, 403, "{breach_body}");
    assert!(breach_body.contains("Vault settings"), "{breach_body}");

    // A replaced password is kept, and only its own route returns it.
    let (st, _, body) = vault_post(
        "/api/vault/entries/upsert",
        json!({ "entry": { "id": "login-b", "password": "canary-replacement" } }),
    );
    assert_eq!(st, 200, "{body}");
    let (_, _, list_body) = vault_post("/api/vault/entries/list", json!({}));
    let (_, _, reveal_body) = vault_post("/api/vault/entries/login-b/reveal", json!({}));
    assert!(!list_body.contains("canary12") && !reveal_body.contains("canary12"));
    let revealed: Value = serde_json::from_str(&reveal_body).unwrap();
    assert_eq!(revealed["entry"]["previousPasswordCount"], 1);
    let (_, _, body) = vault_post("/api/vault/entries/login-b/password-history", json!({}));
    let history: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(history["previousPasswords"][0]["password"], "canary12");

    // A deleted login is listed without its password and can be restored,
    // until it is erased.
    for (step, status) in [("restore", 200), ("purge", 200), ("restore", 404)] {
        let deleted_id = if status == 404 {
            "gone".to_string()
        } else {
            let (st, _, body) = vault_post("/api/vault/entries/login-b/delete", json!({}));
            assert_eq!(st, 200, "{body}");
            let deleted: Value = serde_json::from_str(&body).unwrap();
            deleted["deletedId"].as_str().unwrap().to_string()
        };
        let (_, _, body) = vault_post("/api/vault/deleted/list", json!({}));
        assert_eq!(body.contains(&deleted_id), status == 200, "{body}");
        assert!(!body.contains("canary"), "{body}");
        let (st, _, body) = vault_post(
            &format!("/api/vault/deleted/{deleted_id}/{step}"),
            json!({}),
        );
        assert_eq!(st, status, "{body}");
    }
    let (locked_st, _, _) = http_request(
        port,
        "POST",
        "/api/vault/deleted/list",
        &[("Origin", &origin), ("Content-Type", "application/json")],
        Some("{}"),
    );
    assert_eq!(locked_st, 401);

    // The agent sign-in log holds no secrets, so it needs no vault session,
    // but another site still cannot read it.
    for (from, status) in [(origin.as_str(), 200), ("https://evil.example", 403)] {
        let (st, _, body) = http_request(
            port,
            "POST",
            "/api/vault/agent-sign-ins/list",
            &[("Origin", from), ("Content-Type", "application/json")],
            Some("{}"),
        );
        assert_eq!(st, status, "{body}");
        assert_eq!(body.contains("signIns"), status == 200, "{body}");
    }

    // Backing up works without a vault session, but needs the library token.
    let backup = |token: &str| {
        http_request(
            port,
            "POST",
            "/api/vault/backup",
            &[
                ("Origin", &origin),
                ("Content-Type", "application/json"),
                ("X-Library-Token", token),
            ],
            Some("{}"),
        )
    };
    assert_eq!(backup("wrong").0, 403);
    let (st, _, body) = backup(&lib_token);
    assert_eq!(st, 200, "{body}");
    let backed_up: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(backed_up["status"]["vaultBackup"]["count"], 1);
    assert!(backed_up["status"]["vaultBackup"]["lastEpoch"].is_u64());

    // 3c. CSV import previews rows without passwords, then imports the chosen
    // rows linked to the page the dashboard matched.
    let csv = "name,url,username,password\n\
               Acme,https://app.acme.example/login,ada,canary-import-1\n\
               Other,https://other.example,bob,canary-import-2\n";
    let (pv_st, _, pv_body) = vault_post("/api/vault/import/preview", json!({ "csv": csv }));
    assert_eq!(pv_st, 200, "{pv_body}");
    assert!(!pv_body.contains("canary-import"), "{pv_body}");
    let preview: Value = serde_json::from_str(&pv_body).unwrap();
    assert_eq!(preview["rows"][0]["status"], "new");
    assert_eq!(preview["rows"][0]["origin"], "https://app.acme.example");
    let line = preview["rows"][0]["line"].clone();
    let (cm_st, _, cm_body) = vault_post(
        "/api/vault/import/commit",
        json!({ "csv": csv, "rows": [{ "line": line, "bindPageId": page_id }] }),
    );
    assert_eq!(cm_st, 200, "{cm_body}");
    let committed: Value = serde_json::from_str(&cm_body).unwrap();
    assert_eq!(committed["imported"], 1);
    assert!(committed["status"].is_object(), "{cm_body}");
    let (_, _, list_body) = vault_post("/api/vault/entries/list", json!({}));
    let listed: Value = serde_json::from_str(&list_body).unwrap();
    let imported = listed["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["username"] == "ada")
        .unwrap();
    assert_eq!(imported["linkedPageIds"], json!([page_id]));
    assert!(
        !list_body.contains("bob"),
        "unselected rows are not imported"
    );
    let (again_st, _, again_body) = vault_post("/api/vault/import/preview", json!({ "csv": csv }));
    assert_eq!(again_st, 200);
    let again: Value = serde_json::from_str(&again_body).unwrap();
    assert_eq!(again["rows"][0]["status"], "duplicate");

    // 3d. Export needs a known format and a fresh approval; the passphrase
    // stands in for the OS prompt.
    let (bad_fmt, _, _) = vault_post(
        "/api/vault/export",
        json!({ "format": "xml", "passphrase": "in-app-master-pass-2026" }),
    );
    assert_eq!(bad_fmt, 400);
    let (bad_pass, _, bad_pass_body) = vault_post(
        "/api/vault/export",
        json!({ "format": "bitwarden", "passphrase": "wrong-pass" }),
    );
    assert!(bad_pass >= 400, "{bad_pass_body}");
    assert!(!bad_pass_body.contains("canary"), "{bad_pass_body}");
    let (ex_st, _, ex_body) = vault_post(
        "/api/vault/export",
        json!({ "format": "bitwarden", "passphrase": "in-app-master-pass-2026" }),
    );
    assert_eq!(ex_st, 200, "{ex_body}");
    let exported: Value = serde_json::from_str(&ex_body).unwrap();
    let csv_out = exported["csv"].as_str().unwrap();
    assert!(
        csv_out.starts_with("folder,favorite,type,name"),
        "{csv_out}"
    );
    assert!(csv_out.contains("canary-import-1"), "{csv_out}");
    assert!(
        !csv_out.contains("canary-inapp-recovery-999"),
        "sensitive notes stay out of the export"
    );
    assert!(
        exported["filename"]
            .as_str()
            .unwrap()
            .starts_with("tablibrary-logins-bitwarden-")
    );
    assert_eq!(exported["skipped"], 1);

    // 3e. The emergency kit needs a long kit passphrase that differs from the
    // master passphrase, plus the same fresh approval, and hides every secret.
    let kit = |kit_pass: &str, pass: &str| {
        vault_post(
            "/api/vault/emergency-kit",
            json!({ "kitPassphrase": kit_pass, "passphrase": pass }),
        )
    };
    let (short_st, _, _) = kit("short", "in-app-master-pass-2026");
    assert_eq!(short_st, 400);
    let (same_st, _, same_body) = kit("in-app-master-pass-2026", "in-app-master-pass-2026");
    assert_eq!(same_st, 400, "{same_body}");
    let (wrong_st, _, _) = kit("trusted person passphrase", "wrong-pass");
    assert!(wrong_st >= 400);
    let (kit_st, _, kit_body) = kit("trusted person passphrase", "in-app-master-pass-2026");
    assert_eq!(kit_st, 200, "{kit_body}");
    let kit_json: Value = serde_json::from_str(&kit_body).unwrap();
    let html = kit_json["html"].as_str().unwrap();
    assert!(html.contains("\"kdf\":\"PBKDF2-SHA256\""), "{html}");
    assert!(!html.contains("canary"), "kit secrets are encrypted");
    assert!(
        kit_json["filename"]
            .as_str()
            .unwrap()
            .starts_with("tablibrary-emergency-kit-")
    );
    assert!(kit_json["entries"].as_u64().unwrap() >= 2);

    // 4. Unbind & lock immediately invalidates the ephemeral token.
    let (unbind_st, _, _) = http_request(
        port,
        "POST",
        "/api/vault/bindings/unbind",
        &[
            ("Origin", &origin),
            ("Sec-Fetch-Site", "same-origin"),
            ("Content-Type", "application/json"),
            ("X-Vault-Token", &vault_token),
        ],
        Some(&json!({ "pageId": page_id, "entryId": note_id }).to_string()),
    );
    assert_eq!(unbind_st, 200);

    let (lock_st, _, _) = http_request(
        port,
        "POST",
        "/api/vault/lock",
        &[
            ("Origin", &origin),
            ("Sec-Fetch-Site", "same-origin"),
            ("Content-Type", "application/json"),
            ("X-Vault-Token", &vault_token),
        ],
        Some("{}"),
    );
    assert_eq!(lock_st, 200);

    let (after_lock, _, _) = http_request(
        port,
        "POST",
        "/api/vault/entries/list",
        &[
            ("Origin", &origin),
            ("Sec-Fetch-Site", "same-origin"),
            ("Content-Type", "application/json"),
            ("X-Vault-Token", &vault_token),
        ],
        Some("{}"),
    );
    assert_eq!(after_lock, 401);

    // Canary never leaks into tablibrary.db, /api/credentials/status, or raw tablibrary.vault.
    let (_, _, cred_status) = http_request(port, "GET", "/api/credentials/status", &[], None);
    assert!(!cred_status.contains("canary-inapp-recovery-999"));
    let db_lossy = String::from_utf8_lossy(&fs::read(&db_path).unwrap()).to_string();
    assert!(!db_lossy.contains("canary-inapp-recovery-999"));
    let vault_raw = fs::read_to_string(store.vault_path()).unwrap();
    assert!(!vault_raw.contains("canary-inapp-recovery-999"));

    handle.shutdown();
    handle.join();
}

#[test]
fn library_archive_snapshot_preserve_and_additive_restore_with_conflict() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("archive-snap.db");
    let seed = json!({
        "schemaVersion": 1,
        "sharedCategories": [{ "name": "Core", "otherNames": ["Main"] }],
        "workspaces": [
            { "id": "default", "name": "Default", "archived": false },
            { "id": "empty", "name": "Empty", "archived": false },
            { "id": "client", "name": "Client", "color": 210, "archived": false }
        ],
        "groups": [
            { "id": 10, "title": "Core", "color": "blue" },
            { "id": 20, "title": "Deck", "color": "purple" }
        ],
        "tabs": [
            {
                "libraryId": "p-default",
                "workspaceId": "default",
                "title": "Home",
                "url": "https://example.test/home",
                "category": "Core",
                "groupId": 10,
                "tags": []
            },
            {
                "libraryId": "p-client",
                "workspaceId": "client",
                "title": "Pitch Deck",
                "url": "https://client.test/deck",
                "category": "Work",
                "groupId": 20,
                "tags": ["q4"]
            }
        ]
    });
    let library =
        Library::open(&db_path, Some(LibraryDocument::parse(seed).unwrap()), None).unwrap();
    let token = library.token().to_string();

    let server_lib_db = library.handle();
    let handle = start_server(library, ServerConfig::default()).unwrap();
    let port = handle.port();
    let origin = format!("http://127.0.0.1:{port}");

    // Requires token to archive
    let (no_tok, _, _) = http_request(
        port,
        "POST",
        "/api/ws/client/archive",
        &[("Origin", &origin)],
        Some("{}"),
    );
    assert_eq!(no_tok, 403);

    // Empty library cannot be archived (must be deleted instead)
    let (empty_status, _, empty_body) = http_request(
        port,
        "POST",
        "/api/ws/empty/archive",
        &[("Origin", &origin), ("X-Library-Token", &token)],
        Some("{}"),
    );
    assert_eq!(empty_status, 400);
    assert!(empty_body.contains("Empty libraries cannot be archived"));

    // Archive "client" library into a snapshot
    let (arch_status, _, arch_body) = http_request(
        port,
        "POST",
        "/api/ws/client/archive",
        &[("Origin", &origin), ("X-Library-Token", &token)],
        Some("{}"),
    );
    assert_eq!(arch_status, 200);
    let arch_json: Value = serde_json::from_str(&arch_body).unwrap();
    let archive_id = arch_json["snapshotId"].as_i64().unwrap();
    assert_eq!(arch_json["archivedWorkspace"]["id"], "client");
    assert_eq!(arch_json["data"]["workspaces"].as_array().unwrap().len(), 2);
    assert_eq!(arch_json["data"]["tabs"].as_array().unwrap().len(), 1);
    assert_eq!(arch_json["data"]["groups"].as_array().unwrap().len(), 1);

    // Cannot archive last active non-empty library if others are deleted/removed; remove "empty" first then test last-active guard
    {
        let mut guard = server_lib_db.connect().unwrap();
        let state = guard.read().unwrap();
        let mut next = state.data.clone();
        next.workspaces.retain(|w| w.id != "empty");
        guard.save(&next, &state.version).unwrap();
    }
    let (last_status, _, _) = http_request(
        port,
        "POST",
        "/api/ws/default/archive",
        &[("Origin", &origin), ("X-Library-Token", &token)],
        Some("{}"),
    );
    assert_eq!(last_status, 400);

    // Creating >100 full snapshots does NOT prune the library-archive entry
    {
        let mut guard = server_lib_db.connect().unwrap();
        for i in 0..105 {
            guard
                .create_snapshot(Some(&format!("Checkpoint {i}")))
                .unwrap();
        }
    }

    let (hist_status, _, hist_body) = http_request(port, "GET", "/api/history?limit=10", &[], None);
    assert_eq!(hist_status, 200);
    let hist_json: Value = serde_json::from_str(&hist_body).unwrap();
    let arch_entry = hist_json["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["id"].as_i64() == Some(archive_id))
        .expect("archive entry preserved beyond full snapshot retention");
    assert_eq!(arch_entry["kind"], "library-archive");
    assert_eq!(arch_entry["workspace"]["name"], "Client");

    // Export archive snapshot returns single-library attachment
    let (exp_status, exp_headers, exp_body) = http_request(
        port,
        "GET",
        &format!("/api/history/{archive_id}/export"),
        &[],
        None,
    );
    assert_eq!(exp_status, 200);
    assert!(exp_headers.contains(&format!("tablibrary-archive-client-{archive_id}.json")));
    let exp_doc: Value = serde_json::from_str(&exp_body).unwrap();
    assert_eq!(exp_doc["workspaces"].as_array().unwrap().len(), 1);
    assert_eq!(exp_doc["tabs"].as_array().unwrap().len(), 1);
    // The app-wide list never travels with one library.
    assert!(exp_doc.get("sharedCategories").is_none());
    let (_, _, ws_export) = http_request(port, "GET", "/api/ws/default/export", &[], None);
    assert!(!ws_export.contains("sharedCategories"));

    // Restore while "client" is free -> additive merge preserves "default"
    let (rest1_status, _, rest1_body) = http_request(
        port,
        "POST",
        &format!("/api/history/{archive_id}/restore"),
        &[("Origin", &origin), ("X-Library-Token", &token)],
        Some("{}"),
    );
    assert_eq!(rest1_status, 200);
    let rest1_json: Value = serde_json::from_str(&rest1_body).unwrap();
    assert_eq!(rest1_json["restoredWorkspace"]["id"], "client");
    // Shared categories survive saves, the archive, and restoring it.
    assert_eq!(
        rest1_json["data"]["sharedCategories"],
        json!([{ "name": "Core", "otherNames": ["Main"] }])
    );
    assert_eq!(
        rest1_json["data"]["workspaces"].as_array().unwrap().len(),
        2
    );
    assert_eq!(rest1_json["data"]["tabs"].as_array().unwrap().len(), 2);

    // Restore again while "Client" exists -> 409 LIBRARY_NAME_CONFLICT
    let (conflict_status, _, conflict_body) = http_request(
        port,
        "POST",
        &format!("/api/history/{archive_id}/restore"),
        &[("Origin", &origin), ("X-Library-Token", &token)],
        Some("{}"),
    );
    assert_eq!(conflict_status, 409);
    let conflict_json: Value = serde_json::from_str(&conflict_body).unwrap();
    assert_eq!(conflict_json["code"], "LIBRARY_NAME_CONFLICT");
    assert_eq!(conflict_json["conflict"]["nameTaken"], true);
    assert_eq!(conflict_json["conflict"]["handleTaken"], true);
    assert_eq!(
        conflict_json["conflict"]["suggestedName"],
        "Client (restored)"
    );

    // Restore with new name/handle -> remaps colliding libraryId and groupId cleanly
    let (rest2_status, _, rest2_body) = http_request(
        port,
        "POST",
        &format!("/api/history/{archive_id}/restore"),
        &[("Origin", &origin), ("X-Library-Token", &token)],
        Some(r#"{"name":"Client Copy","handle":"client-copy"}"#),
    );
    assert_eq!(rest2_status, 200);
    let rest2_json: Value = serde_json::from_str(&rest2_body).unwrap();
    assert_eq!(rest2_json["restoredWorkspace"]["id"], "client-copy");
    assert_eq!(
        rest2_json["data"]["workspaces"].as_array().unwrap().len(),
        3
    );
    assert_eq!(rest2_json["data"]["tabs"].as_array().unwrap().len(), 3);
    let restored_tab = rest2_json["data"]["tabs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["workspaceId"] == "client-copy")
        .unwrap();
    assert_ne!(restored_tab["libraryId"], "p-client");
    assert_ne!(restored_tab["groupId"], 20);

    // Verify skipSnapshot: true persists edit without adding a history row
    {
        let (hist_before_st, _, hist_before_body) =
            http_request(port, "GET", "/api/history?limit=100", &[], None);
        assert_eq!(hist_before_st, 200);
        let before_len = serde_json::from_str::<Value>(&hist_before_body).unwrap()["entries"]
            .as_array()
            .unwrap()
            .len();

        let (lib_st, _, lib_body) = http_request(port, "GET", "/api/library", &[], None);
        assert_eq!(lib_st, 200);
        let cur: Value = serde_json::from_str(&lib_body).unwrap();
        let mut next = cur["data"].clone();
        next["tabs"][0]["title"] = json!("Updated without snapshot");
        let put_payload = json!({
            "data": next,
            "version": cur["version"],
            "skipSnapshot": true
        })
        .to_string();
        let (put_st, _, put_body) = http_request(
            port,
            "PUT",
            "/api/library",
            &[("Origin", &origin), ("X-Library-Token", &token)],
            Some(&put_payload),
        );
        assert_eq!(put_st, 200);
        let put_json: Value = serde_json::from_str(&put_body).unwrap();
        assert!(put_json.get("snapshotId").is_none());
        assert_eq!(
            put_json["data"]["tabs"][0]["title"],
            "Updated without snapshot"
        );

        let (hist_after_st, _, hist_after_body) =
            http_request(port, "GET", "/api/history?limit=100", &[], None);
        assert_eq!(hist_after_st, 200);
        let after_len = serde_json::from_str::<Value>(&hist_after_body).unwrap()["entries"]
            .as_array()
            .unwrap()
            .len();
        assert_eq!(after_len, before_len);
    }

    handle.shutdown();
    handle.join();
}

#[test]
fn legacy_pinned_flag_saves_page_into_pinned_category() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("legacy-pinned.db");
    let mut legacy = fixture();
    legacy["tabs"][0]["pinned"] = json!(true);
    legacy["tabs"][1]["category"] = json!("pinned");
    let seed = normalize_library(legacy, None).unwrap();
    let mut library = Library::open(&db_path, Some(seed), None).unwrap();

    let state = library.read().unwrap();
    for tab in state.data.to_value().unwrap()["tabs"].as_array().unwrap() {
        assert_eq!(tab["category"], "Pinned");
        assert!(tab.get("pinned").is_none());
    }
}

#[test]
fn site_icons_api_saves_validated_icons_without_changing_the_library_revision() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("icons.db");
    let seed = normalize_library(fixture(), None).unwrap();
    let library = Library::open_with_seed(&db_path, None, None, || Ok(Some(seed))).unwrap();
    let handle = start_server(library, ServerConfig::default()).unwrap();
    let port = handle.port();
    let origin = format!("http://127.0.0.1:{port}");
    let (_, _, lib_body) = http_request(port, "GET", "/api/library", &[], None);
    let initial: Value = serde_json::from_str(&lib_body).unwrap();
    let token = initial["token"].as_str().unwrap().to_string();
    let icon = "data:image/png;base64,iVBORw0KGgo=";

    let (denied, _, _) = http_request(
        port,
        "PUT",
        "/api/icons",
        &[("Origin", &origin)],
        Some(&json!({ "icons": { "github.com": icon } }).to_string()),
    );
    assert_eq!(denied, 403);

    for bad in [
        json!({ "icons": { "GitHub.com": icon } }),
        json!({ "icons": { "github.com": "https://github.com/favicon.ico" } }),
        json!({ "icons": { "github.com": "data:text/html;base64,PGI+" } }),
        json!({ "icons": [] }),
        json!({}),
    ] {
        let (status, _, _) = http_request(
            port,
            "PUT",
            "/api/icons",
            &[("Origin", &origin), ("X-Library-Token", &token)],
            Some(&bad.to_string()),
        );
        assert_eq!(status, 400, "{bad}");
    }

    let (saved, _, saved_body) = http_request(
        port,
        "PUT",
        "/api/icons",
        &[("Origin", &origin), ("X-Library-Token", &token)],
        Some(&json!({ "icons": { "github.com": icon, "docs.google.com": icon } }).to_string()),
    );
    assert_eq!(saved, 200);
    assert_eq!(
        serde_json::from_str::<Value>(&saved_body).unwrap()["saved"],
        2
    );

    let (_, _, icons_body) = http_request(port, "GET", "/api/icons", &[], None);
    let icons: Value = serde_json::from_str(&icons_body).unwrap();
    assert_eq!(icons["icons"]["github.com"], icon);
    assert_eq!(icons["icons"]["docs.google.com"], icon);

    let (_, _, after_body) = http_request(port, "GET", "/api/library", &[], None);
    let after: Value = serde_json::from_str(&after_body).unwrap();
    assert_eq!(after["version"], initial["version"]);
}

#[test]
fn moving_a_category_and_merging_libraries_persist_atomically_with_snapshot_restore() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("merge-category.db");
    let page = |id: &str, ws: &str, title: &str, url: &str, category: &str| {
        json!({
            "libraryId": id, "workspaceId": ws, "title": title, "url": url,
            "category": category, "groupId": -1, "tags": []
        })
    };
    let seed = json!({
        "schemaVersion": 1,
        "workspaces": [
            { "id": "work", "name": "Work", "color": 210, "archived": false },
            { "id": "personal", "name": "Personal", "color": 158, "archived": false }
        ],
        "groups": [],
        "tabs": [
            page("p-1", "work", "SQLite Docs", "https://sqlite.org/docs.html", "Databases"),
            page("p-2", "work", "Runbook", "https://example.com/runbook", "Ops"),
            page("p-3", "personal", "Home Lab", "https://example.com/homelab", "Infra")
        ]
    });
    let library =
        Library::open(&db_path, Some(LibraryDocument::parse(seed).unwrap()), None).unwrap();
    let token = library.token().to_string();
    let server_lib = library;
    let handle = start_server(server_lib, ServerConfig::default()).unwrap();
    let port = handle.port();
    let origin = format!("http://127.0.0.1:{port}");
    let auth = [("Origin", origin.as_str()), ("X-Library-Token", &token)];
    let put = |body: Value| -> Value {
        let (status, _, resp) =
            http_request(port, "PUT", "/api/library", &auth, Some(&body.to_string()));
        assert_eq!(status, 200, "{resp}");
        serde_json::from_str(&resp).unwrap()
    };
    let page_of = |state: &Value, id: &str| -> Value {
        state["data"]["tabs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["libraryId"] == id)
            .unwrap()
            .clone()
    };
    let workspace_ids = |state: &Value| -> Vec<String> {
        let mut ids: Vec<String> = state["data"]["workspaces"]
            .as_array()
            .unwrap()
            .iter()
            .map(|w| w["id"].as_str().unwrap().to_string())
            .collect();
        ids.sort();
        ids
    };

    let (_, _, initial_body) = http_request(port, "GET", "/api/library", &[], None);
    let initial: Value = serde_json::from_str(&initial_body).unwrap();

    let mut move_data = initial["data"].clone();
    move_data["workspaces"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "id": "research", "name": "Research", "archived": false }));
    for tab in move_data["tabs"].as_array_mut().unwrap() {
        if tab["libraryId"] == "p-1" {
            tab["workspaceId"] = json!("research");
        }
    }
    let moved = put(json!({
        "data": move_data,
        "version": initial["version"],
        "snapshotLabel": "Before moving “Databases” → Research"
    }));
    assert_eq!(workspace_ids(&moved), ["personal", "research", "work"]);
    assert_eq!(page_of(&moved, "p-1")["workspaceId"], "research");

    let mut merge_data = moved["data"].clone();
    for tab in merge_data["tabs"].as_array_mut().unwrap() {
        if tab["workspaceId"] == "work" || tab["workspaceId"] == "personal" {
            tab["workspaceId"] = json!("combined");
        }
    }
    merge_data["workspaces"] = json!([
        {
            "id": "combined", "name": "Combined", "color": 252, "archived": false,
            "categoryOrder": ["Infra", "Ops"]
        },
        { "id": "research", "name": "Research", "archived": false }
    ]);
    let merged = put(json!({
        "data": merge_data,
        "version": moved["version"],
        "snapshotLabel": "Before merging “Work” + “Personal” → “Combined”"
    }));
    assert_eq!(workspace_ids(&merged), ["combined", "research"]);
    assert_eq!(
        merged["data"]["workspaces"][0]["categoryOrder"],
        json!(["Infra", "Ops"])
    );
    let combined_pages = merged["data"]["tabs"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| t["workspaceId"] == "combined")
        .count();
    assert_eq!(combined_pages, 2);

    let (_, _, hist_body) = http_request(port, "GET", "/api/history?limit=100", &[], None);
    let hist: Value = serde_json::from_str(&hist_body).unwrap();
    let merge_snapshot_id = hist["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| {
            e["label"]
                .as_str()
                .is_some_and(|l| l.contains("Before merging"))
        })
        .expect("labeled merge snapshot")["id"]
        .clone();
    let (restore_status, _, restore_body) = http_request(
        port,
        "POST",
        &format!("/api/history/{merge_snapshot_id}/restore"),
        &auth,
        None,
    );
    assert_eq!(restore_status, 200, "{restore_body}");
    let restored: Value = serde_json::from_str(&restore_body).unwrap();
    assert_eq!(workspace_ids(&restored), ["personal", "research", "work"]);
    assert_eq!(page_of(&restored, "p-1")["workspaceId"], "research");

    let mut order_data = restored["data"].clone();
    for ws in order_data["workspaces"].as_array_mut().unwrap() {
        if ws["id"] == "work" {
            ws["categoryOrder"] = json!(["Ops", "Databases"]);
        }
    }
    put(json!({
        "data": order_data,
        "version": restored["version"],
        "skipSnapshot": true
    }));

    handle.shutdown();
    handle.join();
    let mut reopened = Library::open(&db_path, None, None).unwrap();
    let reopened_state = reopened.read().unwrap();
    let work = reopened_state.data.workspace("work").unwrap();
    assert_eq!(work.extra["categoryOrder"], json!(["Ops", "Databases"]));
}

#[test]
fn every_dashboard_module_and_stylesheet_is_served_with_its_type() {
    let dir = TempDir::new().unwrap();
    let library = Library::open(&dir.path().join("assets.db"), None, None).unwrap();
    let handle = start_server(library, ServerConfig::default()).unwrap();
    let port = handle.port();
    let base = url::Url::parse("http://dashboard.invalid/").unwrap();
    let import_re = ["from \"", "import(\""];

    let mut pending = vec!["/app.js".to_string()];
    let mut served = std::collections::BTreeSet::new();
    while let Some(path) = pending.pop() {
        if !served.insert(path.clone()) {
            continue;
        }
        let (status, head, body) = http_request(port, "GET", &path, &[], None);
        assert_eq!(status, 200, "{path} is not served");
        assert!(
            head.to_ascii_lowercase()
                .contains("content-type: text/javascript"),
            "{path} is not served as JavaScript"
        );
        let module_url = base.join(&path).unwrap();
        for marker in import_re {
            for (start, _) in body.match_indices(marker) {
                let rest = &body[start + marker.len()..];
                let spec = &rest[..rest.find('"').unwrap()];
                if spec.starts_with('.') {
                    pending.push(module_url.join(spec).unwrap().path().to_string());
                }
            }
        }
    }
    assert!(served.len() > 20, "only {} modules found", served.len());

    let (_, _, index) = http_request(port, "GET", "/", &[], None);
    let mut sheets = 0;
    for (at, _) in index.match_indices("rel=\"stylesheet\" href=\"") {
        let rest = &index[at + "rel=\"stylesheet\" href=\"".len()..];
        let href = &rest[..rest.find('"').unwrap()];
        let (status, head, _) = http_request(port, "GET", href, &[], None);
        assert_eq!(status, 200, "{href} is not served");
        assert!(
            head.to_ascii_lowercase().contains("content-type: text/css"),
            "{href} is not CSS"
        );
        sheets += 1;
    }
    assert!(
        sheets >= 2,
        "expected the shared tokens and dashboard styles"
    );
    handle.shutdown();
    handle.join();
}

#[test]
fn staged_extension_includes_every_file_the_browser_loads() {
    let dir = TempDir::new().unwrap();
    let ext_dir = dir.path().join("extension");
    stage_extension(&ext_dir, 8765).unwrap();
    let manifest: Value =
        serde_json::from_str(&fs::read_to_string(ext_dir.join("manifest.json")).unwrap()).unwrap();
    let quoted_after = |text: &str, marker: &str| -> Vec<String> {
        text.match_indices(marker)
            .map(|(at, _)| {
                let rest = &text[at + marker.len()..];
                rest[..rest.find('"').unwrap()].to_string()
            })
            .collect()
    };

    let mut stylesheets = Vec::new();
    let mut pending = vec![
        manifest["background"]["service_worker"]
            .as_str()
            .unwrap()
            .to_string(),
    ];
    let popup = fs::read_to_string(ext_dir.join("popup.html")).unwrap();
    pending.extend(quoted_after(&popup, "<script type=\"module\" src=\""));
    stylesheets.extend(quoted_after(&popup, "rel=\"stylesheet\" href=\""));
    for sheet in &stylesheets {
        assert!(
            ext_dir.join(sheet).is_file(),
            "staged extension is missing {sheet}"
        );
    }
    assert!(stylesheets.iter().any(|s| s == "design-tokens.css"));
    let base = url::Url::parse("chrome-extension://staged/").unwrap();
    let mut loaded = std::collections::BTreeSet::new();
    while let Some(rel) = pending.pop() {
        if !loaded.insert(rel.clone()) {
            continue;
        }
        let source = fs::read_to_string(ext_dir.join(&rel))
            .unwrap_or_else(|_| panic!("staged extension is missing {rel}"));
        let module_url = base.join(&rel).unwrap();
        let mut specs = quoted_after(&source, "from \"");
        specs.extend(quoted_after(&source, "files: [\""));
        specs.extend(quoted_after(&source, "js: [\""));
        for spec in specs {
            let resolved = module_url.join(&spec).unwrap();
            pending.push(resolved.path().trim_start_matches('/').to_string());
        }
    }
    for expected in [
        "background-service.js",
        "vault-bridge.js",
        "autofill.js",
        "config.js",
        "content-monitor.js",
        "popup.js",
    ] {
        assert!(
            loaded.contains(expected),
            "{expected} not reached: {loaded:?}"
        );
    }
}

#[test]
fn a_database_from_a_newer_tablibrary_is_refused_without_changes() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("newer.db");
    let seed = normalize_library(fixture(), None).unwrap();
    let mut library = Library::open(&db_path, Some(seed), None).unwrap();
    let version_written: i64 = library
        .connection()
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert!(version_written >= 1, "new databases record their schema");
    let before = library.read().unwrap().data;
    drop(library);

    let newer = version_written + 1;
    Connection::open(&db_path)
        .unwrap()
        .pragma_update(None, "user_version", newer)
        .unwrap();

    let err = Library::open(&db_path, None, None)
        .err()
        .expect("a newer schema must not open");
    assert!(
        err.to_string().contains("Update TabLibrary"),
        "unexpected error: {err}"
    );
    let raw = Connection::open(&db_path).unwrap();
    let still: i64 = raw
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(still, newer);
    let pages: i64 = raw
        .query_row("SELECT COUNT(*) FROM pages", [], |row| row.get(0))
        .unwrap();
    assert_eq!(pages, before.tabs.len() as i64);
}

#[test]
fn requests_never_recreate_a_library_removed_while_serving() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("served.db");
    let library = Library::open(
        &db_path,
        Some(normalize_library(fixture(), None).unwrap()),
        None,
    )
    .unwrap();
    let handle = start_server(library, ServerConfig::default()).unwrap();
    let port = handle.port();
    let (status, _, _) = http_request(port, "GET", "/api/library", &[], None);
    assert_eq!(status, 200);

    for suffix in ["", "-wal", "-shm"] {
        let file = dir.path().join(format!("served.db{suffix}"));
        if file.exists() {
            fs::remove_file(&file).unwrap();
        }
    }
    let (status, _, body) = http_request(port, "GET", "/api/library", &[], None);
    assert_eq!(status, 500, "{body}");
    assert!(
        !db_path.exists(),
        "a request recreated the removed database"
    );
    handle.shutdown();
    handle.join();
}

#[test]
fn concurrent_saves_with_the_same_version_let_exactly_one_win() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("concurrent.db");
    let library = Library::open(
        &db_path,
        Some(normalize_library(fixture(), None).unwrap()),
        None,
    )
    .unwrap();
    let token = library.token().to_string();
    let handle = start_server(library, ServerConfig::default()).unwrap();
    let port = handle.port();
    let origin = format!("http://127.0.0.1:{port}");
    let (_, _, body) = http_request(port, "GET", "/api/library", &[], None);
    let initial: Value = serde_json::from_str(&body).unwrap();

    let statuses: Vec<u16> = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..4)
            .map(|n| {
                let mut data = initial["data"].clone();
                data["tabs"][0]["title"] = json!(format!("Writer {n}"));
                let payload = json!({ "data": data, "version": initial["version"] }).to_string();
                let (origin, token) = (origin.clone(), token.clone());
                scope.spawn(move || {
                    http_request(
                        port,
                        "PUT",
                        "/api/library",
                        &[("Origin", &origin), ("X-Library-Token", &token)],
                        Some(&payload),
                    )
                    .0
                })
            })
            .collect();
        workers.into_iter().map(|w| w.join().unwrap()).collect()
    });
    assert_eq!(
        statuses.iter().filter(|&&s| s == 200).count(),
        1,
        "{statuses:?}"
    );
    assert_eq!(
        statuses.iter().filter(|&&s| s == 409).count(),
        3,
        "{statuses:?}"
    );
    handle.shutdown();
    handle.join();
}
