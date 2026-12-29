// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! The public per-page summary of which pages have vault entries.

use crate::model::LibraryError;
use crate::storage::now_iso_utc;
use std::collections::{BTreeMap, HashMap};
use std::io::ErrorKind;
use uuid::Uuid;

use super::{
    CredentialEntry, CredentialProvider, CredentialStore, EntryKind, MAX_VAULT_FILE_BYTES,
    PageBinding, PageCredentialCount, PageLinkedSummary, VaultFile, VaultPageLinksFile,
    check_vault_size, read_bounded_file, rebuild_page_counts, write_atomic_private,
};

impl CredentialStore {
    pub(super) fn commit_linked_vault(
        &self,
        vf: &mut VaultFile,
        library_instance_id: &str,
        entries: &[CredentialEntry],
        bindings: &[PageBinding],
    ) -> Result<(), LibraryError> {
        vf.page_counts = rebuild_page_counts(entries, bindings, library_instance_id);
        vf.library_instance_id = Some(library_instance_id.to_string());
        vf.page_links_revision = Some(Uuid::new_v4().to_string());
        vf.updated_at = now_iso_utc();
        self.write_vault_file(vf)?;
        if let Err(err) = self.sync_vault_page_links(vf, library_instance_id, entries, bindings) {
            eprintln!(
                "tablibrary: vault committed but page summaries could not be refreshed: {err}"
            );
        }
        Ok(())
    }

    pub(super) fn repair_page_links(
        &self,
        vf: &VaultFile,
        root_key: &[u8; 32],
        salt: &[u8; 16],
        library_instance_id: &str,
    ) -> Result<(), LibraryError> {
        match self.read_page_links(vf, library_instance_id) {
            Ok(Some(_)) => return Ok(()),
            Ok(None) => {}
            Err(err) => eprintln!("tablibrary: vault page summaries are unreadable: {err}"),
        }
        let entries = self.decrypt_entries_with(vf, root_key, salt)?;
        let bindings = self.decrypt_bindings_with(vf, root_key, salt)?;
        self.sync_vault_page_links(vf, library_instance_id, &entries, &bindings)
    }

    fn sync_vault_page_links(
        &self,
        vf: &VaultFile,
        library_instance_id: &str,
        entries: &[CredentialEntry],
        bindings: &[PageBinding],
    ) -> Result<(), LibraryError> {
        let by_id: HashMap<&str, &CredentialEntry> =
            entries.iter().map(|e| (e.id.as_str(), e)).collect();
        let mut pages: BTreeMap<String, Vec<PageLinkedSummary>> = BTreeMap::new();
        for binding in bindings {
            if binding.library_instance_id != library_instance_id {
                continue;
            }
            let Some(entry) = by_id.get(binding.entry_id.as_str()) else {
                continue;
            };
            pages
                .entry(binding.page_id.clone())
                .or_default()
                .push(PageLinkedSummary {
                    entry_id: entry.id.clone(),
                    label: entry.label.clone(),
                    kind: entry.kind.clone(),
                    login_url: entry.login_url.clone(),
                    approved_origins: entry.approved_origins.clone(),
                    match_path_prefix: entry.match_path_prefix.clone(),
                    preferred: binding.preferred,
                });
        }
        let file = VaultPageLinksFile {
            version: 1,
            library_instance_id: library_instance_id.to_string(),
            revision: vf.page_links_revision.clone(),
            pages,
        };
        let bytes = serde_json::to_vec_pretty(&file)?;
        check_vault_size(bytes.len(), MAX_VAULT_FILE_BYTES)?;
        write_atomic_private(&self.vault_page_links_path(), &bytes)
    }

    fn read_page_links(
        &self,
        vf: &VaultFile,
        library_instance_id: &str,
    ) -> Result<Option<VaultPageLinksFile>, LibraryError> {
        let path = self.vault_page_links_path();
        let bytes = match read_bounded_file(&path, MAX_VAULT_FILE_BYTES) {
            Ok(bytes) => bytes,
            Err(LibraryError::Io(err)) if err.kind() == ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err),
        };
        let parsed: VaultPageLinksFile = serde_json::from_slice(&bytes)?;
        Ok((parsed.version == 1
            && parsed.library_instance_id == library_instance_id
            && parsed.revision == vf.page_links_revision)
            .then_some(parsed))
    }

    pub fn public_page_entries(
        &self,
    ) -> Result<BTreeMap<String, Vec<PageLinkedSummary>>, LibraryError> {
        let settings = self.load_or_create_settings()?;
        if settings.provider != CredentialProvider::BuiltIn || !self.vault_exists() {
            return Ok(BTreeMap::new());
        }
        let vf = self.read_vault_file()?;
        match self.read_page_links(&vf, &settings.library_instance_id) {
            Ok(file) => Ok(file.map_or_else(BTreeMap::new, |file| file.pages)),
            Err(err) => {
                eprintln!("tablibrary: vault page summaries unavailable until unlock: {err}");
                Ok(BTreeMap::new())
            }
        }
    }

    pub fn public_page_counts(
        &self,
    ) -> Result<BTreeMap<String, PageCredentialCount>, LibraryError> {
        let settings = self.load_or_create_settings()?;
        match settings.provider {
            CredentialProvider::BuiltIn => {
                if !self.vault_exists() {
                    return Ok(BTreeMap::new());
                }
                let vf = self.read_vault_file()?;
                if vf
                    .library_instance_id
                    .as_deref()
                    .is_some_and(|id| id != settings.library_instance_id)
                {
                    return Ok(BTreeMap::new());
                }
                Ok(vf.page_counts)
            }
            CredentialProvider::External => {
                let links = self.list_external_links(None)?;
                let mut counts: BTreeMap<String, PageCredentialCount> = BTreeMap::new();
                for link in links {
                    if link.library_instance_id != settings.library_instance_id {
                        continue;
                    }
                    let entry = counts.entry(link.page_id).or_default();
                    match link.kind {
                        EntryKind::Login | EntryKind::Sso => entry.login_count += 1,
                        EntryKind::SensitiveNote => entry.has_sensitive_note = true,
                        EntryKind::ApiToken | EntryKind::SshKey => entry.secret_count += 1,
                    }
                }
                Ok(counts)
            }
        }
    }

    // --- Path A: External Password Manager local associations ---
}
