// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Small safe wrappers over the Win32 APIs TabLibrary needs on Windows.

use std::ffi::OsStr;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::path::PathBuf;
use std::ptr;
use windows_sys::Win32::Foundation::{CloseHandle, ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, HANDLE};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};
use windows_sys::Win32::System::Ole::CF_UNICODETEXT;
use windows_sys::Win32::System::Registry::{
    HKEY, HKEY_CLASSES_ROOT, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, REG_SZ, RRF_RT_REG_SZ,
    RegDeleteTreeW, RegGetValueW, RegSetKeyValueW,
};
use windows_sys::Win32::System::Threading::{
    CreateEventW, EVENT_MODIFY_STATE, INFINITE, OpenEventW, SetEvent, WaitForSingleObject,
};
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

#[derive(Clone, Copy, Debug)]
pub enum RegRoot {
    CurrentUser,
    LocalMachine,
    ClassesRoot,
}

impl RegRoot {
    fn hkey(self) -> HKEY {
        match self {
            RegRoot::CurrentUser => HKEY_CURRENT_USER,
            RegRoot::LocalMachine => HKEY_LOCAL_MACHINE,
            RegRoot::ClassesRoot => HKEY_CLASSES_ROOT,
        }
    }
}

pub fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
    value.as_ref().encode_wide().chain(Some(0)).collect()
}

fn os_error(code: u32) -> io::Error {
    io::Error::from_raw_os_error(code as i32)
}

/// Reads a `REG_SZ` value; `None` for the key's default value.
pub fn reg_get_string(root: RegRoot, subkey: &str, value: Option<&str>) -> Option<String> {
    let subkey_w = wide(subkey);
    let value_w = value.map(wide);
    let value_ptr = value_w.as_ref().map_or(ptr::null(), |v| v.as_ptr());
    let mut size: u32 = 0;
    // SAFETY: a null data pointer asks only for the required byte count.
    let status = unsafe {
        RegGetValueW(
            root.hkey(),
            subkey_w.as_ptr(),
            value_ptr,
            RRF_RT_REG_SZ,
            ptr::null_mut(),
            ptr::null_mut(),
            &mut size,
        )
    };
    if status != ERROR_SUCCESS || size == 0 {
        return None;
    }
    let mut buf = vec![0u16; (size as usize).div_ceil(2)];
    // SAFETY: `buf` holds at least `size` bytes.
    let status = unsafe {
        RegGetValueW(
            root.hkey(),
            subkey_w.as_ptr(),
            value_ptr,
            RRF_RT_REG_SZ,
            ptr::null_mut(),
            buf.as_mut_ptr().cast(),
            &mut size,
        )
    };
    if status != ERROR_SUCCESS {
        return None;
    }
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Some(String::from_utf16_lossy(&buf[..len]))
}

/// Writes the default `REG_SZ` value of `HKCU\<subkey>`, creating the key.
pub fn reg_set_default_string(subkey: &str, data: &str) -> io::Result<()> {
    let subkey_w = wide(subkey);
    let data_w = wide(data);
    // SAFETY: both buffers are NUL-terminated UTF-16 and outlive the call.
    let status = unsafe {
        RegSetKeyValueW(
            HKEY_CURRENT_USER,
            subkey_w.as_ptr(),
            ptr::null(),
            REG_SZ,
            data_w.as_ptr().cast(),
            (data_w.len() * 2) as u32,
        )
    };
    if status == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(os_error(status))
    }
}

/// Deletes `HKCU\<subkey>` and everything below it. Missing keys are fine.
pub fn reg_delete_tree(subkey: &str) -> io::Result<()> {
    let subkey_w = wide(subkey);
    // SAFETY: the subkey buffer is NUL-terminated UTF-16.
    let status = unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, subkey_w.as_ptr()) };
    if status == ERROR_SUCCESS || status == ERROR_FILE_NOT_FOUND {
        Ok(())
    } else {
        Err(os_error(status))
    }
}

/// Opens a URL or file with its registered handler, like double-clicking it.
pub fn shell_open(target: &str) -> io::Result<()> {
    let verb = wide("open");
    let target_w = wide(target);
    // SAFETY: all string arguments are NUL-terminated UTF-16 or null.
    let result = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            verb.as_ptr(),
            target_w.as_ptr(),
            ptr::null(),
            ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    // ShellExecuteW reports success with a value greater than 32.
    if result as isize > 32 {
        Ok(())
    } else {
        Err(io::Error::other(format!(
            "ShellExecute failed with code {}",
            result as isize
        )))
    }
}

pub fn set_clipboard_text(text: &str) -> bool {
    let data = wide(text);
    let bytes = data.len() * 2;
    // SAFETY: standard clipboard sequence; ownership of the global memory
    // moves to the system once SetClipboardData succeeds.
    unsafe {
        if OpenClipboard(ptr::null_mut()) == 0 {
            return false;
        }
        let mut ok = false;
        if EmptyClipboard() != 0 {
            let handle = GlobalAlloc(GMEM_MOVEABLE, bytes);
            if !handle.is_null() {
                let dest = GlobalLock(handle);
                if !dest.is_null() {
                    ptr::copy_nonoverlapping(data.as_ptr().cast::<u8>(), dest.cast::<u8>(), bytes);
                    GlobalUnlock(handle);
                    ok = !SetClipboardData(CF_UNICODETEXT as u32, handle).is_null();
                }
            }
        }
        CloseClipboard();
        ok
    }
}

/// Named event a running server waits on; `service stop` sets it to request
/// a clean shutdown. `Local\` keeps it inside the user's sign-in session.
fn shutdown_event_name(pid: u32) -> Vec<u16> {
    wide(format!(r"Local\com.nuewlabs.tablibrary.shutdown.{pid}"))
}

pub struct ShutdownEvent(HANDLE);

// SAFETY: event handles may be used from any thread.
unsafe impl Send for ShutdownEvent {}

impl ShutdownEvent {
    /// Creates this process's shutdown event.
    pub fn create() -> io::Result<Self> {
        let name = shutdown_event_name(std::process::id());
        // SAFETY: a manual-reset, initially unset event with default security.
        let handle = unsafe { CreateEventW(ptr::null(), 1, 0, name.as_ptr()) };
        if handle.is_null() {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(handle))
        }
    }

    /// Blocks until a stop request sets the event.
    pub fn wait(&self) {
        // SAFETY: the handle stays open for the lifetime of `self`.
        unsafe { WaitForSingleObject(self.0, INFINITE) };
    }
}

impl Drop for ShutdownEvent {
    fn drop(&mut self) {
        // SAFETY: `self.0` is an open handle owned by this value.
        unsafe { CloseHandle(self.0) };
    }
}

/// Asks the server process `pid` to shut down. Returns false when it has no
/// shutdown event, for example a build that predates clean stops.
pub fn request_shutdown(pid: u32) -> bool {
    let name = shutdown_event_name(pid);
    // SAFETY: opens an existing named event with only the right to set it.
    let handle = unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr()) };
    if handle.is_null() {
        return false;
    }
    // SAFETY: `handle` is open until CloseHandle below.
    unsafe {
        let ok = SetEvent(handle) != 0;
        CloseHandle(handle);
        ok
    }
}

/// `%LOCALAPPDATA%`, `%ProgramFiles%`, and `%ProgramFiles(x86)%` roots that
/// per-user and machine-wide browser installs use.
pub fn program_roots() -> Vec<PathBuf> {
    [
        "LOCALAPPDATA",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramW6432",
    ]
    .iter()
    .filter_map(std::env::var_os)
    .filter(|v| !v.is_empty())
    .map(PathBuf::from)
    .fold(Vec::new(), |mut acc, dir| {
        if !acc.contains(&dir) {
            acc.push(dir);
        }
        acc
    })
}

/// Extracts the executable from a shell `open\command` string such as
/// `"C:\Program Files\App\app.exe" --single-argument %1`.
pub fn command_executable(command: &str) -> Option<PathBuf> {
    let trimmed = command.trim();
    let exe = if let Some(rest) = trimmed.strip_prefix('"') {
        rest.split('"').next()?
    } else {
        let lower = trimmed.to_ascii_lowercase();
        let end = lower.find(".exe").map(|i| i + 4).unwrap_or(trimmed.len());
        &trimmed[..end]
    };
    let exe = exe.trim();
    (!exe.is_empty()).then(|| PathBuf::from(exe))
}

/// The executable registered for `https` links, if the user chose one.
pub fn default_https_browser_exe() -> Option<PathBuf> {
    let prog_id = reg_get_string(
        RegRoot::CurrentUser,
        r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice",
        Some("ProgId"),
    )?;
    let command = reg_get_string(
        RegRoot::ClassesRoot,
        &format!(r"{prog_id}\shell\open\command"),
        None,
    )?;
    command_executable(&command)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shutdown_event_is_set_by_pid() {
        assert!(!request_shutdown(std::process::id()));
        let event = ShutdownEvent::create().unwrap();
        assert!(request_shutdown(std::process::id()));
        event.wait();
    }

    #[test]
    fn command_executable_handles_quoted_and_bare_paths() {
        assert_eq!(
            command_executable(
                r#""C:\Program Files\Google\Chrome\Application\chrome.exe" --single-argument %1"#
            ),
            Some(PathBuf::from(
                r"C:\Program Files\Google\Chrome\Application\chrome.exe"
            ))
        );
        assert_eq!(
            command_executable(r"C:\Apps\Browser\browser.exe -osint -url %1"),
            Some(PathBuf::from(r"C:\Apps\Browser\browser.exe"))
        );
        assert_eq!(command_executable("  "), None);
    }
}
