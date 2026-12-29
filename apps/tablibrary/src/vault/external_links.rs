// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Links from pages to items in an external password manager.

use crate::model::LibraryError;
use crate::storage::now_iso_utc;
use uuid::Uuid;

use super::{
    CredentialStore, EntryKind, ExternalLink, ExternalLinksFile, ExternalManager,
    MAX_EXTERNAL_LINKS, normalize_https_login_url, read_bounded_file, validate_manager_item_uri,
    write_atomic_private,
};

impl CredentialStore {
    fn read_external_links_file(&self) -> Result<ExternalLinksFile, LibraryError> {
        let path = self.external_links_path();
        if !path.is_file() {
            return Ok(ExternalLinksFile {
                version: 1,
                links: Vec::new(),
            });
        }
        let bytes = read_bounded_file(&path, 4 * 1024 * 1024)?;
        let parsed: ExternalLinksFile = serde_json::from_slice(&bytes)?;
        Ok(parsed)
    }

    fn write_external_links_file(&self, file: &ExternalLinksFile) -> Result<(), LibraryError> {
        let bytes = serde_json::to_vec_pretty(file)?;
        write_atomic_private(&self.external_links_path(), &bytes)
    }

    pub fn list_external_links(
        &self,
        page_id: Option<&str>,
    ) -> Result<Vec<ExternalLink>, LibraryError> {
        let settings = self.load_or_create_settings()?;
        let file = self.read_external_links_file()?;
        Ok(file
            .links
            .into_iter()
            .filter(|l| {
                l.library_instance_id == settings.library_instance_id
                    && page_id.is_none_or(|pid| l.page_id == pid)
            })
            .collect())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn add_external_link(
        &self,
        page_id: &str,
        kind: EntryKind,
        manager: ExternalManager,
        label: &str,
        login_url: Option<&str>,
        manager_item_uri: Option<&str>,
        preferred: bool,
    ) -> Result<ExternalLink, LibraryError> {
        let page_id = page_id.trim();
        let label = label.trim();
        if page_id.is_empty() || page_id.len() > 128 {
            return Err(LibraryError::Validation("Valid pageId is required.".into()));
        }
        if label.is_empty() || label.chars().count() > 160 {
            return Err(LibraryError::Validation(
                "Label must be 1 to 160 characters.".into(),
            ));
        }
        let (norm_login_url, approved_origin) =
            match login_url.map(str::trim).filter(|s| !s.is_empty()) {
                Some(raw) => {
                    let (u, o) = normalize_https_login_url(raw)?;
                    (Some(u), Some(o))
                }
                None => (None, None),
            };
        let norm_item_uri = match manager_item_uri.map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => Some(validate_manager_item_uri(manager, raw)?),
            None => None,
        };
        if kind.is_developer_secret() {
            return Err(LibraryError::Validation(
                "API tokens and SSH keys are kept in the built-in vault.".into(),
            ));
        }
        if matches!(kind, EntryKind::Login | EntryKind::Sso) && norm_login_url.is_none() {
            return Err(LibraryError::Validation(
                "An HTTPS login destination URL is required for login links.".into(),
            ));
        }

        let settings = self.load_or_create_settings()?;
        let _lock = self.lock_writes()?;
        let mut file = self.read_external_links_file()?;
        if file.links.len() >= MAX_EXTERNAL_LINKS {
            return Err(LibraryError::Validation(
                "Maximum number of external manager links reached.".into(),
            ));
        }
        if preferred {
            for link in &mut file.links {
                if link.library_instance_id == settings.library_instance_id
                    && link.page_id == page_id
                    && link.kind == kind
                {
                    link.preferred = false;
                }
            }
        }
        let now = now_iso_utc();
        let link = ExternalLink {
            id: Uuid::new_v4().to_string(),
            library_instance_id: settings.library_instance_id,
            page_id: page_id.to_string(),
            kind,
            manager,
            label: label.to_string(),
            login_url: norm_login_url,
            approved_origin,
            manager_item_uri: norm_item_uri,
            preferred,
            created_at: now.clone(),
            updated_at: now,
        };
        file.links.push(link.clone());
        self.write_external_links_file(&file)?;
        Ok(link)
    }

    pub fn remove_external_link(&self, link_id: &str) -> Result<(), LibraryError> {
        let _lock = self.lock_writes()?;
        let mut file = self.read_external_links_file()?;
        let before = file.links.len();
        file.links.retain(|l| l.id != link_id);
        if file.links.len() == before {
            return Err(LibraryError::NotFound(format!(
                "External link '{link_id}' not found."
            )));
        }
        self.write_external_links_file(&file)
    }

    // --- Device-local revocable client pairings ---
}
