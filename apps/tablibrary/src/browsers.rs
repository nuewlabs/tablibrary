// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use std::collections::{BTreeMap, HashMap, HashSet};
use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;
use std::time::Duration;

use crate::storage::set_private_file_perms;
use axum::http::StatusCode;
use directories::BaseDirs;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EdgeWorkspaceInfo {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserProfileInfo {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workspaces: Vec<EdgeWorkspaceInfo>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserInfo {
    pub id: String,
    pub name: String,
    pub profiles: Vec<BrowserProfileInfo>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub permission_denied: bool,
    #[serde(skip)]
    pub app_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenTarget {
    pub browser_id: String,
    pub profile_id: Option<String>,
    pub workspace_id: Option<String>,
}

struct BrowserSpec {
    id: &'static str,
    name: &'static str,
    app_bundle: &'static str,
    user_data_rel: Option<&'static str>,
    /// Executable relative to `%LOCALAPPDATA%` or a Program Files folder.
    windows_exe_rel: Option<&'static str>,
    /// User data folder relative to `%LOCALAPPDATA%`.
    windows_user_data_rel: Option<&'static str>,
    has_edge_workspaces: bool,
}

const SUPPORTED_BROWSERS: &[BrowserSpec] = &[
    BrowserSpec {
        id: "chrome",
        name: "Google Chrome",
        app_bundle: "Google Chrome.app",
        user_data_rel: Some("Google/Chrome"),
        windows_exe_rel: Some(r"Google\Chrome\Application\chrome.exe"),
        windows_user_data_rel: Some(r"Google\Chrome\User Data"),
        has_edge_workspaces: false,
    },
    BrowserSpec {
        id: "edge",
        name: "Microsoft Edge",
        app_bundle: "Microsoft Edge.app",
        user_data_rel: Some("Microsoft Edge"),
        windows_exe_rel: Some(r"Microsoft\Edge\Application\msedge.exe"),
        windows_user_data_rel: Some(r"Microsoft\Edge\User Data"),
        has_edge_workspaces: true,
    },
    BrowserSpec {
        id: "safari",
        name: "Safari",
        app_bundle: "Safari.app",
        user_data_rel: None,
        windows_exe_rel: None,
        windows_user_data_rel: None,
        has_edge_workspaces: false,
    },
];

pub fn is_safe_id(value: &str) -> bool {
    !value.is_empty()
        && value.chars().count() <= 128
        && !value.starts_with('-')
        && !value.contains("..")
        && !value.contains('/')
        && !value.contains('\\')
        && !value.chars().any(char::is_control)
}

fn parse_edge_workspaces(profile_dir: &Path) -> Vec<EdgeWorkspaceInfo> {
    let cache_path = profile_dir.join("Workspaces").join("WorkspacesCache");
    let raw = match fs::read_to_string(cache_path) {
        Ok(text) => text,
        Err(_) => return Vec::new(),
    };
    let parsed: Value = match serde_json::from_str(&raw) {
        Ok(val) => val,
        Err(_) => return Vec::new(),
    };
    let Some(entries) = parsed.get("workspaces").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for entry in entries {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let Some(id) = obj.get("id").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if !is_safe_id(id) || id.chars().any(char::is_whitespace) || !seen.insert(id.to_string()) {
            continue;
        }
        let name = obj
            .get("name")
            .or_else(|| obj.get("title"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id)
            .to_string();
        let count = obj
            .get("count")
            .or_else(|| obj.get("tabCount"))
            .and_then(Value::as_u64);
        out.push(EdgeWorkspaceInfo {
            id: id.to_string(),
            name,
            count,
        });
    }
    out.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then(a.name.cmp(&b.name))
    });
    out
}

fn parse_chromium_profiles(
    user_data_dir: &Path,
    include_edge_workspaces: bool,
) -> (Vec<BrowserProfileInfo>, bool) {
    let local_state = user_data_dir.join("Local State");
    let raw = match fs::read_to_string(local_state) {
        Ok(text) => text,
        Err(err) => {
            return (Vec::new(), err.kind() == io::ErrorKind::PermissionDenied);
        }
    };
    let parsed: Value = match serde_json::from_str(&raw) {
        Ok(val) => val,
        Err(_) => return (Vec::new(), false),
    };
    let Some(cache) = parsed
        .get("profile")
        .and_then(|p| p.get("info_cache"))
        .and_then(Value::as_object)
    else {
        return (Vec::new(), false);
    };

    let mut profiles = Vec::new();
    for (dir_name, meta) in cache {
        if matches!(dir_name.as_str(), "System Profile" | "Guest Profile") || !is_safe_id(dir_name)
        {
            continue;
        }
        let Some(meta_obj) = meta.as_object() else {
            continue;
        };
        let name = meta_obj
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(dir_name)
            .to_string();
        let email = meta_obj
            .get("user_name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let workspaces = if include_edge_workspaces {
            parse_edge_workspaces(&user_data_dir.join(dir_name))
        } else {
            Vec::new()
        };
        profiles.push(BrowserProfileInfo {
            id: dir_name.clone(),
            name,
            email,
            workspaces,
        });
    }

    profiles.sort_by(|a, b| {
        let a_default = a.id == "Default";
        let b_default = b.id == "Default";
        b_default
            .cmp(&a_default)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
    });
    (profiles, false)
}

pub fn discover_browsers_with_roots(app_dirs: &[PathBuf], app_support: &Path) -> Vec<BrowserInfo> {
    let mut out = Vec::new();
    for spec in SUPPORTED_BROWSERS {
        let Some(app_path) = app_dirs
            .iter()
            .map(|dir| dir.join(spec.app_bundle))
            .find(|candidate| candidate.exists())
        else {
            continue;
        };
        let (profiles, permission_denied) = match spec.user_data_rel {
            Some(rel) => parse_chromium_profiles(&app_support.join(rel), spec.has_edge_workspaces),
            None => (Vec::new(), false),
        };
        out.push(BrowserInfo {
            id: spec.id.to_string(),
            name: spec.name.to_string(),
            profiles,
            permission_denied,
            app_path: app_path.to_string_lossy().to_string(),
        });
    }
    out
}

/// Windows layout: executables under `%LOCALAPPDATA%` or Program Files and
/// profiles in `%LOCALAPPDATA%\<vendor>\User Data`.
pub fn discover_windows_browsers_with_roots(
    program_roots: &[PathBuf],
    local_app_data: &Path,
) -> Vec<BrowserInfo> {
    let mut out = Vec::new();
    for spec in SUPPORTED_BROWSERS {
        let Some(exe_rel) = spec.windows_exe_rel else {
            continue;
        };
        let Some(app_path) = program_roots
            .iter()
            .map(|dir| dir.join(exe_rel))
            .find(|candidate| candidate.is_file())
        else {
            continue;
        };
        let (profiles, permission_denied) = match spec.windows_user_data_rel {
            Some(rel) => {
                parse_chromium_profiles(&local_app_data.join(rel), spec.has_edge_workspaces)
            }
            None => (Vec::new(), false),
        };
        out.push(BrowserInfo {
            id: spec.id.to_string(),
            name: spec.name.to_string(),
            profiles,
            permission_denied,
            app_path: app_path.to_string_lossy().to_string(),
        });
    }
    out
}

fn sort_profiles(profiles: &mut [BrowserProfileInfo]) {
    profiles.sort_by(|a, b| {
        let a_default = a.id == "Default";
        let b_default = b.id == "Default";
        b_default
            .cmp(&a_default)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
    });
}

fn is_configurable_browser(browser_id: &str) -> bool {
    matches!(browser_id, "chrome" | "edge")
}

pub fn sanitize_configured_profiles(
    browser_id: &str,
    raw_profiles: &[BrowserProfileInfo],
) -> Result<Vec<BrowserProfileInfo>, String> {
    if !is_configurable_browser(browser_id) {
        return Err(format!(
            "Manual profiles are only supported for 'chrome' or 'edge' (got '{browser_id}')."
        ));
    }
    if raw_profiles.len() > 50 {
        return Err("At most 50 browser profiles can be configured per browser.".into());
    }
    let mut seen_ids = HashSet::new();
    let mut out = Vec::new();
    for entry in raw_profiles {
        let id = entry.id.trim();
        if id.is_empty() || matches!(id, "System Profile" | "Guest Profile") || !is_safe_id(id) {
            return Err(format!("Invalid profile directory ID '{id}'."));
        }
        if !seen_ids.insert(id.to_string()) {
            return Err(format!("Duplicate profile directory ID '{id}'."));
        }
        let raw_name = entry.name.trim();
        if raw_name.chars().count() > 120 {
            return Err(format!("Profile name for '{id}' exceeds 120 characters."));
        }
        let name = if raw_name.is_empty() {
            id.to_string()
        } else {
            raw_name.to_string()
        };
        let email = match entry.email.as_deref().map(str::trim) {
            None | Some("") => None,
            Some(s) if s.chars().count() > 160 => {
                return Err(format!("Email for profile '{id}' exceeds 160 characters."));
            }
            Some(s) => Some(s.to_string()),
        };

        let workspaces = if browser_id == "edge" {
            if entry.workspaces.len() > 50 {
                return Err(format!(
                    "Profile '{id}' exceeds 50 configured Edge workspaces."
                ));
            }
            let mut ws_seen = HashSet::new();
            let mut ws_out = Vec::new();
            for ws in &entry.workspaces {
                let ws_id = ws.id.trim();
                if !is_safe_id(ws_id) || ws_id.chars().any(char::is_whitespace) {
                    return Err(format!("Invalid Edge workspace ID '{ws_id}'."));
                }
                if !ws_seen.insert(ws_id.to_string()) {
                    return Err(format!("Duplicate Edge workspace ID '{ws_id}'."));
                }
                let ws_raw_name = ws.name.trim();
                let ws_name = if ws_raw_name.is_empty() {
                    ws_id.to_string()
                } else {
                    ws_raw_name.chars().take(120).collect()
                };
                ws_out.push(EdgeWorkspaceInfo {
                    id: ws_id.to_string(),
                    name: ws_name,
                    count: ws.count,
                });
            }
            ws_out.sort_by(|a, b| {
                a.name
                    .to_lowercase()
                    .cmp(&b.name.to_lowercase())
                    .then(a.name.cmp(&b.name))
            });
            ws_out
        } else if !entry.workspaces.is_empty() {
            return Err("Workspaces are only supported for Microsoft Edge profiles.".into());
        } else {
            Vec::new()
        };

        out.push(BrowserProfileInfo {
            id: id.to_string(),
            name,
            email,
            workspaces,
        });
    }
    sort_profiles(&mut out);
    Ok(out)
}

fn parse_tolerant_configured_map(
    raw_map: &Map<String, Value>,
) -> BTreeMap<String, Vec<BrowserProfileInfo>> {
    let mut out = BTreeMap::new();
    for (browser_id, val) in raw_map {
        if !is_configurable_browser(browser_id) {
            continue;
        }
        let Some(arr) = val.as_array() else {
            continue;
        };
        let mut seen = HashSet::new();
        let mut profiles = Vec::new();
        for item in arr {
            let Ok(parsed) = serde_json::from_value::<BrowserProfileInfo>(item.clone()) else {
                continue;
            };
            let id = parsed.id.trim().to_string();
            if id.is_empty()
                || matches!(id.as_str(), "System Profile" | "Guest Profile")
                || !is_safe_id(&id)
                || !seen.insert(id.clone())
            {
                continue;
            }
            let raw_name = parsed.name.trim();
            let name = if raw_name.is_empty() {
                id.clone()
            } else {
                raw_name.chars().take(120).collect()
            };
            let email = parsed
                .email
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.chars().take(160).collect());
            let mut workspaces = Vec::new();
            if browser_id == "edge" {
                let mut ws_seen = HashSet::new();
                for ws in parsed.workspaces {
                    let ws_id = ws.id.trim().to_string();
                    if !is_safe_id(&ws_id)
                        || ws_id.chars().any(char::is_whitespace)
                        || !ws_seen.insert(ws_id.clone())
                    {
                        continue;
                    }
                    let ws_name = ws.name.trim();
                    workspaces.push(EdgeWorkspaceInfo {
                        id: ws_id.clone(),
                        name: if ws_name.is_empty() {
                            ws_id
                        } else {
                            ws_name.chars().take(120).collect()
                        },
                        count: ws.count,
                    });
                }
                workspaces.sort_by(|a, b| {
                    a.name
                        .to_lowercase()
                        .cmp(&b.name.to_lowercase())
                        .then(a.name.cmp(&b.name))
                });
            }
            profiles.push(BrowserProfileInfo {
                id,
                name,
                email,
                workspaces,
            });
        }
        if !profiles.is_empty() {
            sort_profiles(&mut profiles);
            out.insert(browser_id.clone(), profiles);
        }
    }
    out
}

pub fn load_configured_browser_profiles(
    config_path: &Path,
) -> BTreeMap<String, Vec<BrowserProfileInfo>> {
    let Ok(raw) = fs::read_to_string(config_path) else {
        return BTreeMap::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return BTreeMap::new();
    };
    let Some(bp) = parsed.get("browserProfiles").and_then(Value::as_object) else {
        return BTreeMap::new();
    };
    parse_tolerant_configured_map(bp)
}

pub fn save_configured_browser_profiles(
    config_path: &Path,
    browser_id: &str,
    profiles: &[BrowserProfileInfo],
) -> Result<BTreeMap<String, Vec<BrowserProfileInfo>>, (StatusCode, String)> {
    let sanitized = sanitize_configured_profiles(browser_id, profiles)
        .map_err(|msg| (StatusCode::BAD_REQUEST, msg))?;

    let mut root_obj = match fs::read_to_string(config_path) {
        Ok(raw) => serde_json::from_str::<Value>(&raw)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default(),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Map::new(),
        Err(err) => {
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to read config.json: {err}"),
            ));
        }
    };

    let mut map = root_obj
        .get("browserProfiles")
        .and_then(Value::as_object)
        .map(parse_tolerant_configured_map)
        .unwrap_or_default();

    if sanitized.is_empty() {
        map.remove(browser_id);
    } else {
        map.insert(browser_id.to_string(), sanitized);
    }

    if map.is_empty() {
        root_obj.remove("browserProfiles");
    } else {
        let bp_val = serde_json::to_value(&map).map_err(|err| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to serialize browserProfiles: {err}"),
            )
        })?;
        root_obj.insert("browserProfiles".into(), bp_val);
    }

    if let Some(parent) = config_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|err| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to prepare config directory: {err}"),
            )
        })?;
    }

    let serialized = serde_json::to_string_pretty(&Value::Object(root_obj)).map_err(|err| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Failed to format config.json: {err}"),
        )
    })?;

    let tmp_name = format!(
        "{}.tmp.{}",
        config_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("config.json"),
        std::process::id()
    );
    let tmp_path = config_path.with_file_name(tmp_name);
    fs::write(&tmp_path, format!("{serialized}\n")).map_err(|err| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Failed to write config.json: {err}"),
        )
    })?;
    let _ = set_private_file_perms(&tmp_path);
    if let Err(err) = fs::rename(&tmp_path, config_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Failed to save config.json: {err}"),
        ));
    }
    let _ = set_private_file_perms(config_path);

    Ok(map)
}

pub fn merge_configured_profiles(
    browsers: &mut [BrowserInfo],
    configured: &BTreeMap<String, Vec<BrowserProfileInfo>>,
) {
    for browser in browsers.iter_mut() {
        if browser.id == "safari" {
            continue;
        }
        let Some(extra) = configured.get(&browser.id) else {
            continue;
        };
        for item in extra {
            if let Some(existing) = browser.profiles.iter_mut().find(|p| p.id == item.id) {
                if browser.id == "edge" && !item.workspaces.is_empty() {
                    for ws in &item.workspaces {
                        if !existing.workspaces.iter().any(|w| w.id == ws.id) {
                            existing.workspaces.push(ws.clone());
                        }
                    }
                    existing.workspaces.sort_by(|a, b| {
                        a.name
                            .to_lowercase()
                            .cmp(&b.name.to_lowercase())
                            .then(a.name.cmp(&b.name))
                    });
                }
            } else {
                browser.profiles.push(item.clone());
            }
        }
        if !browser.profiles.is_empty() {
            sort_profiles(&mut browser.profiles);
            browser.permission_denied = false;
        }
    }
}

pub fn discover_browsers() -> Vec<BrowserInfo> {
    #[cfg(windows)]
    {
        let local_app_data = env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .or_else(|| BaseDirs::new().map(|b| b.data_local_dir().to_path_buf()))
            .unwrap_or_default();
        discover_windows_browsers_with_roots(&crate::win::program_roots(), &local_app_data)
    }
    #[cfg(not(windows))]
    {
        if !cfg!(target_os = "macos") {
            return Vec::new();
        }
        let home = BaseDirs::new()
            .map(|b| b.home_dir().to_path_buf())
            .or_else(|| env::var_os("HOME").map(PathBuf::from));
        let mut app_dirs = vec![PathBuf::from("/Applications")];
        if let Some(ref home_dir) = home {
            app_dirs.push(home_dir.join("Applications"));
        }
        let app_support = home
            .map(|h| h.join("Library").join("Application Support"))
            .unwrap_or_default();
        discover_browsers_with_roots(&app_dirs, &app_support)
    }
}

pub fn discover_browsers_with_config(config_path: Option<&Path>) -> Vec<BrowserInfo> {
    let mut list = discover_browsers();
    if let Some(path) = config_path {
        let configured = load_configured_browser_profiles(path);
        merge_configured_profiles(&mut list, &configured);
    }
    list
}

pub fn parse_open_target(raw: Option<&Value>) -> Result<Option<OpenTarget>, String> {
    let Some(val) = raw else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let Some(obj) = val.as_object() else {
        return Err("target must be an object.".into());
    };
    let browser_id = obj
        .get("browserId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "target.browserId must be a non-empty string.".to_string())?;
    if !SUPPORTED_BROWSERS.iter().any(|spec| spec.id == browser_id) {
        return Err(format!("Unsupported browser '{browser_id}'."));
    }

    let profile_id = match obj.get("profileId") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v
                .as_str()
                .map(str::trim)
                .ok_or_else(|| "target.profileId must be a string.".to_string())?;
            if s.is_empty() {
                None
            } else {
                if !is_safe_id(s) {
                    return Err("target.profileId contains invalid characters.".into());
                }
                if browser_id == "safari" {
                    return Err("Safari does not support opening into a specific profile.".into());
                }
                Some(s.to_string())
            }
        }
    };

    let workspace_id = match obj.get("workspaceId") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v
                .as_str()
                .map(str::trim)
                .ok_or_else(|| "target.workspaceId must be a string.".to_string())?;
            if s.is_empty() {
                None
            } else {
                if !is_safe_id(s) || s.chars().any(char::is_whitespace) {
                    return Err("target.workspaceId contains invalid characters.".into());
                }
                if browser_id != "edge" {
                    return Err("Workspaces are only supported for Microsoft Edge.".into());
                }
                Some(s.to_string())
            }
        }
    };

    Ok(Some(OpenTarget {
        browser_id: browser_id.to_string(),
        profile_id,
        workspace_id,
    }))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenExecutionPlan {
    Safari {
        app_path: String,
    },
    Chromium {
        app_path: String,
        profile_id: Option<String>,
    },
    EdgeWorkspace {
        app_path: String,
        profile_id: String,
        workspace_id: String,
    },
}

pub fn resolve_open_plan(
    target: &OpenTarget,
    discovered: &[BrowserInfo],
) -> Result<OpenExecutionPlan, (StatusCode, String)> {
    let by_id: HashMap<&str, &BrowserInfo> =
        discovered.iter().map(|b| (b.id.as_str(), b)).collect();
    let browser = by_id.get(target.browser_id.as_str()).ok_or_else(|| {
        (
            StatusCode::BAD_REQUEST,
            format!(
                "Browser '{}' is not installed or unavailable.",
                target.browser_id
            ),
        )
    })?;

    if browser.id == "safari" {
        return Ok(OpenExecutionPlan::Safari {
            app_path: browser.app_path.clone(),
        });
    }

    let resolved_profile = if let Some(ref pid) = target.profile_id {
        if browser.profiles.is_empty() {
            if pid != "Default" {
                return Err((
                    StatusCode::BAD_REQUEST,
                    format!("Unknown profile '{pid}' for {}.", browser.name),
                ));
            }
        } else if !browser.profiles.iter().any(|p| p.id == *pid) {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("Unknown profile '{pid}' for {}.", browser.name),
            ));
        }
        Some(pid.clone())
    } else {
        None
    };

    if let Some(ref wid) = target.workspace_id {
        let profile_id = resolved_profile
            .clone()
            .unwrap_or_else(|| "Default".to_string());
        let profile = browser
            .profiles
            .iter()
            .find(|p| p.id == profile_id)
            .ok_or_else(|| {
                (
                    StatusCode::BAD_REQUEST,
                    format!("Unknown Edge profile '{profile_id}'."),
                )
            })?;
        if !profile.workspaces.iter().any(|w| w.id == *wid) {
            return Err((
                StatusCode::BAD_REQUEST,
                format!(
                    "Unknown Edge workspace '{wid}' in profile '{}'.",
                    profile.name
                ),
            ));
        }
        return Ok(OpenExecutionPlan::EdgeWorkspace {
            app_path: browser.app_path.clone(),
            profile_id,
            workspace_id: wid.clone(),
        });
    }

    Ok(OpenExecutionPlan::Chromium {
        app_path: browser.app_path.clone(),
        profile_id: resolved_profile,
    })
}

fn default_https_browser_app() -> Option<String> {
    let output = Command::new("osascript")
        .args([
            "-l",
            "JavaScript",
            "-e",
            "ObjC.import('AppKit'); const u = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString('https://example.com')); u ? ObjC.unwrap(u.path) : '';",
        ])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if path.is_empty() { None } else { Some(path) }
}

fn supports_new_window_flag(app_path: &str) -> bool {
    let base = app_path.rsplit('/').next().unwrap_or("").to_lowercase();
    matches!(
        base.as_str(),
        "google chrome.app"
            | "brave browser.app"
            | "microsoft edge.app"
            | "chromium.app"
            | "vivaldi.app"
            | "firefox.app"
            | "firefox developer edition.app"
            | "zen.app"
            | "zen browser.app"
    )
}

fn launch_default_browser(urls: &[String], new_window: bool) -> Result<bool, (StatusCode, String)> {
    #[cfg(windows)]
    if cfg!(windows) {
        return launch_default_browser_windows(urls, new_window);
    }
    if cfg!(target_os = "macos") {
        let mut opened_in_new_window = false;
        if new_window
            && let Some(app_path) = default_https_browser_app()
            && supports_new_window_flag(&app_path)
            && let Ok(status) = Command::new("open")
                .args(["-na", &app_path, "--args", "--new-window"])
                .args(urls)
                .status()
            && status.success()
        {
            opened_in_new_window = true;
        }
        if !opened_in_new_window {
            let status = Command::new("open").args(urls).status().map_err(|err| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("Failed to launch browser: {err}"),
                )
            })?;
            if !status.success() {
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "macOS open exited with an error.".into(),
                ));
            }
        }
        Ok(opened_in_new_window)
    } else if cfg!(target_os = "linux") {
        for u in urls {
            let status = Command::new("xdg-open").arg(u).status().map_err(|err| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("Failed to launch browser: {err}"),
                )
            })?;
            if !status.success() {
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "xdg-open exited with an error.".into(),
                ));
            }
        }
        Ok(false)
    } else {
        Err((
            StatusCode::NOT_IMPLEMENTED,
            "Automatic browser opening is not supported on this OS.".into(),
        ))
    }
}

pub fn launch_urls_with_target(
    urls: &[String],
    new_window: bool,
    target: Option<&OpenTarget>,
    config_path: Option<&Path>,
) -> Result<bool, (StatusCode, String)> {
    let Some(target) = target else {
        return launch_default_browser(urls, new_window);
    };
    if !cfg!(any(target_os = "macos", windows)) {
        return Err((
            StatusCode::NOT_IMPLEMENTED,
            "Targeted browser, profile, and workspace launching is currently only supported on macOS and Windows.".into(),
        ));
    }

    let discovered = discover_browsers_with_config(config_path);
    let plan = resolve_open_plan(target, &discovered)?;
    #[cfg(windows)]
    {
        launch_plan_windows(plan, urls, new_window)
    }
    #[cfg(not(windows))]
    {
        launch_plan_macos(plan, urls, new_window)
    }
}

/// Starts a browser without waiting for it: on Windows the first launch
/// becomes the long-lived browser process.
#[cfg(windows)]
fn spawn_detached(exe: &Path, args: &[String]) -> Result<(), (StatusCode, String)> {
    use std::process::Stdio;
    Command::new(exe)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|err| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to launch browser: {err}"),
            )
        })
}

#[cfg(windows)]
fn windows_supports_new_window_flag(exe: &Path) -> bool {
    let base = exe
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    matches!(
        base.as_str(),
        "chrome.exe"
            | "msedge.exe"
            | "brave.exe"
            | "chromium.exe"
            | "vivaldi.exe"
            | "firefox.exe"
            | "zen.exe"
    )
}

#[cfg(windows)]
fn launch_default_browser_windows(
    urls: &[String],
    new_window: bool,
) -> Result<bool, (StatusCode, String)> {
    if new_window
        && let Some(exe) = crate::win::default_https_browser_exe()
        && exe.is_file()
        && windows_supports_new_window_flag(&exe)
    {
        let mut args = vec!["--new-window".to_string()];
        args.extend(urls.iter().cloned());
        if spawn_detached(&exe, &args).is_ok() {
            return Ok(true);
        }
    }
    for url in urls {
        crate::win::shell_open(url).map_err(|err| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to launch browser: {err}"),
            )
        })?;
    }
    Ok(false)
}

#[cfg(windows)]
fn launch_plan_windows(
    plan: OpenExecutionPlan,
    urls: &[String],
    new_window: bool,
) -> Result<bool, (StatusCode, String)> {
    match plan {
        OpenExecutionPlan::Safari { .. } => Err((
            StatusCode::BAD_REQUEST,
            "Safari is not available on Windows.".into(),
        )),
        OpenExecutionPlan::Chromium {
            app_path,
            profile_id,
        } => {
            let mut args = Vec::new();
            if let Some(pid) = profile_id {
                args.push(format!("--profile-directory={pid}"));
            }
            if new_window {
                args.push("--new-window".into());
            }
            args.extend(urls.iter().cloned());
            spawn_detached(Path::new(&app_path), &args)?;
            Ok(new_window)
        }
        OpenExecutionPlan::EdgeWorkspace {
            app_path,
            profile_id,
            workspace_id,
        } => {
            let exe = Path::new(&app_path);
            let profile_arg = format!("--profile-directory={profile_id}");
            spawn_detached(
                exe,
                &[
                    profile_arg.clone(),
                    format!("--launch-workspace={workspace_id}"),
                ],
            )?;
            // Edge adds later tabs to the profile's last active window, so let
            // the workspace window open and take focus first.
            thread::sleep(Duration::from_millis(1500));
            let mut args = vec![profile_arg];
            args.extend(urls.iter().cloned());
            spawn_detached(exe, &args)?;
            Ok(false)
        }
    }
}

#[cfg(not(windows))]
fn launch_plan_macos(
    plan: OpenExecutionPlan,
    urls: &[String],
    new_window: bool,
) -> Result<bool, (StatusCode, String)> {
    match plan {
        OpenExecutionPlan::Safari { app_path } => {
            let status = Command::new("open")
                .args(["-a", &app_path])
                .args(urls)
                .status()
                .map_err(|err| {
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("Failed to launch Safari: {err}"),
                    )
                })?;
            if !status.success() {
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Failed to open URLs in Safari.".into(),
                ));
            }
            Ok(false)
        }
        OpenExecutionPlan::Chromium {
            app_path,
            profile_id,
        } => {
            let mut args: Vec<String> = Vec::new();
            let mut opened_new_win = false;
            if profile_id.is_some() || new_window {
                args.push("-na".into());
                args.push(app_path);
                args.push("--args".into());
                if let Some(pid) = profile_id {
                    args.push(format!("--profile-directory={pid}"));
                }
                if new_window {
                    args.push("--new-window".into());
                    opened_new_win = true;
                }
            } else {
                args.push("-a".into());
                args.push(app_path);
            }
            let status = Command::new("open")
                .args(&args)
                .args(urls)
                .status()
                .map_err(|err| {
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("Failed to launch browser: {err}"),
                    )
                })?;
            if !status.success() {
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Browser launcher exited with an error.".into(),
                ));
            }
            Ok(opened_new_win)
        }
        OpenExecutionPlan::EdgeWorkspace {
            app_path,
            profile_id,
            workspace_id,
        } => {
            let launch_status = Command::new("open")
                .args([
                    "-a",
                    &app_path,
                    "--args",
                    &format!("--profile-directory={profile_id}"),
                    &format!("--launch-workspace={workspace_id}"),
                ])
                .status()
                .map_err(|err| {
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("Failed to launch Microsoft Edge workspace: {err}"),
                    )
                })?;
            if !launch_status.success() {
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Failed to open Microsoft Edge workspace window.".into(),
                ));
            }

            // Allow Edge to open or focus the target workspace window before creating tabs.
            thread::sleep(Duration::from_millis(450));

            let script = r#"
on run argv
  tell application "Microsoft Edge"
    activate
    if (count of windows) is 0 then
      make new window
    end if
    tell front window
      repeat with u in argv
        make new tab at end of tabs with properties {URL:(u as text)}
      end repeat
    end tell
  end tell
end run
"#;
            let output = Command::new("osascript")
                .args(["-e", script])
                .args(urls)
                .output()
                .map_err(|err| {
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("Failed to run osascript for Edge workspace: {err}"),
                    )
                })?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr);
                if stderr.contains("-1743")
                    || stderr.to_lowercase().contains("not authorized")
                    || stderr.to_lowercase().contains("not permitted")
                {
                    return Err((
                        StatusCode::FORBIDDEN,
                        "macOS Automation permission is required to open tabs inside Microsoft Edge Workspaces. Enable permission under System Settings → Privacy & Security → Automation.".into(),
                    ));
                }
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!(
                        "Could not open URLs in Microsoft Edge workspace: {}",
                        stderr.trim()
                    ),
                ));
            }
            Ok(false)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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

        let browsers =
            discover_windows_browsers_with_roots(&[local.clone(), program_files], &local);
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
}
