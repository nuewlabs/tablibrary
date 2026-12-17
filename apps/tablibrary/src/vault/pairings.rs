// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Revocable pairings for local clients such as the browser extension.

use crate::model::LibraryError;
use crate::storage::now_iso_utc;
use data_encoding::BASE64URL_NOPAD;
use subtle::ConstantTimeEq;
use uuid::Uuid;
use zeroize::Zeroizing;

use super::{
    ClientPairing, CredentialStore, PairingsFile, fill_random, read_bounded_file, sha256_hex,
    write_atomic_private,
};

impl CredentialStore {
    fn read_pairings_file(&self) -> Result<PairingsFile, LibraryError> {
        let path = self.pairings_path();
        if !path.is_file() {
            return Ok(PairingsFile {
                version: 1,
                pairings: Vec::new(),
            });
        }
        let bytes = read_bounded_file(&path, 512 * 1024)?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    fn write_pairings_file(&self, file: &PairingsFile) -> Result<(), LibraryError> {
        let bytes = serde_json::to_vec_pretty(file)?;
        write_atomic_private(&self.pairings_path(), &bytes)
    }

    pub fn create_pairing(
        &self,
        label: &str,
        extension_id: &str,
        browser_profile: &str,
    ) -> Result<(ClientPairing, String), LibraryError> {
        let mut raw = Zeroizing::new([0u8; 32]);
        fill_random(&mut *raw)?;
        let token = BASE64URL_NOPAD.encode(&*raw);
        let pairing = ClientPairing {
            id: Uuid::new_v4().to_string(),
            label: label.trim().to_string(),
            extension_id: extension_id.trim().to_string(),
            browser_profile: browser_profile.trim().to_string(),
            token_sha256: sha256_hex(&token),
            created_at: now_iso_utc(),
            revoked_at: None,
        };
        let _lock = self.lock_writes()?;
        let mut file = self.read_pairings_file()?;
        file.pairings.push(pairing.clone());
        self.write_pairings_file(&file)?;
        Ok((pairing, token))
    }

    pub fn list_pairings(&self) -> Result<Vec<ClientPairing>, LibraryError> {
        Ok(self.read_pairings_file()?.pairings)
    }

    pub fn verify_pairing_token(
        &self,
        pairing_id: &str,
        token: &str,
    ) -> Result<ClientPairing, LibraryError> {
        let file = self.read_pairings_file()?;
        let computed = sha256_hex(token);
        let found = file
            .pairings
            .into_iter()
            .find(|p| p.id == pairing_id && p.revoked_at.is_none())
            .ok_or_else(|| LibraryError::Validation("Unknown or revoked client pairing.".into()))?;
        if !bool::from(found.token_sha256.as_bytes().ct_eq(computed.as_bytes())) {
            return Err(LibraryError::Validation(
                "Invalid pairing credential.".into(),
            ));
        }
        Ok(found)
    }

    pub fn revoke_pairing(&self, pairing_id: &str) -> Result<(), LibraryError> {
        let _lock = self.lock_writes()?;
        let mut file = self.read_pairings_file()?;
        let target = file
            .pairings
            .iter_mut()
            .find(|p| p.id == pairing_id)
            .ok_or_else(|| LibraryError::NotFound(format!("Pairing '{pairing_id}' not found.")))?;
        target.revoked_at = Some(now_iso_utc());
        self.write_pairings_file(&file)
    }

    // --- Internal encryption helpers ---
}
