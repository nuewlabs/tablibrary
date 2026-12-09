// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! OS user-presence approval (macOS Touch ID or Apple Watch).
//!
//! Approval is an authorization check only; it never releases or derives key
//! material.

use crate::model::LibraryError;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SessionEnvironment {
    sleep: Option<(i64, i32)>,
    inactive: bool,
}

impl SessionEnvironment {
    pub(crate) fn capture() -> Self {
        #[cfg(target_os = "macos")]
        {
            Self {
                sleep: imp::last_sleep(),
                inactive: imp::screen_inactive(),
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            Self {
                sleep: None,
                inactive: false,
            }
        }
    }

    pub(crate) fn invalidated_by(self, current: Self) -> bool {
        self.inactive || current.inactive || self.sleep != current.sleep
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

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::LibraryError;

    pub fn available() -> bool {
        false
    }

    pub fn approve(_reason: &str) -> Result<(), LibraryError> {
        Err(LibraryError::Validation(
            "Touch ID approval is available on macOS only.".into(),
        ))
    }
}

/// Whether this device can show a Touch ID or Apple Watch approval prompt.
pub fn user_presence_available() -> bool {
    imp::available()
}

/// Blocks until the user approves or declines the OS prompt.
pub fn request_user_presence(reason: &str) -> Result<(), LibraryError> {
    imp::approve(reason)
}
