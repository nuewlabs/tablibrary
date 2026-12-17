// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Quick-unlock key storage in the macOS login Keychain or Windows Credential
//! Manager.
//!
//! The stored key only decrypts the quick-unlock envelope in the vault file;
//! callers read it after a successful Touch ID, Apple Watch, or Windows Hello
//! approval.

use crate::model::LibraryError;
use zeroize::Zeroizing;

#[cfg(target_os = "macos")]
mod imp {
    use super::{LibraryError, Zeroizing};
    use security_framework::passwords::{
        delete_generic_password, get_generic_password, set_generic_password,
    };

    const SERVICE: &str = "com.nuewlabs.tablibrary.vault-quick-unlock";
    const ERR_ITEM_NOT_FOUND: i32 = -25300;

    pub fn put(vault_id: &str, key: &[u8; 32]) -> Result<(), LibraryError> {
        set_generic_password(SERVICE, vault_id, key).map_err(|err| {
            LibraryError::Validation(format!(
                "Couldn't save the Touch ID unlock key in the Keychain ({}).",
                err.code()
            ))
        })
    }

    pub fn get(vault_id: &str) -> Option<Zeroizing<[u8; 32]>> {
        let bytes = Zeroizing::new(get_generic_password(SERVICE, vault_id).ok()?);
        let mut key = Zeroizing::new([0u8; 32]);
        if bytes.len() != key.len() {
            return None;
        }
        key.copy_from_slice(&bytes);
        Some(key)
    }

    pub fn delete(vault_id: &str) {
        if let Err(err) = delete_generic_password(SERVICE, vault_id)
            && err.code() != ERR_ITEM_NOT_FOUND
        {
            eprintln!("tablibrary: Keychain delete failed ({})", err.code());
        }
    }
}

/// Windows Credential Manager. Generic credentials are readable only by the
/// signed-in user and are protected with DPAPI at rest.
#[cfg(windows)]
mod imp {
    use super::{LibraryError, Zeroizing};
    use crate::win::wide;
    use std::ptr;
    use windows_sys::Win32::Foundation::ERROR_NOT_FOUND;
    use windows_sys::Win32::Security::Credentials::{
        CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC, CREDENTIALW, CredDeleteW, CredFree,
        CredReadW, CredWriteW,
    };

    const SERVICE: &str = "com.nuewlabs.tablibrary.vault-quick-unlock";

    fn target(vault_id: &str) -> Vec<u16> {
        wide(format!("{SERVICE}:{vault_id}"))
    }

    pub fn put(vault_id: &str, key: &[u8; 32]) -> Result<(), LibraryError> {
        let mut target = target(vault_id);
        let mut user = wide(vault_id);
        let mut blob = Zeroizing::new(*key);
        let cred = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: target.as_mut_ptr(),
            CredentialBlobSize: blob.len() as u32,
            CredentialBlob: blob.as_mut_ptr(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            UserName: user.as_mut_ptr(),
            ..Default::default()
        };
        // SAFETY: every pointer in `cred` refers to a live local buffer.
        if unsafe { CredWriteW(&cred, 0) } == 0 {
            let err = std::io::Error::last_os_error();
            return Err(LibraryError::Validation(format!(
                "Couldn't save the Windows Hello unlock key in Credential Manager ({err})."
            )));
        }
        Ok(())
    }

    pub fn get(vault_id: &str) -> Option<Zeroizing<[u8; 32]>> {
        let target = target(vault_id);
        let mut raw: *mut CREDENTIALW = ptr::null_mut();
        // SAFETY: on success CredReadW returns a buffer released with CredFree.
        if unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut raw) } == 0 {
            return None;
        }
        let mut key = Zeroizing::new([0u8; 32]);
        // SAFETY: `raw` is a valid credential until CredFree below.
        let ok = unsafe {
            let cred = &*raw;
            let ok =
                cred.CredentialBlobSize as usize == key.len() && !cred.CredentialBlob.is_null();
            if ok {
                ptr::copy_nonoverlapping(cred.CredentialBlob, key.as_mut_ptr(), key.len());
            }
            if !cred.CredentialBlob.is_null() {
                ptr::write_bytes(cred.CredentialBlob, 0, cred.CredentialBlobSize as usize);
            }
            CredFree(raw.cast());
            ok
        };
        ok.then_some(key)
    }

    pub fn delete(vault_id: &str) {
        let target = target(vault_id);
        // SAFETY: the target buffer is NUL-terminated UTF-16.
        if unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) } == 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() != Some(ERROR_NOT_FOUND as i32) {
                eprintln!("tablibrary: Credential Manager delete failed ({err})");
            }
        }
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod imp {
    use super::{LibraryError, Zeroizing};

    pub fn put(_vault_id: &str, _key: &[u8; 32]) -> Result<(), LibraryError> {
        Err(LibraryError::Validation(
            "Quick unlock is available only on macOS and Windows.".into(),
        ))
    }

    pub fn get(_vault_id: &str) -> Option<Zeroizing<[u8; 32]>> {
        None
    }

    pub fn delete(_vault_id: &str) {}
}

pub fn put_quick_unlock_key(vault_id: &str, key: &[u8; 32]) -> Result<(), LibraryError> {
    imp::put(vault_id, key)
}

pub fn get_quick_unlock_key(vault_id: &str) -> Option<Zeroizing<[u8; 32]>> {
    imp::get(vault_id)
}

pub fn delete_quick_unlock_key(vault_id: &str) {
    imp::delete(vault_id)
}
