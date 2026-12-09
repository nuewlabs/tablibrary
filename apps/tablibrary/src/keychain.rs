// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Quick-unlock key storage in the macOS login Keychain.
//!
//! The stored key only decrypts the quick-unlock envelope in the vault file;
//! callers read it after a successful Touch ID or Apple Watch approval.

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

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::{LibraryError, Zeroizing};

    pub fn put(_vault_id: &str, _key: &[u8; 32]) -> Result<(), LibraryError> {
        Err(LibraryError::Validation(
            "Touch ID unlock is available only on macOS.".into(),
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
