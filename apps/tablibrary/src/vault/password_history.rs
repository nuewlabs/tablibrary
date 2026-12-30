// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! The last few passwords a login used, kept inside its encrypted entry so
//! a mistaken save never loses a working password.

use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroize;

use super::CredentialEntry;

pub const MAX_PREVIOUS_PASSWORDS: usize = 5;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreviousPassword {
    pub id: String,
    pub password: String,
    pub replaced_at: String,
}

impl Drop for PreviousPassword {
    fn drop(&mut self) {
        self.password.zeroize();
    }
}

/// Records the password `entry` replaces, newest first. A password that is
/// current again leaves the history, so no password is listed twice.
pub(super) fn record_replaced_password(
    entry: &mut CredentialEntry,
    stored: Option<&CredentialEntry>,
    now: &str,
) {
    let Some(stored) = stored.filter(|s| s.password != entry.password) else {
        return;
    };
    let current = entry.password.as_deref();
    let replaced = stored.password.as_deref().filter(|p| !p.is_empty());
    entry
        .previous_passwords
        .retain(|p| Some(p.password.as_str()) != current && Some(p.password.as_str()) != replaced);
    if let Some(password) = replaced {
        entry.previous_passwords.insert(
            0,
            PreviousPassword {
                id: Uuid::new_v4().to_string(),
                password: password.to_owned(),
                replaced_at: now.to_owned(),
            },
        );
    }
    entry.previous_passwords.truncate(MAX_PREVIOUS_PASSWORDS);
}
