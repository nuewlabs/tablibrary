// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use super::*;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::PathBuf;

fn make_temp_dir(prefix: &str) -> PathBuf {
    let mut p = env::temp_dir();
    let pid = std::process::id();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    p.push(format!("{prefix}-{pid}-{nanos}"));
    fs::create_dir_all(&p).expect("create temp dir");
    p
}

#[test]
fn discovers_chrome_edge_workspaces_and_safari_safely() {
    let root = make_temp_dir("tab-lib-browsers");
    let apps = root.join("Applications");
    let support = root.join("ApplicationSupport");
    fs::create_dir_all(apps.join("Google Chrome.app")).unwrap();
    fs::create_dir_all(apps.join("Microsoft Edge.app")).unwrap();
    fs::create_dir_all(apps.join("Safari.app")).unwrap();

    let chrome_dir = support.join("Google/Chrome");
    fs::create_dir_all(&chrome_dir).unwrap();
    fs::write(
        chrome_dir.join("Local State"),
        serde_json::to_vec(&json!({
            "profile": {
                "info_cache": {
                    "Profile 2": { "name": "Work", "user_name": "wael@acme.test" },
                    "Default": { "name": "Personal", "user_name": "wael@home.test" },
                    "System Profile": { "name": "System" }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let edge_dir = support.join("Microsoft Edge");
    fs::create_dir_all(edge_dir.join("Default/Workspaces")).unwrap();
    fs::write(
        edge_dir.join("Local State"),
        serde_json::to_vec(&json!({
            "profile": {
                "info_cache": {
                    "Default": { "name": "Default", "user_name": "edge@acme.test" }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    fs::write(
        edge_dir.join("Default/Workspaces/WorkspacesCache"),
        serde_json::to_vec(&json!({
            "workspaces": [
                { "id": "guid-2", "name": "Engineering", "count": 9 },
                { "id": "guid-1", "name": "Design", "count": 3 },
                { "id": "../bad", "name": "Traversal" }
            ]
        }))
        .unwrap(),
    )
    .unwrap();

    let browsers = discover_browsers_with_roots(&[apps], &support);
    assert_eq!(browsers.len(), 3);
    assert_eq!(browsers[0].id, "chrome");
    assert!(!browsers[0].permission_denied);
    assert_eq!(browsers[0].profiles.len(), 2);
    assert_eq!(browsers[0].profiles[0].id, "Default");
    assert_eq!(browsers[0].profiles[1].id, "Profile 2");

    assert_eq!(browsers[1].id, "edge");
    assert!(!browsers[1].permission_denied);
    assert_eq!(browsers[1].profiles[0].workspaces.len(), 2);
    assert_eq!(browsers[1].profiles[0].workspaces[0].name, "Design");
    assert_eq!(browsers[1].profiles[0].workspaces[1].name, "Engineering");

    assert_eq!(browsers[2].id, "safari");
    assert!(!browsers[2].permission_denied);
    assert!(browsers[2].profiles.is_empty());

    // Validate target resolution against discovered fixture
    let valid_target = parse_open_target(Some(&json!({
        "browserId": "edge",
        "profileId": "Default",
        "workspaceId": "guid-2"
    })))
    .unwrap()
    .unwrap();
    let plan = resolve_open_plan(&valid_target, &browsers).unwrap();
    assert!(matches!(
        plan,
        OpenExecutionPlan::EdgeWorkspace {
            ref workspace_id, ..
        } if workspace_id == "guid-2"
    ));

    let bad_target = parse_open_target(Some(&json!({
        "browserId": "chrome",
        "profileId": "../escape"
    })));
    assert!(bad_target.is_err());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn validates_rejections_and_corrupt_files() {
    let root = make_temp_dir("tab-lib-browsers-corrupt");
    let apps = root.join("Applications");
    let support = root.join("ApplicationSupport");
    fs::create_dir_all(apps.join("Microsoft Edge.app")).unwrap();
    let edge_dir = support.join("Microsoft Edge");
    fs::create_dir_all(&edge_dir).unwrap();
    fs::write(edge_dir.join("Local State"), "{not-valid-json").unwrap();

    let browsers = discover_browsers_with_roots(&[apps], &support);
    assert_eq!(browsers.len(), 1);
    assert!(browsers[0].profiles.is_empty());

    assert!(parse_open_target(Some(&json!({ "browserId": "opera" }))).is_err());
    assert!(
        parse_open_target(Some(&json!({
            "browserId": "chrome",
            "workspaceId": "guid-1"
        })))
        .is_err()
    );
    assert!(
        parse_open_target(Some(&json!({
            "browserId": "safari",
            "profileId": "Default"
        })))
        .is_err()
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn discovers_windows_layout_and_skips_safari() {
    let root = make_temp_dir("tab-lib-browsers-win");
    let program_files = root.join("Program Files");
    let local = root.join("Local");
    let chrome_exe = program_files.join(r"Google\Chrome\Application\chrome.exe");
    let edge_exe = local.join(r"Microsoft\Edge\Application\msedge.exe");
    for exe in [&chrome_exe, &edge_exe] {
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(exe, b"").unwrap();
    }
    let chrome_data = local.join(r"Google\Chrome\User Data");
    fs::create_dir_all(&chrome_data).unwrap();
    fs::write(
        chrome_data.join("Local State"),
        serde_json::to_vec(&json!({
            "profile": { "info_cache": {
                "Profile 1": { "name": "Work" },
                "Default": { "name": "Personal" }
            } }
        }))
        .unwrap(),
    )
    .unwrap();

    let browsers = discover_windows_browsers_with_roots(&[local.clone(), program_files], &local);
    let ids: Vec<&str> = browsers.iter().map(|b| b.id.as_str()).collect();
    assert_eq!(ids, ["chrome", "edge"]);
    assert_eq!(browsers[0].app_path, chrome_exe.to_string_lossy());
    assert_eq!(browsers[0].profiles[0].id, "Default");
    assert_eq!(browsers[0].profiles[1].id, "Profile 1");
    assert_eq!(browsers[1].app_path, edge_exe.to_string_lossy());
    assert!(browsers[1].profiles.is_empty());

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn reports_permission_denied_when_local_state_is_unreadable() {
    use std::os::unix::fs::PermissionsExt;

    let root = make_temp_dir("tab-lib-browsers-eperm");
    let apps = root.join("Applications");
    let support = root.join("ApplicationSupport");
    fs::create_dir_all(apps.join("Google Chrome.app")).unwrap();
    let chrome_dir = support.join("Google/Chrome");
    fs::create_dir_all(&chrome_dir).unwrap();
    let local_state = chrome_dir.join("Local State");
    fs::write(&local_state, r#"{"profile":{"info_cache":{}}}"#).unwrap();

    let mut perms = fs::metadata(&local_state).unwrap().permissions();
    perms.set_mode(0o000);
    fs::set_permissions(&local_state, perms).unwrap();

    // Guard against running tests as root (where mode 0000 is still readable).
    let blocked = fs::read_to_string(&local_state).is_err();
    if blocked {
        let browsers = discover_browsers_with_roots(&[apps], &support);
        assert_eq!(browsers.len(), 1);
        assert_eq!(browsers[0].id, "chrome");
        assert!(browsers[0].profiles.is_empty());
        assert!(browsers[0].permission_denied);
    }

    let mut restore = fs::metadata(&local_state).unwrap().permissions();
    restore.set_mode(0o644);
    let _ = fs::set_permissions(&local_state, restore);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn merges_configured_profiles_and_clears_permission_denied() {
    let mut browsers = vec![
        BrowserInfo {
            id: "chrome".into(),
            name: "Google Chrome".into(),
            profiles: Vec::new(),
            permission_denied: true,
            app_path: "/Applications/Google Chrome.app".into(),
        },
        BrowserInfo {
            id: "edge".into(),
            name: "Microsoft Edge".into(),
            profiles: vec![BrowserProfileInfo {
                id: "Default".into(),
                name: "Work".into(),
                email: None,
                workspaces: Vec::new(),
            }],
            permission_denied: false,
            app_path: "/Applications/Microsoft Edge.app".into(),
        },
    ];

    let mut configured = BTreeMap::new();
    configured.insert(
        "chrome".into(),
        vec![
            BrowserProfileInfo {
                id: "Profile 2".into(),
                name: "NuewLabs".into(),
                email: Some("wael@nuewlabs.test".into()),
                workspaces: Vec::new(),
            },
            BrowserProfileInfo {
                id: "Default".into(),
                name: "Personal".into(),
                email: None,
                workspaces: Vec::new(),
            },
        ],
    );
    configured.insert(
        "edge".into(),
        vec![BrowserProfileInfo {
            id: "Default".into(),
            name: "Work".into(),
            email: None,
            workspaces: vec![EdgeWorkspaceInfo {
                id: "ws-guid-1".into(),
                name: "Engineering".into(),
                count: None,
            }],
        }],
    );

    merge_configured_profiles(&mut browsers, &configured);

    assert!(!browsers[0].permission_denied);
    assert_eq!(browsers[0].profiles.len(), 2);
    assert_eq!(browsers[0].profiles[0].id, "Default");
    assert_eq!(browsers[0].profiles[1].id, "Profile 2");
    assert_eq!(browsers[1].profiles[0].workspaces.len(), 1);

    let target = parse_open_target(Some(&json!({
        "browserId": "chrome",
        "profileId": "Profile 2"
    })))
    .unwrap()
    .unwrap();
    let plan = resolve_open_plan(&target, &browsers).unwrap();
    assert!(matches!(
        plan,
        OpenExecutionPlan::Chromium {
            profile_id: Some(ref pid),
            ..
        } if pid == "Profile 2"
    ));
}

#[test]
fn saves_and_reloads_configured_profiles_preserving_other_config_keys() {
    let root = make_temp_dir("tab-lib-config-profiles");
    let config_path = root.join("config.json");
    fs::write(&config_path, r#"{"port":9123,"backupRetention":10}"#).unwrap();

    assert!(save_configured_browser_profiles(&config_path, "safari", &[]).is_err());
    assert!(
        save_configured_browser_profiles(
            &config_path,
            "chrome",
            &[BrowserProfileInfo {
                id: "../bad".into(),
                name: "Escape".into(),
                email: None,
                workspaces: Vec::new(),
            }]
        )
        .is_err()
    );

    let saved = save_configured_browser_profiles(
        &config_path,
        "chrome",
        &[
            BrowserProfileInfo {
                id: "Profile 1".into(),
                name: "Work".into(),
                email: Some("w@acme.test".into()),
                workspaces: Vec::new(),
            },
            BrowserProfileInfo {
                id: "Default".into(),
                name: "Personal".into(),
                email: None,
                workspaces: Vec::new(),
            },
        ],
    )
    .unwrap();
    assert_eq!(saved["chrome"].len(), 2);
    assert_eq!(saved["chrome"][0].id, "Default");

    let raw: Value = serde_json::from_str(&fs::read_to_string(&config_path).unwrap()).unwrap();
    assert_eq!(raw["port"], 9123);
    assert_eq!(raw["backupRetention"], 10);

    let reloaded = load_configured_browser_profiles(&config_path);
    assert_eq!(reloaded, saved);

    let cleared = save_configured_browser_profiles(&config_path, "chrome", &[]).unwrap();
    assert!(cleared.is_empty());
    let raw_after: Value =
        serde_json::from_str(&fs::read_to_string(&config_path).unwrap()).unwrap();
    assert_eq!(raw_after["port"], 9123);
    assert!(raw_after.get("browserProfiles").is_none());

    let _ = fs::remove_dir_all(&root);
}
