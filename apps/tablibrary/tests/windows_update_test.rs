// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only
#![cfg(windows)]

use serde_json::{Value, json};
use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tablibrary::service::close_vault_hosts;
use tempfile::TempDir;

/// Ends the process if an assertion fails first, so the folder can be removed.
struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start(exe: &Path, command: &str, data: &Path) -> Running {
    Running(
        Command::new(exe)
            .arg(command)
            .arg("--data-dir")
            .arg(data)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    )
}

/// Sends one native-messaging request, as a browser does.
fn ask(host: &mut Running, request: &Value) -> Value {
    let body = serde_json::to_vec(request).unwrap();
    let stdin = host.0.stdin.as_mut().unwrap();
    stdin.write_all(&(body.len() as u32).to_ne_bytes()).unwrap();
    stdin.write_all(&body).unwrap();
    stdin.flush().unwrap();
    let stdout = host.0.stdout.as_mut().unwrap();
    let mut length = [0; 4];
    stdout.read_exact(&mut length).unwrap();
    let mut reply = vec![0; u32::from_ne_bytes(length) as usize];
    stdout.read_exact(&mut reply).unwrap();
    serde_json::from_slice(&reply).unwrap()
}

#[test]
fn stopping_closes_browser_helpers_so_the_program_can_be_replaced() {
    let dir = TempDir::new().unwrap();
    // A folder and a copy of its own, so no other TabLibrary is involved.
    let exe = dir.path().join("Program Files é").join("tablibrary.exe");
    fs::create_dir_all(exe.parent().unwrap()).unwrap();
    fs::copy(env!("CARGO_BIN_EXE_tablibrary"), &exe).unwrap();
    let data = dir.path().join("data");

    let mut edge = start(&exe, "vault-host", &data);
    let mut chrome = start(&exe, "vault-host", &data);
    let mcp = start(&exe, "mcp", &data);
    for host in [&mut edge, &mut chrome] {
        assert_eq!(ask(host, &json!({"op": "ping"}))["ok"], true);
    }
    assert!(fs::write(&exe, "new version").is_err());

    // An AI app's connection is not ours to close, so it is reported.
    assert_eq!(close_vault_hosts(&exe).unwrap(), [mcp.0.id()]);
    for host in [&mut edge, &mut chrome] {
        assert_eq!(host.0.wait().unwrap().code(), Some(0));
    }
    drop(mcp);

    assert_eq!(close_vault_hosts(&exe).unwrap(), [] as [u32; 0]);
    let deadline = Instant::now() + Duration::from_secs(5);
    while let Err(err) = fs::write(&exe, "new version") {
        assert!(Instant::now() < deadline, "{err}");
        std::thread::sleep(Duration::from_millis(50));
    }
}
