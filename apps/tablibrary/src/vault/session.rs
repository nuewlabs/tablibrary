// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Unlocked vault sessions that discard the key on idle, screen lock, or sleep.

use crate::model::LibraryError;
use crate::presence::{SessionEnvironment, SessionMonitor};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use zeroize::{Zeroize, Zeroizing};

use super::{VaultFile, decode_salt};

/// In-memory unlocked vault session. Zeroizes the root key immediately on lock or Drop.
pub struct VaultSession {
    vault_id: String,
    salt: [u8; 16],
    epoch: Option<String>,
    pub(super) secrets: Arc<Mutex<SessionSecrets>>,
}

pub(super) struct SessionSecrets {
    pub(super) root_key: Option<Zeroizing<[u8; 32]>>,
    pub(super) idle_timeout: Duration,
    last_activity: Instant,
    environment: SessionEnvironment,
    monitor: Arc<dyn SessionMonitor>,
}

impl SessionSecrets {
    fn expire(&mut self) {
        if self.root_key.is_some()
            && (self.last_activity.elapsed() >= self.idle_timeout
                || self.environment.invalidated_by(self.monitor.current()))
        {
            self.discard_key();
        }
    }

    /// Drops the root key and any secret this process left on the clipboard.
    fn discard_key(&mut self) {
        if self.root_key.take().is_some() {
            crate::clipboard::clear_now();
        }
    }
}

/// How often an unlocked session checks for idle timeout, screen lock, or
/// sleep without waiting for the next request. The OS offers no lock or
/// sleep notification without a window message loop, so this is a poll.
const SESSION_WATCH_INTERVAL: Duration = Duration::from_millis(500);

impl VaultSession {
    pub(super) fn open(
        monitor: Arc<dyn SessionMonitor>,
        vf: &VaultFile,
        salt: [u8; 16],
        root_key: Zeroizing<[u8; 32]>,
        idle_timeout: Duration,
    ) -> Self {
        let secrets = Arc::new(Mutex::new(SessionSecrets {
            root_key: Some(root_key),
            idle_timeout,
            last_activity: Instant::now(),
            environment: monitor.current(),
            monitor,
        }));
        let weak = Arc::downgrade(&secrets);
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(SESSION_WATCH_INTERVAL);
                let Some(secrets) = weak.upgrade() else { break };
                let Ok(mut secrets) = secrets.lock() else {
                    break;
                };
                secrets.expire();
                if secrets.root_key.is_none() {
                    break;
                }
            }
        });
        Self {
            vault_id: vf.vault_id.clone(),
            salt,
            epoch: vf.session_epoch.clone(),
            secrets,
        }
    }

    pub fn vault_id(&self) -> &str {
        &self.vault_id
    }

    pub(super) fn matches(&self, vf: &VaultFile) -> Result<bool, LibraryError> {
        Ok(self.vault_id == vf.vault_id
            && self.epoch == vf.session_epoch
            && self.salt == decode_salt(&vf.salt)?)
    }

    pub fn is_locked(&mut self) -> bool {
        self.secrets.lock().map_or(true, |mut secrets| {
            secrets.expire();
            secrets.root_key.is_none()
        })
    }

    pub fn lock(&mut self) {
        self.secrets
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .discard_key();
        self.salt.zeroize();
    }

    pub(super) fn update_salt(&mut self, next: [u8; 16]) {
        self.salt = next;
    }

    pub(super) fn ensure_active(&mut self) -> Result<(), LibraryError> {
        let mut secrets = self
            .secrets
            .lock()
            .map_err(|_| LibraryError::Other("Vault session state is unavailable.".into()))?;
        secrets.expire();
        if secrets.root_key.is_none() {
            return Err(LibraryError::Validation("Vault is locked.".into()));
        }
        secrets.last_activity = Instant::now();
        Ok(())
    }

    pub(super) fn root_key_copy(&self) -> Result<Zeroizing<[u8; 32]>, LibraryError> {
        let mut secrets = self
            .secrets
            .lock()
            .map_err(|_| LibraryError::Other("Vault session state is unavailable.".into()))?;
        secrets.expire();
        secrets
            .root_key
            .as_ref()
            .map(|k| Zeroizing::new(**k))
            .ok_or_else(|| LibraryError::Validation("Vault is locked.".into()))
    }
}

impl Drop for VaultSession {
    fn drop(&mut self) {
        self.lock();
    }
}
