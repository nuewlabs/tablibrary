// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Size-capped service log. The background server owns its log file, rotates
//! it to `server.log.1` … `server.log.N`, and points stdout and stderr at the
//! fresh file so the log never grows without bound.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;
pub const KEPT_LOG_FILES: usize = 3;
const CHECK_INTERVAL: Duration = Duration::from_secs(60);

/// `server.log` → `server.log.<index>`.
pub fn rotated_path(path: &Path, index: usize) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".{index}"));
    PathBuf::from(name)
}

/// Shifts `log` to `log.1`, `log.1` to `log.2`, and so on once `log` reaches
/// `max_bytes`, dropping the oldest file. Returns whether it rotated.
pub fn rotate_if_needed(path: &Path, max_bytes: u64, keep: usize) -> io::Result<bool> {
    match fs::metadata(path) {
        Ok(meta) if meta.len() >= max_bytes => {}
        Ok(_) => return Ok(false),
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(err),
    }
    if keep == 0 {
        fs::remove_file(path)?;
        return Ok(true);
    }
    match fs::remove_file(rotated_path(path, keep)) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(err),
    }
    for index in (1..keep).rev() {
        let from = rotated_path(path, index);
        if from.exists() {
            fs::rename(&from, rotated_path(path, index + 1))?;
        }
    }
    fs::rename(path, rotated_path(path, 1))?;
    Ok(true)
}

/// The last `max_lines` lines across the current log and its newest rotated
/// file, oldest first.
pub fn tail_lines(path: &Path, max_lines: usize) -> io::Result<Vec<String>> {
    let mut lines = Vec::new();
    for file in [rotated_path(path, 1), path.to_path_buf()] {
        match fs::read(&file) {
            Ok(bytes) => lines.extend(String::from_utf8_lossy(&bytes).lines().map(String::from)),
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
    }
    let start = lines.len().saturating_sub(max_lines);
    Ok(lines.split_off(start))
}

fn open_log(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

#[cfg(unix)]
type Redirected = ();
#[cfg(windows)]
type Redirected = usize;

#[cfg(unix)]
fn redirect_std_streams(file: File) -> io::Result<Redirected> {
    use std::os::fd::AsRawFd;
    let _ = io::stdout().flush();
    for target in [libc::STDOUT_FILENO, libc::STDERR_FILENO] {
        // SAFETY: dup2 atomically repoints the standard descriptor at the
        // open log; the previous file closes once nothing refers to it.
        if unsafe { libc::dup2(file.as_raw_fd(), target) } < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

#[cfg(windows)]
fn redirect_std_streams(file: File) -> io::Result<Redirected> {
    use std::os::windows::io::IntoRawHandle;
    use windows_sys::Win32::System::Console::{STD_ERROR_HANDLE, STD_OUTPUT_HANDLE, SetStdHandle};
    let _ = io::stdout().flush();
    let handle = file.into_raw_handle();
    // SAFETY: std looks the standard handles up on every write, so later
    // writes go to the new file. The caller owns `handle` from here on.
    unsafe {
        if SetStdHandle(STD_OUTPUT_HANDLE, handle) == 0
            || SetStdHandle(STD_ERROR_HANDLE, handle) == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(handle as usize)
}

/// Sends this process's output to `path` (rotating it first if it is full),
/// detaches from the console on Windows, and keeps rotating while the
/// process runs.
pub fn start_background_log(path: &Path) -> io::Result<()> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)?;
    }
    rotate_if_needed(path, MAX_LOG_BYTES, KEPT_LOG_FILES)?;
    let file = open_log(path)?;
    #[cfg(windows)]
    // SAFETY: detaching from the console has no memory-safety preconditions.
    unsafe {
        windows_sys::Win32::System::Console::FreeConsole();
    }
    #[cfg(windows)]
    let current = redirect_std_streams(file)?;
    #[cfg(unix)]
    redirect_std_streams(file)?;
    let path = path.to_path_buf();
    std::thread::Builder::new()
        .name("log-rotation".into())
        .spawn(move || {
            #[cfg(windows)]
            watch(path, current);
            #[cfg(unix)]
            watch(path);
        })?;
    Ok(())
}

#[cfg(windows)]
fn watch(path: PathBuf, initial: Redirected) {
    let (mut current, mut retired): (usize, Option<usize>) = (initial, None);
    watch_loop(path, |next| {
        if let Some(handle) = retired.take() {
            // SAFETY: the handle came from `redirect_std_streams` and is no
            // longer a standard handle.
            unsafe { windows_sys::Win32::Foundation::CloseHandle(handle as _) };
        }
        if let Some(next) = next {
            retired = Some(std::mem::replace(&mut current, next));
        }
    });
}

#[cfg(unix)]
fn watch(path: PathBuf) {
    watch_loop(path, |_| {});
}

/// Rotates the log every interval. `after` runs each tick with the newly
/// redirected stream, if any. Windows closes the previous handle one
/// interval later because another thread may have fetched it just before
/// the switch.
fn watch_loop(path: PathBuf, mut after: impl FnMut(Option<Redirected>)) {
    loop {
        std::thread::sleep(CHECK_INTERVAL);
        let next = match rotate_if_needed(&path, MAX_LOG_BYTES, KEPT_LOG_FILES) {
            Ok(true) => match open_log(&path).and_then(redirect_std_streams) {
                Ok(next) => Some(next),
                Err(err) => {
                    eprintln!("tablibrary: could not reopen the log after rotation: {err}");
                    None
                }
            },
            Ok(false) => None,
            Err(err) => {
                eprintln!("tablibrary: log rotation failed: {err}");
                None
            }
        };
        after(next);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn rotation_shifts_files_drops_the_oldest_and_works_while_open() {
        let dir = TempDir::new().unwrap();
        let log = dir.path().join("server.log");
        fs::write(&log, "small").unwrap();
        assert!(!rotate_if_needed(&log, 10, 2).unwrap());

        // The service keeps its log open while it rotates.
        let mut writer = open_log(&log).unwrap();
        writer.write_all(b" and now full").unwrap();
        assert!(rotate_if_needed(&log, 10, 2).unwrap());
        assert!(!log.exists());
        fs::write(&log, "second generation").unwrap();
        assert!(rotate_if_needed(&log, 10, 2).unwrap());
        fs::write(&log, "third generation").unwrap();
        assert!(rotate_if_needed(&log, 10, 2).unwrap());
        drop(writer);

        assert_eq!(
            fs::read_to_string(rotated_path(&log, 1)).unwrap(),
            "third generation"
        );
        assert_eq!(
            fs::read_to_string(rotated_path(&log, 2)).unwrap(),
            "second generation"
        );
        assert!(!rotated_path(&log, 3).exists());
        assert!(!rotate_if_needed(&dir.path().join("missing.log"), 10, 2).unwrap());
    }

    #[test]
    fn tail_spans_the_newest_rotated_file() {
        let dir = TempDir::new().unwrap();
        let log = dir.path().join("server.log");
        fs::write(rotated_path(&log, 1), "a\nb\nc\n").unwrap();
        fs::write(&log, "d\ne\n").unwrap();
        assert_eq!(tail_lines(&log, 3).unwrap(), ["c", "d", "e"]);
        assert!(
            tail_lines(&dir.path().join("none.log"), 3)
                .unwrap()
                .is_empty()
        );
    }
}
