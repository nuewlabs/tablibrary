// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Where device-bound quick-unlock keys are kept.

use crate::model::LibraryError;
use std::collections::HashMap;
use std::sync::Mutex;
use zeroize::Zeroizing;

/// Where device-bound quick-unlock keys live between unlocks.
pub trait QuickUnlockKeyStore: Send + Sync {
    fn put(&self, vault_id: &str, key: &[u8; 32]) -> Result<(), LibraryError>;
    fn get(&self, vault_id: &str) -> Option<Zeroizing<[u8; 32]>>;
    fn delete(&self, vault_id: &str);
}

/// Stores quick-unlock keys in the OS keychain (macOS Keychain or Windows
/// Credential Manager).
#[derive(Debug, Default)]
pub struct KeychainQuickUnlockKeys;

impl QuickUnlockKeyStore for KeychainQuickUnlockKeys {
    fn put(&self, vault_id: &str, key: &[u8; 32]) -> Result<(), LibraryError> {
        crate::keychain::put_quick_unlock_key(vault_id, key)
    }

    fn get(&self, vault_id: &str) -> Option<Zeroizing<[u8; 32]>> {
        crate::keychain::get_quick_unlock_key(vault_id)
    }

    fn delete(&self, vault_id: &str) {
        crate::keychain::delete_quick_unlock_key(vault_id);
    }
}

/// Keeps quick-unlock keys in process memory only, for tests and hosts
/// without a keychain; keys are lost when the process exits.
#[derive(Default)]
pub struct MemoryQuickUnlockKeys {
    keys: Mutex<HashMap<String, Zeroizing<[u8; 32]>>>,
}

impl QuickUnlockKeyStore for MemoryQuickUnlockKeys {
    fn put(&self, vault_id: &str, key: &[u8; 32]) -> Result<(), LibraryError> {
        self.keys
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(vault_id.to_string(), Zeroizing::new(*key));
        Ok(())
    }

    fn get(&self, vault_id: &str) -> Option<Zeroizing<[u8; 32]>> {
        self.keys
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(vault_id)
            .cloned()
    }

    fn delete(&self, vault_id: &str) {
        self.keys
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(vault_id);
    }
}
