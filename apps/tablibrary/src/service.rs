// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::extension::stage_extension;
use crate::model::LibraryError;
use crate::paths::{AppPaths, HOME_ENV, LAUNCHD_LABEL};
use crate::server::probe_health;
use crate::storage::{Library, create_private_file, ensure_private_dir};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use url::Url;

fn xml_escape(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

pub fn render_launchd_plist(
    bin_path: &Path,
    port: u16,
    log_path: &Path,
    home_override: Option<&Path>,
) -> String {
    let bin = xml_escape(&bin_path.display().to_string());
    let log = xml_escape(&log_path.display().to_string());
    let env_section = match home_override {
        Some(home) => {
            let escaped = xml_escape(&home.display().to_string());
            format!(
                "  <key>EnvironmentVariables</key>\n  <dict>\n    <key>{HOME_ENV}</key>\n    <string>{escaped}</string>\n  </dict>\n"
            )
        }
        None => String::new(),
    };
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{bin}</string>
    <string>serve</string>
    <string>--port</string>
    <string>{port}</string>
  </array>
{env_section}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>{log}</string>
  <key>StandardErrorPath</key>
  <string>{log}</string>
</dict>
</plist>
"#
    )
}

pub fn build_open_url(port: u16, workspace: Option<&str>, query: Option<&str>) -> String {
    let mut url = Url::parse(&format!("http://localhost:{port}/")).expect("valid base url");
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

pub fn open_browser(
    port: u16,
    workspace: Option<&str>,
    query: Option<&str>,
) -> Result<(), LibraryError> {
    let url = build_open_url(port, workspace, query);
    let cmd = if cfg!(target_os = "macos") {
        "open"
    } else if cfg!(target_os = "linux") {
        "xdg-open"
    } else {
        return Err(LibraryError::Other(format!(
            "Automatic browser opening is not supported on this OS. Open {url} manually."
        )));
    };
    let status = Command::new(cmd).arg(&url).status()?;
    if !status.success() {
        return Err(LibraryError::Other(format!(
            "Failed to open {url} via {cmd}."
        )));
    }
    Ok(())
}

pub fn migrate_db(from: &Path, to: &Path, force: bool) -> Result<(), LibraryError> {
    if !from.is_file() {
        return Err(LibraryError::Other(format!(
            "Source database not found: {}",
            from.display()
        )));
    }
    if matches!(
        (fs::canonicalize(from), fs::canonicalize(to)),
        (Ok(a), Ok(b)) if a == b
    ) {
        return Err(LibraryError::Other(
            "Source and destination database paths are identical.".into(),
        ));
    }
    if to.exists() && !force {
        return Err(LibraryError::Other(format!(
            "Destination database already exists at {}. Pass --force to replace it (a backup will be saved first).",
            to.display()
        )));
    }
    let source_lib = Library::open(from, None, None)?;
    if to.exists()
        && let Some(parent) = to.parent()
    {
        let backups_dir = parent.join("backups");
        let existing = Library::open(to, None, Some(&backups_dir))?;
        let backup_path = existing.create_rotated_backup(
            &backups_dir,
            crate::paths::DEFAULT_BACKUP_RETENTION,
            None,
        )?;
        println!(
            "Backed up existing destination DB to {}",
            backup_path.display()
        );
    }
    source_lib.backup_to(to)?;
    let _verified = Library::open(to, None, None)?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn launchd_domain() -> Result<String, LibraryError> {
    let output = Command::new("id").arg("-u").output()?;
    if !output.status.success() {
        return Err(LibraryError::Other("Unable to determine user UID.".into()));
    }
    let uid = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Ok(format!("gui/{uid}"))
}

#[cfg(target_os = "macos")]
fn run_launchctl(args: &[&str]) -> Result<std::process::Output, LibraryError> {
    Ok(Command::new("launchctl").args(args).output()?)
}

pub fn service_command(action: &str, paths: &AppPaths, port: u16) -> Result<(), LibraryError> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (action, paths, port);
        return Err(LibraryError::Other(
            "Background service management currently supports macOS (launchd) only. Use `tablibrary serve` on this OS.".into(),
        ));
    }

    #[cfg(target_os = "macos")]
    {
        let domain = launchd_domain()?;
        let service_target = format!("{domain}/{LAUNCHD_LABEL}");
        let plist_str = paths.plist_path.display().to_string();
        let home_override = env::var_os(HOME_ENV)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);

        match action {
            "install" => {
                if let Some(parent) = paths.plist_path.parent() {
                    fs::create_dir_all(parent)?;
                }
                ensure_private_dir(&paths.data_dir)?;
                if let Some(log_parent) = paths.log_path.parent() {
                    ensure_private_dir(log_parent)?;
                }
                let exe = env::current_exe()?;
                let plist =
                    render_launchd_plist(&exe, port, &paths.log_path, home_override.as_deref());
                fs::write(&paths.plist_path, plist)?;
                let _ = run_launchctl(&["bootout", &service_target]);
                let out = run_launchctl(&["bootstrap", &domain, &plist_str])?;
                if !out.status.success() {
                    return Err(LibraryError::Other(format!(
                        "launchctl bootstrap failed: {}",
                        String::from_utf8_lossy(&out.stderr).trim()
                    )));
                }
                println!("Installed and started {LAUNCHD_LABEL}");
                println!("Plist: {}", paths.plist_path.display());
                println!("Database: {}", paths.db_path.display());
                println!("Logs: {}", paths.log_path.display());
                if let Err(err) = stage_extension(&paths.extension_dir, port) {
                    eprintln!("Warning: could not stage browser extension: {err}");
                } else {
                    println!("Extension: {}", paths.extension_dir.display());
                }
            }
            "uninstall" => {
                let _ = run_launchctl(&["bootout", &service_target]);
                if paths.plist_path.exists() {
                    fs::remove_file(&paths.plist_path)?;
                }
                println!("Uninstalled {LAUNCHD_LABEL}");
            }
            "start" => {
                if let Some(health) = probe_health(port) {
                    println!("TabLibrary is already running on http://127.0.0.1:{port} ({health})");
                    return Ok(());
                }
                if !paths.plist_path.exists() {
                    return Err(LibraryError::Other(
                        "Service is not installed yet. Run `tablibrary service install` first."
                            .into(),
                    ));
                }
                let out = run_launchctl(&["bootstrap", &domain, &plist_str])?;
                if !out.status.success() {
                    let kick = run_launchctl(&["kickstart", "-k", &service_target])?;
                    if !kick.status.success() {
                        return Err(LibraryError::Other(format!(
                            "Could not start service: {}",
                            String::from_utf8_lossy(&kick.stderr).trim()
                        )));
                    }
                }
                println!("Started {LAUNCHD_LABEL}");
            }
            "stop" => {
                let out = run_launchctl(&["bootout", &service_target])?;
                if !out.status.success() {
                    return Err(LibraryError::Other(format!(
                        "Could not stop service: {}",
                        String::from_utf8_lossy(&out.stderr).trim()
                    )));
                }
                println!("Stopped {LAUNCHD_LABEL}");
            }
            "restart" => {
                let out = run_launchctl(&["kickstart", "-k", &service_target])?;
                if !out.status.success() {
                    return Err(LibraryError::Other(format!(
                        "Could not restart service: {}",
                        String::from_utf8_lossy(&out.stderr).trim()
                    )));
                }
                println!("Restarted {LAUNCHD_LABEL}");
            }
            "status" => {
                let installed = paths.plist_path.exists();
                let loaded = run_launchctl(&["print", &service_target])
                    .map(|o| o.status.success())
                    .unwrap_or(false);
                let health = probe_health(port);
                println!("Installed: {}", if installed { "yes" } else { "no" });
                println!("Launchd loaded: {}", if loaded { "yes" } else { "no" });
                match health {
                    Some(h) => println!("HTTP health (127.0.0.1:{port}): ok ({h})"),
                    None => println!("HTTP health (127.0.0.1:{port}): unreachable"),
                }
                println!("Database: {}", paths.db_path.display());
                println!("Log: {}", paths.log_path.display());
            }
            "logs" => {
                if !paths.log_path.exists() {
                    create_private_file(&paths.log_path)?;
                    println!("No log output yet at {}", paths.log_path.display());
                    return Ok(());
                }
                let content = fs::read_to_string(&paths.log_path)?;
                let lines: Vec<&str> = content.lines().collect();
                let start = lines.len().saturating_sub(80);
                for line in &lines[start..] {
                    println!("{line}");
                }
            }
            other => {
                return Err(LibraryError::Other(format!(
                    "Unknown service action: {other}"
                )));
            }
        }
        Ok(())
    }
}
