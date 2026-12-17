// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Starts browsers on macOS, Windows, and Linux.

use std::path::Path;
use std::process::Command;
use std::thread;
use std::time::Duration;

use url::Url;

use super::{
    BrowserError, OpenExecutionPlan, OpenTarget, discover_browsers_with_config, resolve_open_plan,
};

/// Edge adds new tabs to the profile's last active window, so a workspace
/// launch needs time to open and focus its window before tabs are added.
/// Edge signals neither, so this is a fixed allowance.
#[cfg(windows)]
const EDGE_WORKSPACE_SETTLE: Duration = Duration::from_millis(1500);
#[cfg(not(windows))]
const EDGE_WORKSPACE_SETTLE: Duration = Duration::from_millis(450);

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

/// The dashboard address for `port`, optionally opened on a workspace and
/// pre-filled search.
pub fn dashboard_url(port: u16, workspace: Option<&str>, query: Option<&str>) -> String {
    let mut url = Url::parse(&format!("http://localhost:{port}/"))
        .expect("a localhost URL with a port always parses");
    if let Some(ws) = workspace.map(str::trim).filter(|s| !s.is_empty())
        && let Ok(mut segments) = url.path_segments_mut()
    {
        segments.clear();
        segments.push("ws");
        segments.push(ws);
    }
    if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
        url.query_pairs_mut().append_pair("q", q);
    }
    url.to_string()
}

/// Opens the dashboard in the default browser.
pub fn open_dashboard(
    port: u16,
    workspace: Option<&str>,
    query: Option<&str>,
) -> Result<(), BrowserError> {
    launch_default_browser(&[dashboard_url(port, workspace, query)], false).map(|_| ())
}

fn launch_default_browser(urls: &[String], new_window: bool) -> Result<bool, BrowserError> {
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
            let status = Command::new("open")
                .args(urls)
                .status()
                .map_err(|err| BrowserError::Failed(format!("Failed to launch browser: {err}")))?;
            if !status.success() {
                return Err(BrowserError::Failed(
                    "macOS open exited with an error.".into(),
                ));
            }
        }
        Ok(opened_in_new_window)
    } else if cfg!(target_os = "linux") {
        for u in urls {
            let status = Command::new("xdg-open")
                .arg(u)
                .status()
                .map_err(|err| BrowserError::Failed(format!("Failed to launch browser: {err}")))?;
            if !status.success() {
                return Err(BrowserError::Failed(
                    "xdg-open exited with an error.".into(),
                ));
            }
        }
        Ok(false)
    } else {
        Err(BrowserError::Unsupported(
            "Automatic browser opening is not supported on this OS.".into(),
        ))
    }
}

pub fn launch_urls_with_target(
    urls: &[String],
    new_window: bool,
    target: Option<&OpenTarget>,
    config_path: Option<&Path>,
) -> Result<bool, BrowserError> {
    let Some(target) = target else {
        return launch_default_browser(urls, new_window);
    };
    if !cfg!(any(target_os = "macos", windows)) {
        return Err(BrowserError::Unsupported(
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
fn spawn_detached(exe: &Path, args: &[String]) -> Result<(), BrowserError> {
    use std::process::Stdio;
    Command::new(exe)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|err| BrowserError::Failed(format!("Failed to launch browser: {err}")))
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
fn launch_default_browser_windows(urls: &[String], new_window: bool) -> Result<bool, BrowserError> {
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
        crate::win::shell_open(url)
            .map_err(|err| BrowserError::Failed(format!("Failed to launch browser: {err}")))?;
    }
    Ok(false)
}

#[cfg(windows)]
fn launch_plan_windows(
    plan: OpenExecutionPlan,
    urls: &[String],
    new_window: bool,
) -> Result<bool, BrowserError> {
    match plan {
        OpenExecutionPlan::Safari { .. } => Err(BrowserError::Invalid(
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
            thread::sleep(EDGE_WORKSPACE_SETTLE);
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
) -> Result<bool, BrowserError> {
    match plan {
        OpenExecutionPlan::Safari { app_path } => {
            let status = Command::new("open")
                .args(["-a", &app_path])
                .args(urls)
                .status()
                .map_err(|err| BrowserError::Failed(format!("Failed to launch Safari: {err}")))?;
            if !status.success() {
                return Err(BrowserError::Failed(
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
                .map_err(|err| BrowserError::Failed(format!("Failed to launch browser: {err}")))?;
            if !status.success() {
                return Err(BrowserError::Failed(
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
                    BrowserError::Failed(format!(
                        "Failed to launch Microsoft Edge workspace: {err}"
                    ))
                })?;
            if !launch_status.success() {
                return Err(BrowserError::Failed(
                    "Failed to open Microsoft Edge workspace window.".into(),
                ));
            }

            thread::sleep(EDGE_WORKSPACE_SETTLE);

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
                    BrowserError::Failed(format!(
                        "Failed to run osascript for Edge workspace: {err}"
                    ))
                })?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr);
                if stderr.contains("-1743")
                    || stderr.to_lowercase().contains("not authorized")
                    || stderr.to_lowercase().contains("not permitted")
                {
                    return Err(BrowserError::PermissionDenied(
                        "macOS Automation permission is required to open tabs inside Microsoft Edge Workspaces. Enable permission under System Settings → Privacy & Security → Automation.".into(),
                    ));
                }
                return Err(BrowserError::Failed(format!(
                    "Could not open URLs in Microsoft Edge workspace: {}",
                    stderr.trim()
                )));
            }
            Ok(false)
        }
    }
}
