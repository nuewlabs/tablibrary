// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! OS user-presence approval (macOS Touch ID or Apple Watch, Windows Hello).
//!
//! Approval is an authorization check only; it never releases or derives key
//! material.

use crate::model::LibraryError;
use std::sync::Mutex;

/// User-facing name of the platform approval method.
pub const PRESENCE_NAME: &str = if cfg!(windows) {
    "Windows Hello"
} else {
    "Touch ID"
};

/// The OS session state an unlocked vault depends on: a lock, user switch,
/// or sleep since unlocking means the key must be discarded.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SessionEnvironment {
    sleep: Option<(i64, i32)>,
    inactive: bool,
}

impl SessionEnvironment {
    /// `sleep` identifies the most recent sleep; `inactive` is true while the
    /// screen is locked or another user's session is active.
    pub fn new(sleep: Option<(i64, i32)>, inactive: bool) -> Self {
        Self { sleep, inactive }
    }

    fn capture() -> Self {
        #[cfg(any(target_os = "macos", windows))]
        {
            Self {
                sleep: imp::last_sleep(),
                inactive: imp::screen_inactive(),
            }
        }
        #[cfg(not(any(target_os = "macos", windows)))]
        {
            Self::default()
        }
    }

    pub(crate) fn invalidated_by(self, current: Self) -> bool {
        self.inactive || current.inactive || self.sleep != current.sleep
    }
}

/// Reports the current session environment to vault sessions.
pub trait SessionMonitor: Send + Sync + std::fmt::Debug {
    fn current(&self) -> SessionEnvironment;
}

/// Reads the session environment from the operating system.
#[derive(Clone, Copy, Debug, Default)]
pub struct OsSessionMonitor;

impl SessionMonitor for OsSessionMonitor {
    fn current(&self) -> SessionEnvironment {
        SessionEnvironment::capture()
    }
}

/// A session environment set by its owner, for tests and hosts without OS
/// session signals. Starts active and awake.
#[derive(Debug, Default)]
pub struct ControlledSessionMonitor {
    state: Mutex<SessionEnvironment>,
}

impl ControlledSessionMonitor {
    pub fn set_inactive(&self, inactive: bool) {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .inactive = inactive;
    }

    /// Records a sleep and wake, as if the machine was suspended.
    pub fn sleep_and_wake(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let (count, _) = state.sleep.unwrap_or_default();
        state.sleep = Some((count + 1, 0));
    }
}

impl SessionMonitor for ControlledSessionMonitor {
    fn current(&self) -> SessionEnvironment {
        *self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::LibraryError;
    use block2::RcBlock;
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::string::CFString;
    use objc2::runtime::Bool;
    use objc2_foundation::{NSError, NSString};
    use objc2_local_authentication::{LAContext, LAPolicy};
    use std::sync::mpsc;
    use std::time::Duration;

    // LAPolicyDeviceOwnerAuthenticationWithBiometricsOrCompanion (formerly ...OrWatch).
    const POLICY: LAPolicy = LAPolicy(4);
    const APPROVAL_TIMEOUT: Duration = Duration::from_secs(120);

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
    }

    pub fn last_sleep() -> Option<(i64, i32)> {
        let mut time = libc::timeval {
            tv_sec: 0,
            tv_usec: 0,
        };
        let mut size = std::mem::size_of_val(&time);
        // SAFETY: sysctl writes at most `size` bytes into the live timeval.
        let result = unsafe {
            libc::sysctlbyname(
                c"kern.sleeptime".as_ptr(),
                (&mut time as *mut libc::timeval).cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        (result == 0 && size == std::mem::size_of_val(&time)).then_some((time.tv_sec, time.tv_usec))
    }

    pub fn screen_inactive() -> bool {
        // SAFETY: a non-null Copy result transfers one Core Foundation retain.
        let raw = unsafe { CGSessionCopyCurrentDictionary() };
        if raw.is_null() {
            return false;
        }
        let session = unsafe { CFDictionary::<CFString, CFType>::wrap_under_create_rule(raw) };
        let flag = |name| {
            session
                .find(CFString::new(name))
                .and_then(|value| value.downcast::<CFBoolean>())
                .map(bool::from)
        };
        flag("CGSSessionScreenIsLocked") == Some(true)
            || flag("kCGSSessionOnConsoleKey") == Some(false)
    }

    pub fn available() -> bool {
        let ctx = unsafe { LAContext::new() };
        unsafe { ctx.canEvaluatePolicy_error(POLICY) }.is_ok()
    }

    pub fn approve(reason: &str) -> Result<(), LibraryError> {
        let ctx = unsafe { LAContext::new() };
        if let Err(err) = unsafe { ctx.canEvaluatePolicy_error(POLICY) } {
            return Err(map_availability_error(err.code()));
        }
        let (tx, rx) = mpsc::channel::<Result<(), isize>>();
        let reply = RcBlock::new(move |ok: Bool, err: *mut NSError| {
            let outcome = if ok.as_bool() {
                Ok(())
            } else {
                // SAFETY: LocalAuthentication passes either null or a valid NSError.
                Err(unsafe { err.as_ref() }.map_or(-1, |e| e.code()))
            };
            let _ = tx.send(outcome);
        });
        let reason = NSString::from_str(reason);
        unsafe { ctx.evaluatePolicy_localizedReason_reply(POLICY, &reason, &reply) };
        match rx.recv_timeout(APPROVAL_TIMEOUT) {
            Ok(Ok(())) => Ok(()),
            Ok(Err(code)) => Err(map_error(code)),
            Err(_) => {
                unsafe { ctx.invalidate() };
                Err(LibraryError::Validation(
                    "Touch ID approval timed out.".into(),
                ))
            }
        }
    }

    /// Errors from the pre-check, before any prompt is shown. macOS reports a
    /// closed lid (clamshell mode) as a system cancel here.
    fn map_availability_error(code: isize) -> LibraryError {
        if code == -4 {
            return LibraryError::Validation(
                "Touch ID isn't available right now, for example while the Mac lid is closed. \
                 Open the lid or use your master passphrase."
                    .into(),
            );
        }
        map_error(code)
    }

    fn map_error(code: isize) -> LibraryError {
        let msg = match code {
            -2 => "Touch ID approval was cancelled. Try again or use your master passphrase.",
            -4 | -9 => {
                "macOS dismissed the Touch ID prompt. Try again or use your master passphrase."
            }
            -3 => "Touch ID approval was skipped.",
            -6 | -7 | -11 => "Touch ID or Apple Watch is not set up on this Mac.",
            -8 => "Touch ID is locked. Unlock your Mac with its password first.",
            -1004 => "Touch ID can't show a prompt right now.",
            _ => "Touch ID approval failed.",
        };
        LibraryError::Validation(msg.into())
    }
}

#[cfg(windows)]
mod imp {
    use super::LibraryError;
    use std::sync::mpsc;
    use std::time::Duration;
    use windows::Security::Credentials::UI::{
        UserConsentVerificationResult, UserConsentVerifier, UserConsentVerifierAvailability,
    };
    use windows::Win32::System::WinRT::IUserConsentVerifierInterop;
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    use windows::core::HSTRING;
    use windows_future::IAsyncOperation;
    use windows_sys::Win32::System::RemoteDesktop::{
        WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK, WTSActive,
        WTSFreeMemory, WTSINFOEXW, WTSQuerySessionInformationW, WTSSessionInfoEx,
    };
    use windows_sys::Win32::System::WindowsProgramming::{
        QueryInterruptTime, QueryUnbiasedInterruptTime,
    };

    const APPROVAL_TIMEOUT: Duration = Duration::from_secs(120);
    const TICKS_PER_SECOND: u64 = 10_000_000;

    /// Total time spent asleep or hibernated since boot, in whole seconds.
    /// Interrupt time includes sleep; unbiased interrupt time excludes it.
    pub fn last_sleep() -> Option<(i64, i32)> {
        let mut unbiased = 0u64;
        let mut biased = 0u64;
        // SAFETY: both calls write one u64 into live locals.
        unsafe {
            if QueryUnbiasedInterruptTime(&mut unbiased) == 0 {
                return None;
            }
            QueryInterruptTime(&mut biased);
        }
        let asleep = biased.saturating_sub(unbiased) / TICKS_PER_SECOND;
        Some((asleep as i64, 0))
    }

    /// True while the workstation is locked or the session is not the active
    /// one, for example after switching users.
    pub fn screen_inactive() -> bool {
        let mut buffer = std::ptr::null_mut();
        let mut bytes = 0u32;
        // SAFETY: on success the API allocates a WTSINFOEXW released with
        // WTSFreeMemory.
        let ok = unsafe {
            WTSQuerySessionInformationW(
                WTS_CURRENT_SERVER_HANDLE,
                WTS_CURRENT_SESSION,
                WTSSessionInfoEx,
                &mut buffer,
                &mut bytes,
            )
        };
        if ok == 0 || buffer.is_null() {
            return false;
        }
        let inactive = unsafe {
            let info = &*(buffer as *const WTSINFOEXW);
            let level1 = info.Data.WTSInfoExLevel1;
            info.Level == 1
                && (level1.SessionFlags == WTS_SESSIONSTATE_LOCK as i32
                    || level1.SessionState != WTSActive)
        };
        unsafe { WTSFreeMemory(buffer.cast()) };
        inactive
    }

    pub fn available() -> bool {
        UserConsentVerifier::CheckAvailabilityAsync()
            .and_then(|op| op.join())
            .is_ok_and(|a| a == UserConsentVerifierAvailability::Available)
    }

    fn request(
        reason: &HSTRING,
    ) -> windows::core::Result<IAsyncOperation<UserConsentVerificationResult>> {
        // Parent the prompt to the window the user just clicked in (the
        // dashboard or extension popup) so it opens in front of it.
        let hwnd = unsafe { GetForegroundWindow() };
        if !hwnd.is_invalid()
            && let Ok(interop) =
                windows::core::factory::<UserConsentVerifier, IUserConsentVerifierInterop>()
            && let Ok(op) = unsafe { interop.RequestVerificationForWindowAsync(hwnd, reason) }
        {
            return Ok(op);
        }
        UserConsentVerifier::RequestVerificationAsync(reason)
    }

    pub fn approve(reason: &str) -> Result<(), LibraryError> {
        let availability = UserConsentVerifier::CheckAvailabilityAsync()
            .and_then(|op| op.join())
            .map_err(|_| unavailable())?;
        if availability != UserConsentVerifierAvailability::Available {
            return Err(map_availability(availability));
        }
        let reason = HSTRING::from(format!("TabLibrary is trying to {reason}."));
        let op = request(&reason).map_err(|_| unavailable())?;
        let (tx, rx) = mpsc::channel();
        let waiter = op.clone();
        std::thread::spawn(move || {
            let _ = tx.send(waiter.join());
        });
        match rx.recv_timeout(APPROVAL_TIMEOUT) {
            Ok(Ok(result)) => map_result(result),
            Ok(Err(_)) => Err(LibraryError::Validation(
                "Windows Hello approval failed.".into(),
            )),
            Err(_) => {
                let _ = op.Cancel();
                Err(LibraryError::Validation(
                    "Windows Hello approval timed out.".into(),
                ))
            }
        }
    }

    fn unavailable() -> LibraryError {
        LibraryError::Validation(
            "Windows Hello isn't available right now. Use your master passphrase.".into(),
        )
    }

    fn map_availability(value: UserConsentVerifierAvailability) -> LibraryError {
        let msg = match value {
            UserConsentVerifierAvailability::DeviceNotPresent
            | UserConsentVerifierAvailability::NotConfiguredForUser => {
                "Windows Hello is not set up on this PC."
            }
            UserConsentVerifierAvailability::DisabledByPolicy => {
                "Windows Hello is turned off by your organization's policy."
            }
            UserConsentVerifierAvailability::DeviceBusy => {
                "Windows Hello is busy. Try again or use your master passphrase."
            }
            _ => "Windows Hello isn't available right now. Use your master passphrase.",
        };
        LibraryError::Validation(msg.into())
    }

    fn map_result(value: UserConsentVerificationResult) -> Result<(), LibraryError> {
        let msg = match value {
            UserConsentVerificationResult::Verified => return Ok(()),
            UserConsentVerificationResult::Canceled => {
                "Windows Hello approval was cancelled. Try again or use your master passphrase."
            }
            UserConsentVerificationResult::DeviceNotPresent
            | UserConsentVerificationResult::NotConfiguredForUser => {
                "Windows Hello is not set up on this PC."
            }
            UserConsentVerificationResult::DisabledByPolicy => {
                "Windows Hello is turned off by your organization's policy."
            }
            UserConsentVerificationResult::DeviceBusy => {
                "Windows Hello is busy. Try again or use your master passphrase."
            }
            UserConsentVerificationResult::RetriesExhausted => {
                "Too many Windows Hello attempts. Use your master passphrase."
            }
            _ => "Windows Hello approval failed.",
        };
        Err(LibraryError::Validation(msg.into()))
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod imp {
    use super::LibraryError;

    pub fn available() -> bool {
        false
    }

    pub fn approve(_reason: &str) -> Result<(), LibraryError> {
        Err(LibraryError::Validation(
            "Quick approval is available on macOS and Windows only.".into(),
        ))
    }
}

/// Whether this device can show a Touch ID, Apple Watch, or Windows Hello
/// approval prompt.
pub fn user_presence_available() -> bool {
    imp::available()
}

/// Blocks until the user approves or declines the OS prompt.
pub fn request_user_presence(reason: &str) -> Result<(), LibraryError> {
    imp::approve(reason)
}
