// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::browsers::BrowserProfileInfo;
use directories::BaseDirs;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

pub const DEFAULT_LIVE_PORT: u16 = 8765;
pub const DEFAULT_DEV_PORT: u16 = 8766;
pub const DEFAULT_BACKUP_RETENTION: usize = 14;
pub const LAUNCHD_LABEL: &str = "com.nuewlabs.tablibrary";
pub const WINDOWS_TASK_NAME: &str = "TabLibrary";
pub const DB_FILE_NAME: &str = "tablibrary.db";
pub const HOME_ENV: &str = "TABLIBRARY_HOME";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_retention: Option<usize>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub browser_profiles: BTreeMap<String, Vec<BrowserProfileInfo>>,
}

impl AppConfig {
    /// The settings at `path`, or the defaults when it is missing or invalid.
    pub fn load(path: &Path) -> Self {
        fs::read_to_string(path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    /// How many rotated backups to keep; zero keeps them all.
    pub fn backup_retention(&self) -> usize {
        self.backup_retention.unwrap_or(DEFAULT_BACKUP_RETENTION)
    }
}

#[derive(Debug, Clone)]
pub struct AppPaths {
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    pub backups_dir: PathBuf,
    pub config_path: PathBuf,
    pub runtime_path: PathBuf,
    pub log_path: PathBuf,
    /// launchd plist on macOS; Task Scheduler definition on Windows.
    pub service_definition_path: PathBuf,
    pub extension_dir: PathBuf,
    /// Set when the data folder was chosen explicitly or by `TABLIBRARY_HOME`;
    /// background services are installed to use the same folder.
    pub data_dir_override: Option<PathBuf>,
}

impl AppPaths {
    /// Whether TabLibrary uses `dir` when nothing says otherwise.
    pub fn is_default_data_dir(dir: &Path) -> bool {
        let home = BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf());
        default_os_data_dir(home.as_deref()).is_ok_and(|default| default == dir)
    }

    /// Resolves where TabLibrary keeps its files: an explicit `data_dir` wins
    /// over `TABLIBRARY_HOME`, which wins over the OS data folder.
    pub fn resolve(
        data_dir: Option<PathBuf>,
        db_override: Option<PathBuf>,
    ) -> Result<Self, std::io::Error> {
        let base_dirs = BaseDirs::new();
        let home_dir = base_dirs
            .as_ref()
            .map(|b| b.home_dir().to_path_buf())
            .or_else(|| env::var_os("HOME").map(PathBuf::from));
        let data_dir_override =
            match data_dir
                .filter(|dir| !dir.as_os_str().is_empty())
                .or_else(|| {
                    env::var_os(HOME_ENV)
                        .filter(|v| !v.is_empty())
                        .map(PathBuf::from)
                }) {
                Some(dir) if dir.is_relative() => Some(env::current_dir()?.join(dir)),
                other => other,
            };

        let (data_dir, log_path) = match &data_dir_override {
            Some(dir) => (dir.clone(), dir.join("server.log")),
            None => {
                let base = default_os_data_dir(home_dir.as_deref())?;
                let log = default_os_log_path(home_dir.as_deref(), &base);
                (base, log)
            }
        };

        let db_path = db_override.unwrap_or_else(|| data_dir.join(DB_FILE_NAME));
        let backups_dir = data_dir.join("backups");
        let config_path = data_dir.join("config.json");
        let runtime_path = data_dir.join("runtime.json");
        let service_definition_path = if cfg!(windows) {
            data_dir.join(format!("{WINDOWS_TASK_NAME}.task.xml"))
        } else {
            home_dir
                .as_deref()
                .unwrap_or(data_dir.as_path())
                .join("Library")
                .join("LaunchAgents")
                .join(format!("{LAUNCHD_LABEL}.plist"))
        };
        let extension_dir = data_dir.join("extension");

        Ok(Self {
            data_dir,
            db_path,
            backups_dir,
            config_path,
            runtime_path,
            log_path,
            service_definition_path,
            extension_dir,
            data_dir_override,
        })
    }

    pub fn load_config(&self) -> AppConfig {
        AppConfig::load(&self.config_path)
    }
}

pub fn default_os_data_dir(home_dir: Option<&Path>) -> Result<PathBuf, std::io::Error> {
    if let Some(base) = BaseDirs::new() {
        return Ok(
            if cfg!(target_os = "macos") || cfg!(target_os = "windows") {
                base.data_local_dir().join("TabLibrary")
            } else {
                base.data_local_dir().join("tablibrary")
            },
        );
    }
    let home = home_dir
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "HOME is not set"))?;
    Ok(if cfg!(target_os = "macos") {
        home.join("Library")
            .join("Application Support")
            .join("TabLibrary")
    } else {
        home.join(".local").join("share").join("tablibrary")
    })
}

fn default_os_log_path(home_dir: Option<&Path>, data_dir: &Path) -> PathBuf {
    if cfg!(target_os = "macos")
        && let Some(home) = home_dir
    {
        return home
            .join("Library")
            .join("Logs")
            .join("TabLibrary")
            .join("server.log");
    }
    data_dir.join("server.log")
}

/// The checkout's dashboard folder, for serving `index.html`, `app.js`, and
/// `ui/` from disk while developing.
pub fn find_dev_assets_dir(start: &Path) -> Option<PathBuf> {
    let candidates = [
        start.to_path_buf(),
        start.join("apps").join("tablibrary"),
        PathBuf::from(env!("CARGO_MANIFEST_DIR")),
    ];
    candidates
        .into_iter()
        .find(|dir| dir.join("index.html").is_file() && dir.join("app.js").is_file())
}

pub fn find_repo_seed_candidates(start: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut current = Some(start);
    while let Some(dir) = current {
        dirs.push(dir.join("seed").join("chrome-tabs-categorized.json"));
        dirs.push(dir.join("seed").join("chrome-tabs.json"));
        current = dir.parent();
    }
    let manifest_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
    dirs.push(
        manifest_root
            .join("seed")
            .join("chrome-tabs-categorized.json"),
    );
    dirs.push(manifest_root.join("seed").join("chrome-tabs.json"));
    dirs
}

pub fn default_repo_db_candidate(start: &Path) -> Option<PathBuf> {
    let mut current = Some(start);
    while let Some(dir) = current {
        let candidate = dir.join(DB_FILE_NAME);
        if candidate.is_file() {
            return Some(candidate);
        }
        current = dir.parent();
    }
    let manifest_db = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join(DB_FILE_NAME);
    manifest_db.is_file().then_some(manifest_db)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_explicit_data_dir_is_absolute_and_recorded_for_services() {
        let paths = AppPaths::resolve(Some(PathBuf::from("explicit-data")), None).unwrap();
        assert!(paths.data_dir.is_absolute());
        assert!(paths.data_dir.ends_with("explicit-data"));
        assert_eq!(
            paths.data_dir_override.as_deref(),
            Some(paths.data_dir.as_path())
        );
        assert_eq!(paths.db_path, paths.data_dir.join(DB_FILE_NAME));
        assert_eq!(paths.log_path, paths.data_dir.join("server.log"));
    }
}
