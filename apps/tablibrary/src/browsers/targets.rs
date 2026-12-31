// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Parses where a page should open and resolves it against installed browsers.

use serde_json::Value;
use std::collections::HashMap;

use crate::document::{Page, Workspace};

use super::{BrowserError, BrowserInfo, OpenTarget, SUPPORTED_BROWSERS, is_safe_id};

/// Where the dashboard would open the page if it were in `category`: the
/// page's own setting, then the category's, then its library's, else the
/// system default browser.
pub fn resolve_page_target(
    page: &Page,
    category: &str,
    workspace: &Workspace,
) -> Option<OpenTarget> {
    let category = workspace
        .extra
        .get("categoryOpenTargets")
        .and_then(|targets| targets.get(category));
    for setting in [
        page.extra.get("openTarget"),
        category,
        workspace.extra.get("openTarget"),
    ]
    .into_iter()
    .flatten()
    {
        if setting.as_str() == Some("system") {
            return None;
        }
        if let Ok(Some(target)) = parse_open_target(Some(setting)) {
            return Some(target);
        }
    }
    None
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
) -> Result<OpenExecutionPlan, BrowserError> {
    let by_id: HashMap<&str, &BrowserInfo> =
        discovered.iter().map(|b| (b.id.as_str(), b)).collect();
    let browser = by_id.get(target.browser_id.as_str()).ok_or_else(|| {
        BrowserError::Invalid(format!(
            "Browser '{}' is not installed or unavailable.",
            target.browser_id
        ))
    })?;

    if browser.id == "safari" {
        return Ok(OpenExecutionPlan::Safari {
            app_path: browser.app_path.clone(),
        });
    }

    let resolved_profile = if let Some(ref pid) = target.profile_id {
        if browser.profiles.is_empty() {
            if pid != "Default" {
                return Err(BrowserError::Invalid(format!(
                    "Unknown profile '{pid}' for {}.",
                    browser.name
                )));
            }
        } else if !browser.profiles.iter().any(|p| p.id == *pid) {
            return Err(BrowserError::Invalid(format!(
                "Unknown profile '{pid}' for {}.",
                browser.name
            )));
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
                BrowserError::Invalid(format!("Unknown Edge profile '{profile_id}'."))
            })?;
        if !profile.workspaces.iter().any(|w| w.id == *wid) {
            return Err(BrowserError::Invalid(format!(
                "Unknown Edge workspace '{wid}' in profile '{}'.",
                profile.name
            )));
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
