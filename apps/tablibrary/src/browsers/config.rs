// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Browser profiles the user configured by hand, saved in config.json.

use crate::storage::set_private_file_perms;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io;
use std::path::Path;

use super::{
    BrowserError, BrowserInfo, BrowserProfileInfo, EdgeWorkspaceInfo, is_safe_id, sort_profiles,
};

pub(super) fn is_configurable_browser(browser_id: &str) -> bool {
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

pub(super) fn parse_tolerant_configured_map(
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
) -> Result<BTreeMap<String, Vec<BrowserProfileInfo>>, BrowserError> {
    let sanitized =
        sanitize_configured_profiles(browser_id, profiles).map_err(BrowserError::Invalid)?;

    let mut root_obj = match fs::read_to_string(config_path) {
        Ok(raw) => serde_json::from_str::<Value>(&raw)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default(),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Map::new(),
        Err(err) => {
            return Err(BrowserError::Failed(format!(
                "Failed to read config.json: {err}"
            )));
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
            BrowserError::Failed(format!("Failed to serialize browserProfiles: {err}"))
        })?;
        root_obj.insert("browserProfiles".into(), bp_val);
    }

    if let Some(parent) = config_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|err| {
            BrowserError::Failed(format!("Failed to prepare config directory: {err}"))
        })?;
    }

    let serialized = serde_json::to_string_pretty(&Value::Object(root_obj))
        .map_err(|err| BrowserError::Failed(format!("Failed to format config.json: {err}")))?;

    let tmp_name = format!(
        "{}.tmp.{}",
        config_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("config.json"),
        std::process::id()
    );
    let tmp_path = config_path.with_file_name(tmp_name);
    fs::write(&tmp_path, format!("{serialized}\n"))
        .map_err(|err| BrowserError::Failed(format!("Failed to write config.json: {err}")))?;
    let _ = set_private_file_perms(&tmp_path);
    if let Err(err) = fs::rename(&tmp_path, config_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(BrowserError::Failed(format!(
            "Failed to save config.json: {err}"
        )));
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
