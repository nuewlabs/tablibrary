// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Which sites a saved login may be filled on, and which manager links are safe to open.

use crate::model::LibraryError;
use url::Url;

use super::ExternalManager;

/// Validates and normalizes an exact HTTPS origin (`https://host[:non-default-port]`).
/// Rejects HTTP, non-HTTPS schemes, wildcards, and embedded credentials.
pub fn normalize_https_origin(raw: &str) -> Result<String, LibraryError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(LibraryError::Validation("Origin is required.".into()));
    }
    if trimmed.contains('*') {
        return Err(LibraryError::Validation(
            "Wildcard origins are not allowed; approve exact HTTPS origins.".into(),
        ));
    }
    let parsed = Url::parse(trimmed)
        .map_err(|_| LibraryError::Validation("Origin must be a valid HTTPS URL.".into()))?;
    if parsed.scheme() != "https" {
        return Err(LibraryError::Validation(
            "Only https:// origins are permitted for credential filling.".into(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(LibraryError::Validation(
            "URLs must not embed credentials.".into(),
        ));
    }
    let host = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| LibraryError::Validation("HTTPS origin requires a hostname.".into()))?
        .to_ascii_lowercase();
    let effective_port = parsed.port_or_known_default().unwrap_or(443);
    if effective_port == 443 {
        Ok(format!("https://{host}"))
    } else {
        Ok(format!("https://{host}:{effective_port}"))
    }
}

/// Validates an exact HTTPS login destination URL (no embedded credentials).
pub fn normalize_https_login_url(raw: &str) -> Result<(String, String), LibraryError> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed)
        .map_err(|_| LibraryError::Validation("Login URL must be a valid HTTPS URL.".into()))?;
    if parsed.scheme() != "https" {
        return Err(LibraryError::Validation(
            "Login destination URL must use https://.".into(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(LibraryError::Validation(
            "Login destination URL must not contain embedded credentials.".into(),
        ));
    }
    let origin = normalize_https_origin(trimmed)?;
    Ok((parsed.to_string(), origin))
}

/// Exact-origin match check: scheme, normalized hostname, and effective port must match.
pub fn origin_matches_approved(current_url: &str, approved_origins: &[String]) -> bool {
    let Ok(current) = normalize_https_origin(current_url) else {
        return false;
    };
    approved_origins
        .iter()
        .any(|approved| normalize_https_origin(approved).is_ok_and(|norm| norm == current))
}

/// Normalizes an optional virtual path prefix (for example `/portal/hr`).
pub fn normalize_path_prefix(raw: &str) -> Result<String, LibraryError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(LibraryError::Validation(
            "Path prefix must not be empty.".into(),
        ));
    }
    if trimmed.len() > 256 || trimmed.chars().any(char::is_whitespace) {
        return Err(LibraryError::Validation(
            "Path prefix must be 1 to 256 non-whitespace characters.".into(),
        ));
    }
    if !trimmed.starts_with('/')
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.contains("..")
    {
        return Err(LibraryError::Validation(
            "Path prefix must start with '/' and must not contain '?', '#', or '..'.".into(),
        ));
    }
    let normalized = trimmed.trim_end_matches('/');
    Ok(if normalized.is_empty() {
        "/".to_string()
    } else {
        normalized.to_string()
    })
}

/// Checks whether a URL's path matches an optional virtual path prefix.
pub fn path_matches_prefix(current_url: &str, prefix: Option<&str>) -> bool {
    let Some(raw_prefix) = prefix else {
        return true;
    };
    let Ok(norm_prefix) = normalize_path_prefix(raw_prefix) else {
        return false;
    };
    if norm_prefix == "/" {
        return true;
    }
    let Ok(parsed) = Url::parse(current_url.trim()) else {
        return false;
    };
    let path = parsed.path();
    path == norm_prefix || path.starts_with(&format!("{norm_prefix}/"))
}

/// Validates a documented external manager launch URI (rejecting dangerous schemes or embedded secrets).
pub fn validate_manager_item_uri(
    manager: ExternalManager,
    raw: &str,
) -> Result<String, LibraryError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err(LibraryError::Validation(
            "Manager item link must be 1 to 2048 characters.".into(),
        ));
    }
    let parsed = Url::parse(trimmed)
        .map_err(|_| LibraryError::Validation("Manager item link must be a valid URI.".into()))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(LibraryError::Validation(
            "Manager item link must not contain embedded credentials.".into(),
        ));
    }
    let allowed: &[&str] = match manager {
        ExternalManager::Keepassxc => &["keepassxc", "https"],
        ExternalManager::OnePassword => &["onepassword", "https"],
        ExternalManager::Bitwarden => &["bitwarden", "https"],
        ExternalManager::Custom => &["https"],
    };
    if !allowed.contains(&parsed.scheme()) {
        return Err(LibraryError::Validation(format!(
            "Unsupported URI scheme '{}' for {}.",
            parsed.scheme(),
            manager.display_name()
        )));
    }
    Ok(parsed.to_string())
}
