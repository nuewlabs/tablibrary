// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Installed browsers and profiles, user profile settings, and opening pages
//! in a chosen browser, profile, or Edge workspace.

use serde::{Deserialize, Serialize};
use std::fmt;

mod config;
mod discovery;
mod launch;
mod targets;
#[cfg(test)]
mod tests;

pub use self::config::{
    load_configured_browser_profiles, merge_configured_profiles, sanitize_configured_profiles,
    save_configured_browser_profiles,
};
use self::discovery::sort_profiles;
pub use self::discovery::{
    discover_browsers, discover_browsers_with_config, discover_browsers_with_roots,
    discover_windows_browsers_with_roots,
};
pub use self::launch::{dashboard_url, launch_urls_with_target, open_dashboard};

pub use self::targets::{
    OpenExecutionPlan, parse_open_target, resolve_open_plan, resolve_page_target,
};

/// Why opening pages or saving browser settings failed, independent of how
/// the caller reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BrowserError {
    /// The request named an unknown browser or profile, or invalid settings.
    Invalid(String),
    /// Profile-specific opening is not available on this platform.
    Unsupported(String),
    /// The operating system denied access to the browser.
    PermissionDenied(String),
    /// Reading configuration or launching the browser failed.
    Failed(String),
}

impl fmt::Display for BrowserError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (BrowserError::Invalid(msg)
        | BrowserError::Unsupported(msg)
        | BrowserError::PermissionDenied(msg)
        | BrowserError::Failed(msg)) = self;
        f.write_str(msg)
    }
}

impl std::error::Error for BrowserError {}

impl From<BrowserError> for crate::model::LibraryError {
    fn from(err: BrowserError) -> Self {
        match err {
            BrowserError::Invalid(msg) => Self::Validation(msg),
            other => Self::Other(other.to_string()),
        }
    }
}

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
