// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Installs and controls the background service: a launchd agent on macOS
//! and a Task Scheduler task on Windows.

use crate::model::LibraryError;
use crate::paths::{AppPaths, HOME_ENV, LAUNCHD_LABEL};
use crate::storage::{create_private_file, ensure_private_dir};
#[cfg(any(target_os = "macos", windows))]
use std::fs;
use std::path::Path;

pub fn executable_is_in_app_bundle(executable: &Path) -> bool {
    let Some(macos_dir) = executable.parent() else {
        return false;
    };
    let Some(contents_dir) = macos_dir.parent() else {
        return false;
    };
    let Some(bundle_dir) = contents_dir.parent() else {
        return false;
    };
    macos_dir.file_name().is_some_and(|name| name == "MacOS")
        && contents_dir
            .file_name()
            .is_some_and(|name| name == "Contents")
        && bundle_dir.extension().is_some_and(|ext| ext == "app")
}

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
    data_dir: Option<&Path>,
) -> String {
    let bin = xml_escape(&bin_path.display().to_string());
    let log = xml_escape(&log_path.display().to_string());
    let env_section = match data_dir {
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
    <string>--background-log</string>
    <string>{log}</string>
  </array>
{env_section}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>PathState</key>
    <dict>
      <key>{bin}</key>
      <true/>
    </dict>
  </dict>
  <key>ExitTimeOut</key>
  <integer>20</integer>
  <key>StandardOutPath</key>
  <string>{log}</string>
  <key>StandardErrorPath</key>
  <string>{log}</string>
</dict>
</plist>
"#
    )
}

/// Quotes one argument for the Windows command-line parser.
fn quote_windows_arg(arg: &str) -> String {
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
            continue;
        }
        if ch == '"' {
            out.extend(std::iter::repeat_n('\\', backslashes * 2 + 1));
        } else {
            out.extend(std::iter::repeat_n('\\', backslashes));
        }
        out.push(ch);
        backslashes = 0;
    }
    out.extend(std::iter::repeat_n('\\', backslashes * 2));
    out.push('"');
    out
}

/// Renders a per-user Task Scheduler definition that starts the service at
/// sign-in without a console window and restarts it if it stops unexpectedly.
pub fn render_task_scheduler_xml(
    bin_path: &Path,
    port: u16,
    log_path: &Path,
    data_dir: Option<&Path>,
    user_id: &str,
) -> String {
    let command = xml_escape(&bin_path.display().to_string());
    let mut args = format!(
        "serve --port {port} --background-log {}",
        quote_windows_arg(&log_path.display().to_string())
    );
    if let Some(dir) = data_dir {
        args.push_str(" --data-dir ");
        args.push_str(&quote_windows_arg(&dir.display().to_string()));
    }
    let args = xml_escape(&args);
    let user = xml_escape(user_id);
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>TabLibrary local service ({LAUNCHD_LABEL})</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>{user}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>{user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{command}</Command>
      <Arguments>{args}</Arguments>
    </Exec>
  </Actions>
</Task>
"#
    )
}

#[cfg(not(target_os = "macos"))]
pub fn launch_app(paths: &AppPaths, port: u16) -> Result<(), LibraryError> {
    let _ = (paths, port);
    Err(LibraryError::Other(
        "The TabLibrary app launcher is available on macOS only.".into(),
    ))
}

#[cfg(target_os = "macos")]
pub fn launch_app(paths: &AppPaths, port: u16) -> Result<(), LibraryError> {
    let result = launch_app_macos(paths, port);
    if let Err(err) = &result {
        let message = format!("{err}\n\nLog: {}", paths.log_path.display());
        if let Err(alert_err) = show_launch_alert(&message) {
            return Err(LibraryError::Other(format!(
                "{err}; could not show the launch alert: {alert_err}"
            )));
        }
    }
    result
}

#[cfg(target_os = "macos")]
fn launch_app_macos(paths: &AppPaths, port: u16) -> Result<(), LibraryError> {
    let executable = std::env::current_exe()?;
    if is_translocated_app_path(&executable) {
        return Err(LibraryError::Other(
            "Move TabLibrary to Applications, then open it again.".into(),
        ));
    }

    if !paths.service_definition_path.exists()
        || launch_agent_program_is_stale(&paths.service_definition_path)?
    {
        service_command("install", paths, port)?;
    }

    let health = crate::server::probe_health(port);
    if health
        .as_ref()
        .and_then(|value| value.get("version"))
        .and_then(serde_json::Value::as_str)
        != Some(crate::VERSION)
    {
        service_command(
            if health.is_some() { "restart" } else { "start" },
            paths,
            port,
        )?;
    }

    let ready = wait_until(LAUNCH_READY_TIMEOUT, || {
        crate::server::probe_health(port)
            .and_then(|health| health.get("version")?.as_str().map(str::to_owned))
            .as_deref()
            == Some(crate::VERSION)
    });
    if ready {
        return Ok(crate::browsers::open_dashboard(port, None, None)?);
    }

    Err(LibraryError::Other(format!(
        "TabLibrary did not become ready with version {} within 5 seconds.",
        crate::VERSION
    )))
}

#[cfg(target_os = "macos")]
fn is_translocated_app_path(path: &Path) -> bool {
    path.components()
        .any(|component| component.as_os_str() == "AppTranslocation")
}

#[cfg(target_os = "macos")]
fn launch_agent_program_is_stale(plist_path: &Path) -> Result<bool, LibraryError> {
    let output = std::process::Command::new("plutil")
        .args(["-extract", "ProgramArguments.0", "raw", "-o", "-"])
        .arg(plist_path)
        .output()?;
    if !output.status.success() {
        return Err(LibraryError::Other(format!(
            "Could not read the LaunchAgent program path: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    let program = String::from_utf8_lossy(&output.stdout);
    Ok(!Path::new(program.trim()).is_file())
}

#[cfg(target_os = "macos")]
fn show_launch_alert(message: &str) -> Result<(), LibraryError> {
    let escaped = message
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n");
    let script = format!(
        "display alert \"TabLibrary\" message \"{escaped}\" as critical buttons {{\"OK\"}}"
    );
    let status = std::process::Command::new("osascript")
        .arg("-e")
        .arg(script)
        .status()?;
    if !status.success() {
        return Err(LibraryError::Other(
            "osascript returned a failure while showing the launch alert.".into(),
        ));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn launchd_domain() -> Result<String, LibraryError> {
    let output = std::process::Command::new("id").arg("-u").output()?;
    if !output.status.success() {
        return Err(LibraryError::Other("Unable to determine user UID.".into()));
    }
    let uid = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Ok(format!("gui/{uid}"))
}

#[cfg(target_os = "macos")]
fn run_launchctl(args: &[&str]) -> Result<std::process::Output, LibraryError> {
    Ok(std::process::Command::new("launchctl")
        .args(args)
        .output()?)
}

pub fn service_command(action: &str, paths: &AppPaths, port: u16) -> Result<(), LibraryError> {
    if action == "logs" {
        return print_service_logs(paths);
    }
    platform_service_command(action, paths, port)
}

/// How long a clean shutdown may take before the service manager forces it.
#[cfg(any(target_os = "macos", windows))]
const STOP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// How long a started service may take to answer its health check.
#[cfg(windows)]
const START_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// How long the app launcher waits for the current version to answer.
#[cfg(target_os = "macos")]
const LAUNCH_READY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// How long launchd may take to relaunch a cleanly exited service; its
/// throttling alone can delay a relaunch by up to 10 seconds.
#[cfg(target_os = "macos")]
const RELAUNCH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// How often to re-check a process or health endpoint while waiting. Neither
/// platform signals another process's exit or an HTTP server becoming ready,
/// so waits poll against a deadline.
#[cfg(any(target_os = "macos", windows))]
const POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(200);

#[cfg(any(target_os = "macos", windows))]
fn wait_until(timeout: std::time::Duration, mut done: impl FnMut() -> bool) -> bool {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if done() {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(POLL_INTERVAL);
    }
}

#[cfg(any(target_os = "macos", windows))]
fn wait_for_health(port: u16, up: bool, timeout: std::time::Duration) -> bool {
    wait_until(timeout, || {
        crate::server::probe_health(port).is_some() == up
    })
}

/// The pid recorded in `runtime.json` for a server on `port`.
#[cfg(any(target_os = "macos", windows))]
fn runtime_pid(paths: &AppPaths, port: u16) -> Option<u32> {
    let doc: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&paths.runtime_path).ok()?).ok()?;
    (doc.get("port")?.as_u64()? == u64::from(port))
        .then(|| doc.get("pid")?.as_u64()?.try_into().ok())
        .flatten()
}

/// The pid of the TabLibrary server answering on `port`, confirmed by both
/// its health response and `runtime.json`, so a stale file can never direct
/// a stop request at an unrelated process.
#[cfg(any(target_os = "macos", windows))]
fn running_service_pid(paths: &AppPaths, port: u16) -> Option<u32> {
    let health = crate::server::probe_health(port)?;
    let pid: u32 = health.get("pid")?.as_u64()?.try_into().ok()?;
    (runtime_pid(paths, port) == Some(pid)).then_some(pid)
}

#[cfg(any(target_os = "macos", windows))]
fn signal_shutdown(pid: u32) -> bool {
    #[cfg(windows)]
    {
        crate::win::request_shutdown(crate::win::StopTarget::Server, pid)
    }
    #[cfg(unix)]
    {
        let Ok(pid) = libc::pid_t::try_from(pid) else {
            return false;
        };
        // SAFETY: kill only sends a signal; the pid was confirmed above.
        unsafe { libc::kill(pid, libc::SIGTERM) == 0 }
    }
}

/// Asks the running service to finish in-flight requests, close the
/// database, and remove `runtime.json`. Returns true once it has exited;
/// false when nothing confirmable is running or it did not exit in time.
#[cfg(any(target_os = "macos", windows))]
fn request_graceful_stop(paths: &AppPaths, port: u16) -> bool {
    let Some(pid) = running_service_pid(paths, port) else {
        return false;
    };
    if !signal_shutdown(pid) {
        return false;
    }
    wait_until(STOP_TIMEOUT, || {
        crate::server::probe_health(port).is_none() && runtime_pid(paths, port) != Some(pid)
    })
}

/// Asks the vault helpers that browsers started from `exe` to exit, and
/// returns the processes still running from it. A browser starts its helper
/// again when the extension next needs the vault.
#[cfg(windows)]
pub fn close_vault_hosts(exe: &Path) -> Result<Vec<u32>, LibraryError> {
    use crate::win::{StopTarget, other_processes_running, request_shutdown};
    let asked: Vec<u32> = other_processes_running(exe)?
        .into_iter()
        .filter(|pid| request_shutdown(StopTarget::VaultHost, *pid))
        .collect();
    let mut running = Vec::new();
    let mut lookup = Ok(());
    wait_until(STOP_TIMEOUT, || match other_processes_running(exe) {
        Ok(pids) => {
            running = pids;
            !running.iter().any(|pid| asked.contains(pid))
        }
        Err(err) => {
            lookup = Err(err);
            true
        }
    });
    lookup?;
    Ok(running)
}

/// Frees the program file after the server stopped, so an update can replace
/// it. Other processes are the person's to close, so they are only named.
#[cfg(windows)]
fn release_program_file() {
    let found = std::env::current_exe()
        .map_err(LibraryError::from)
        .and_then(|exe| Ok((close_vault_hosts(&exe)?, exe)));
    match found {
        Ok((running, _)) if running.is_empty() => {}
        Ok((running, exe)) => {
            let pids: Vec<String> = running.iter().map(u32::to_string).collect();
            eprintln!(
                "Warning: {} is still in use (process {}), so Windows cannot replace or delete it yet. \
                 Close AI apps connected to TabLibrary, then run this command again.",
                exe.display(),
                pids.join(", ")
            );
        }
        Err(err) => {
            eprintln!("Warning: could not check for other running TabLibrary processes: {err}")
        }
    }
}

fn print_service_logs(paths: &AppPaths) -> Result<(), LibraryError> {
    let lines = crate::logfile::tail_lines(&paths.log_path, 80)?;
    if lines.is_empty() {
        if let Some(log_parent) = paths.log_path.parent() {
            ensure_private_dir(log_parent)?;
        }
        create_private_file(&paths.log_path)?;
        println!("No log output yet at {}", paths.log_path.display());
        return Ok(());
    }
    for line in &lines {
        println!("{line}");
    }
    Ok(())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn platform_service_command(action: &str, paths: &AppPaths, port: u16) -> Result<(), LibraryError> {
    let _ = (action, paths, port);
    Err(LibraryError::Other(
        "Background service management supports macOS (launchd) and Windows (Task Scheduler). Use `tablibrary serve` on this OS.".into(),
    ))
}

#[cfg(target_os = "macos")]
fn platform_service_command(action: &str, paths: &AppPaths, port: u16) -> Result<(), LibraryError> {
    use crate::extension::update_extension;
    use crate::paths::LAUNCHD_LABEL;
    use crate::server::probe_health;
    use std::env;

    {
        let domain = launchd_domain()?;
        let service_target = format!("{domain}/{LAUNCHD_LABEL}");
        let plist_str = paths.service_definition_path.display().to_string();

        match action {
            "install" => {
                if let Some(parent) = paths.service_definition_path.parent() {
                    fs::create_dir_all(parent)?;
                }
                ensure_private_dir(&paths.data_dir)?;
                if let Some(log_parent) = paths.log_path.parent() {
                    ensure_private_dir(log_parent)?;
                }
                let exe = env::current_exe()?;
                let plist = render_launchd_plist(
                    &exe,
                    port,
                    &paths.log_path,
                    paths.data_dir_override.as_deref(),
                );
                fs::write(&paths.service_definition_path, plist)?;
                let _ = run_launchctl(&["bootout", &service_target]);
                let out = run_launchctl(&["bootstrap", &domain, &plist_str])?;
                if !out.status.success() {
                    return Err(LibraryError::Other(format!(
                        "launchctl bootstrap failed: {}",
                        String::from_utf8_lossy(&out.stderr).trim()
                    )));
                }
                println!("Installed and started {LAUNCHD_LABEL}");
                println!("Plist: {}", paths.service_definition_path.display());
                println!("Database: {}", paths.db_path.display());
                println!("Logs: {}", paths.log_path.display());
                if let Err(err) = update_extension(paths, port) {
                    eprintln!("Warning: could not stage browser extension: {err}");
                } else {
                    println!("Extension: {}", paths.extension_dir.display());
                }
            }

            "uninstall" => {
                let _ = run_launchctl(&["bootout", &service_target]);
                if paths.service_definition_path.exists() {
                    fs::remove_file(&paths.service_definition_path)?;
                }
                println!("Uninstalled {LAUNCHD_LABEL}");
            }
            "start" => {
                if let Some(health) = probe_health(port) {
                    println!("TabLibrary is already running on http://127.0.0.1:{port} ({health})");
                    return Ok(());
                }
                if !paths.service_definition_path.exists() {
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
                // A clean exit lets launchd's KeepAlive relaunch the service.
                let relaunched = request_graceful_stop(paths, port)
                    && wait_for_health(port, true, RELAUNCH_TIMEOUT);
                if !relaunched {
                    let out = run_launchctl(&["kickstart", "-k", &service_target])?;
                    if !out.status.success() {
                        return Err(LibraryError::Other(format!(
                            "Could not restart service: {}",
                            String::from_utf8_lossy(&out.stderr).trim()
                        )));
                    }
                }
                println!("Restarted {LAUNCHD_LABEL}");
            }
            "status" => {
                let installed = paths.service_definition_path.exists();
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
            other => {
                return Err(LibraryError::Other(format!(
                    "Unknown service action: {other}"
                )));
            }
        }
        Ok(())
    }
}

#[cfg(windows)]
fn run_schtasks(args: &[&str]) -> Result<std::process::Output, LibraryError> {
    Ok(std::process::Command::new("schtasks.exe")
        .args(args)
        .output()?)
}

#[cfg(windows)]
fn schtasks_error(out: &std::process::Output) -> String {
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if stderr.is_empty() {
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    } else {
        stderr
    }
}

#[cfg(windows)]
fn current_windows_user() -> Result<String, LibraryError> {
    let user = std::env::var("USERNAME")
        .ok()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| LibraryError::Other("Unable to determine the Windows user name.".into()))?;
    Ok(
        match std::env::var("USERDOMAIN").ok().filter(|v| !v.is_empty()) {
            Some(domain) => format!("{domain}\\{user}"),
            None => user,
        },
    )
}

/// Task Scheduler reads task XML most reliably as UTF-16 with a BOM.
#[cfg(windows)]
fn write_utf16_file(path: &Path, text: &str) -> Result<(), LibraryError> {
    let mut bytes = vec![0xFF, 0xFE];
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    fs::write(path, bytes)?;
    Ok(())
}

#[cfg(windows)]
fn platform_service_command(action: &str, paths: &AppPaths, port: u16) -> Result<(), LibraryError> {
    use crate::extension::update_extension;
    use crate::paths::WINDOWS_TASK_NAME;
    use crate::server::probe_health;

    let task = WINDOWS_TASK_NAME;
    let installed = || {
        run_schtasks(&["/Query", "/TN", task])
            .map(|o| o.status.success())
            .unwrap_or(false)
    };
    let run_task = || -> Result<(), LibraryError> {
        let out = run_schtasks(&["/Run", "/TN", task])?;
        if !out.status.success() {
            return Err(LibraryError::Other(format!(
                "Could not start the {task} scheduled task: {}",
                schtasks_error(&out)
            )));
        }
        if !wait_for_health(port, true, START_TIMEOUT) {
            eprintln!(
                "Warning: {task} did not answer on http://127.0.0.1:{port} yet. Check `tablibrary service logs`."
            );
        }
        Ok(())
    };
    // `schtasks /End` terminates the process outright, so it is only the
    // fallback when the server ignores a clean stop request.
    let stop_service = || -> Result<(), LibraryError> {
        if request_graceful_stop(paths, port) {
            return Ok(());
        }
        let _ = run_schtasks(&["/End", "/TN", task])?;
        if wait_for_health(port, false, START_TIMEOUT) {
            Ok(())
        } else {
            Err(LibraryError::Other(format!(
                "Could not stop TabLibrary on http://127.0.0.1:{port}."
            )))
        }
    };

    match action {
        "install" => {
            ensure_private_dir(&paths.data_dir)?;
            if let Some(log_parent) = paths.log_path.parent() {
                ensure_private_dir(log_parent)?;
            }
            let exe = std::env::current_exe()?;
            let xml = render_task_scheduler_xml(
                &exe,
                port,
                &paths.log_path,
                paths.data_dir_override.as_deref(),
                &current_windows_user()?,
            );
            write_utf16_file(&paths.service_definition_path, &xml)?;
            if installed() {
                stop_service()?;
            }
            let definition = paths.service_definition_path.display().to_string();
            let out = run_schtasks(&["/Create", "/TN", task, "/XML", &definition, "/F"])?;
            if !out.status.success() {
                return Err(LibraryError::Other(format!(
                    "Could not register the {task} scheduled task: {}",
                    schtasks_error(&out)
                )));
            }
            if probe_health(port).is_none() {
                run_task()?;
            }
            println!("Installed and started the {task} scheduled task (runs at sign-in)");
            println!("Task definition: {definition}");
            println!("Database: {}", paths.db_path.display());
            println!("Logs: {}", paths.log_path.display());
            if let Err(err) = update_extension(paths, port) {
                eprintln!("Warning: could not stage browser extension: {err}");
            } else {
                println!("Extension: {}", paths.extension_dir.display());
            }
        }
        "uninstall" => {
            if installed() {
                stop_service()?;
                let out = run_schtasks(&["/Delete", "/TN", task, "/F"])?;
                if !out.status.success() {
                    return Err(LibraryError::Other(format!(
                        "Could not remove the {task} scheduled task: {}",
                        schtasks_error(&out)
                    )));
                }
            }
            if paths.service_definition_path.exists() {
                fs::remove_file(&paths.service_definition_path)?;
            }
            println!("Uninstalled the {task} scheduled task");
            release_program_file();
        }
        "start" => {
            if let Some(health) = probe_health(port) {
                println!("TabLibrary is already running on http://127.0.0.1:{port} ({health})");
                return Ok(());
            }
            if !installed() {
                return Err(LibraryError::Other(
                    "Service is not installed yet. Run `tablibrary service install` first.".into(),
                ));
            }
            run_task()?;
            println!("Started the {task} scheduled task");
        }
        "stop" => {
            if !installed() {
                return Err(LibraryError::Other(
                    "Service is not installed. Nothing to stop.".into(),
                ));
            }
            stop_service()?;
            println!("Stopped the {task} scheduled task");
            release_program_file();
        }
        "restart" => {
            if !installed() {
                return Err(LibraryError::Other(
                    "Service is not installed yet. Run `tablibrary service install` first.".into(),
                ));
            }
            stop_service()?;
            run_task()?;
            println!("Restarted the {task} scheduled task");
        }
        "status" => {
            let health = probe_health(port);
            println!(
                "Installed (Task Scheduler): {}",
                if installed() { "yes" } else { "no" }
            );
            match health {
                Some(h) => println!("HTTP health (127.0.0.1:{port}): ok ({h})"),
                None => println!("HTTP health (127.0.0.1:{port}): unreachable"),
            }
            println!("Database: {}", paths.db_path.display());
            println!("Log: {}", paths.log_path.display());
        }
        other => {
            return Err(LibraryError::Other(format!(
                "Unknown service action: {other}"
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "macos")]
    use super::is_translocated_app_path;
    use super::{executable_is_in_app_bundle, render_launchd_plist};
    use std::path::Path;

    #[test]
    fn launch_agent_stops_restarting_after_its_binary_is_removed() {
        let binary = Path::new("/Applications/TabLibrary.app/Contents/MacOS/tablibrary");
        let plist = render_launchd_plist(binary, 8765, Path::new("/tmp/tablibrary.log"), None);

        assert!(
            plist.contains("<key>KeepAlive</key>\n  <dict>\n    <key>PathState</key>\n    <dict>")
        );
        assert!(plist.contains(
            "<key>/Applications/TabLibrary.app/Contents/MacOS/tablibrary</key>\n      <true/>"
        ));
    }

    #[test]
    fn launch_agent_escapes_binary_path_in_path_state_key() {
        let binary = Path::new("/Applications/Tab & Library/tablibrary");
        let plist = render_launchd_plist(binary, 8765, Path::new("/tmp/tablibrary.log"), None);

        assert!(plist.contains("<key>/Applications/Tab &amp; Library/tablibrary</key>"));
    }

    #[test]
    fn identifies_executables_inside_an_app_bundle() {
        assert!(executable_is_in_app_bundle(Path::new(
            "/Applications/TabLibrary.app/Contents/MacOS/tablibrary"
        )));
        assert!(!executable_is_in_app_bundle(Path::new(
            "/usr/local/bin/tablibrary"
        )));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn translocation_detection_requires_a_path_component() {
        assert!(is_translocated_app_path(Path::new(
            "/private/var/folders/AppTranslocation/UUID/d/TabLibrary.app"
        )));
        assert!(!is_translocated_app_path(Path::new(
            "/Users/AppTranslocation-backup/TabLibrary.app"
        )));
    }
}
