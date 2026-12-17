// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Finds installed Chromium-family browsers, their profiles, and Edge workspaces.

use directories::BaseDirs;
use serde_json::Value;
use std::collections::HashSet;
use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use super::{
    BrowserInfo, BrowserProfileInfo, EdgeWorkspaceInfo, SUPPORTED_BROWSERS, is_safe_id,
    load_configured_browser_profiles, merge_configured_profiles,
};

pub(super) fn parse_edge_workspaces(profile_dir: &Path) -> Vec<EdgeWorkspaceInfo> {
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

pub(super) fn parse_chromium_profiles(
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

pub(super) fn sort_profiles(profiles: &mut [BrowserProfileInfo]) {
    profiles.sort_by(|a, b| {
        let a_default = a.id == "Default";
        let b_default = b.id == "Default";
        b_default
            .cmp(&a_default)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
    });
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
