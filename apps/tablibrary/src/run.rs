// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! `tablibrary run`: hands API tokens and SSH keys from the vault to one
//! command as environment variables or owner-only files that are deleted when
//! the command exits. Each run asks for Touch ID or Windows Hello.

use crate::model::LibraryError;
use crate::presence::PRESENCE_NAME;
use crate::storage::ensure_private_dir;
use crate::vault::{CredentialProvider, CredentialStore, find_developer_secret};
use std::ffi::OsString;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime};
use zeroize::Zeroizing;

/// Leftover secret files older than this are removed when a run starts; a
/// run killed before it could clean up leaves its folder behind.
const STALE_RUN_AGE: Duration = Duration::from_secs(24 * 60 * 60);

/// One `NAME=<entry>` binding: the environment variable and the entry ID or
/// label it takes its value from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecretBinding {
    pub name: String,
    pub entry: String,
}

impl std::str::FromStr for SecretBinding {
    type Err = String;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        let (name, entry) = raw
            .split_once('=')
            .ok_or_else(|| "expected NAME=<entry ID or label>".to_string())?;
        let valid_name = name
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
            && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        if !valid_name {
            return Err(format!(
                "'{name}' is not a valid variable name (letters, digits, and _)"
            ));
        }
        if entry.trim().is_empty() {
            return Err(format!("{name} needs an entry ID or label"));
        }
        Ok(Self {
            name: name.to_string(),
            entry: entry.to_string(),
        })
    }
}

/// What to run and which secrets it receives.
#[derive(Debug, Clone, Default)]
pub struct RunRequest {
    pub env: Vec<SecretBinding>,
    pub files: Vec<SecretBinding>,
    pub command: Vec<OsString>,
}

impl RunRequest {
    /// The approval prompt names the program and every variable it receives.
    pub fn approval_reason(&self) -> String {
        let program = self
            .command
            .first()
            .map(|p| {
                Path::new(p)
                    .file_name()
                    .unwrap_or(p.as_os_str())
                    .to_string_lossy()
                    .into_owned()
            })
            .unwrap_or_default();
        let names: Vec<&str> = self
            .env
            .iter()
            .chain(&self.files)
            .map(|b| b.name.as_str())
            .collect();
        format!("give {} to {program}", names.join(", "))
    }
}

/// Unlocks the vault with `approve`, runs the command with the requested
/// secrets, deletes any secret files, and returns the command's exit code.
pub fn run_with_secrets(
    store: &CredentialStore,
    data_dir: &Path,
    request: &RunRequest,
    approve: impl FnOnce(&str) -> Result<(), LibraryError>,
) -> Result<i32, LibraryError> {
    let Some(program) = request.command.first() else {
        return Err(LibraryError::Validation(
            "Name the command to run after --.".into(),
        ));
    };
    if request.env.is_empty() && request.files.is_empty() {
        return Err(LibraryError::Validation(
            "Choose at least one secret with --env or --file.".into(),
        ));
    }
    let mut names: Vec<&str> = request
        .env
        .iter()
        .chain(&request.files)
        .map(|b| b.name.as_str())
        .collect();
    names.sort_unstable();
    if let Some(pair) = names.windows(2).find(|pair| pair[0] == pair[1]) {
        return Err(LibraryError::Validation(format!(
            "{} is given more than once.",
            pair[0]
        )));
    }
    if store.load_or_create_settings()?.provider != CredentialProvider::BuiltIn {
        return Err(LibraryError::Validation(
            "API tokens and SSH keys need TabLibrary's built-in vault.".into(),
        ));
    }
    if !store.vault_exists() {
        return Err(LibraryError::Validation(
            "Create a TabLibrary vault first, then save API tokens or SSH keys in it.".into(),
        ));
    }
    if !store.has_user_presence_unlock()? {
        return Err(LibraryError::Validation(format!(
            "Turn on {PRESENCE_NAME} unlock in TabLibrary's vault settings to use tablibrary run."
        )));
    }

    let reason = request.approval_reason();
    let mut session = store.unlock_with_quick_unlock(|| approve(&reason))?;
    let entries = store.list_entries(&mut session);
    session.lock();
    let entries = entries?;
    let resolve = |binding: &SecretBinding| -> Result<Zeroizing<String>, LibraryError> {
        let entry = find_developer_secret(&entries, &binding.entry)?;
        Ok(Zeroizing::new(entry.secret.clone().unwrap_or_default()))
    };
    let env_values = request
        .env
        .iter()
        .map(|b| Ok((b.name.as_str(), resolve(b)?)))
        .collect::<Result<Vec<_>, LibraryError>>()?;
    let file_values = request
        .files
        .iter()
        .map(|b| Ok((b.name.as_str(), resolve(b)?)))
        .collect::<Result<Vec<_>, LibraryError>>()?;
    drop(entries);

    let runs_dir = data_dir.join("run");
    remove_stale_runs(&runs_dir);
    let run_dir = SecretDir::create(&runs_dir)?;
    let mut command = Command::new(program);
    command.args(&request.command[1..]);
    for (name, value) in &env_values {
        command.env(name, value.as_str());
    }
    for (name, value) in &file_values {
        let path = run_dir.write(name, value)?;
        command.env(name, path);
    }
    drop(env_values);
    drop(file_values);

    let _interrupts = InterruptGuard::install();
    let status = command.status().map_err(|err| {
        LibraryError::Validation(format!(
            "Cannot start {}: {err}",
            Path::new(program).display()
        ))
    })?;
    drop(run_dir);
    Ok(exit_code(status))
}

#[cfg(unix)]
fn exit_code(status: std::process::ExitStatus) -> i32 {
    use std::os::unix::process::ExitStatusExt;
    status
        .code()
        .or_else(|| status.signal().map(|sig| 128 + sig))
        .unwrap_or(1)
}

#[cfg(not(unix))]
fn exit_code(status: std::process::ExitStatus) -> i32 {
    status.code().unwrap_or(1)
}

/// An owner-only folder of secret files, deleted on drop.
struct SecretDir(PathBuf);

impl SecretDir {
    fn create(runs_dir: &Path) -> Result<Self, LibraryError> {
        ensure_private_dir(runs_dir)?;
        let dir = runs_dir.join(uuid::Uuid::new_v4().to_string());
        ensure_private_dir(&dir)?;
        Ok(Self(dir))
    }

    fn write(&self, name: &str, value: &str) -> Result<PathBuf, LibraryError> {
        let path = self.0.join(name);
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path)?;
        file.write_all(value.as_bytes())?;
        file.sync_all()?;
        Ok(path)
    }
}

impl Drop for SecretDir {
    fn drop(&mut self) {
        if let Err(err) = fs::remove_dir_all(&self.0) {
            eprintln!(
                "tablibrary: could not delete secret files in {}: {err}",
                self.0.display()
            );
        }
    }
}

fn remove_stale_runs(runs_dir: &Path) {
    let Ok(dirs) = fs::read_dir(runs_dir) else {
        return;
    };
    let now = SystemTime::now();
    for dir in dirs.flatten() {
        let stale = dir
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age > STALE_RUN_AGE);
        if stale {
            let _ = fs::remove_dir_all(dir.path());
        }
    }
}

/// While the command runs, Ctrl+C goes to the command alone, so TabLibrary
/// still deletes the secret files after the command exits.
struct InterruptGuard {
    _listeners: Option<Listeners>,
    _runtime: Option<tokio::runtime::Runtime>,
}

#[cfg(unix)]
type Listeners = tokio::signal::unix::Signal;
#[cfg(windows)]
type Listeners = (
    tokio::signal::windows::CtrlC,
    tokio::signal::windows::CtrlBreak,
);

impl InterruptGuard {
    fn install() -> Self {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .ok();
        let listeners = runtime.as_ref().and_then(|rt| {
            let _enter = rt.enter();
            listen()
        });
        Self {
            _listeners: listeners,
            _runtime: runtime,
        }
    }
}

#[cfg(unix)]
fn listen() -> Option<Listeners> {
    tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt()).ok()
}

#[cfg(windows)]
fn listen() -> Option<Listeners> {
    Some((
        tokio::signal::windows::ctrl_c().ok()?,
        tokio::signal::windows::ctrl_break().ok()?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::{EntryUpsert, KdfParams};
    use tempfile::TempDir;

    const PASS: &str = "synthetic master passphrase";
    const KEY: &str =
        "-----BEGIN OPENSSH PRIVATE KEY-----\nc3ludGhldGlj\n-----END OPENSSH PRIVATE KEY-----\n";

    fn vault_with_secrets(dir: &Path, quick_unlock: bool) -> CredentialStore {
        let store = CredentialStore::with_test_kdf(dir);
        let (_, mut session) = store
            .init_vault(
                PASS,
                KdfParams {
                    memory_kib: 1024,
                    iterations: 1,
                    parallelism: 1,
                },
            )
            .unwrap();
        for value in [
            serde_json::json!({"id": "tok", "kind": "api-token", "label": "CI token", "secret": "tok_synthetic"}),
            serde_json::json!({"id": "key", "kind": "ssh-key", "label": "Deploy key", "secret": KEY}),
            serde_json::json!({"id": "web", "kind": "login", "label": "Web", "password": "pw"}),
        ] {
            let upsert: EntryUpsert = serde_json::from_value(value).unwrap();
            store.upsert_entry(&mut session, upsert).unwrap();
        }
        if quick_unlock {
            store
                .enable_user_presence_unlock(&mut session, || Ok(()))
                .unwrap();
        }
        session.lock();
        store
    }

    fn shell(script: &str) -> Vec<OsString> {
        if cfg!(windows) {
            vec!["cmd".into(), "/C".into(), script.into()]
        } else {
            vec!["sh".into(), "-c".into(), script.into()]
        }
    }

    #[test]
    fn bindings_need_a_variable_name_and_an_entry() {
        let ok: SecretBinding = "GITHUB_TOKEN=CI token".parse().unwrap();
        assert_eq!(ok.name, "GITHUB_TOKEN");
        assert_eq!(ok.entry, "CI token");
        for bad in ["NOEQUALS", "1ABC=x", "A-B=x", "=x", "NAME="] {
            assert!(bad.parse::<SecretBinding>().is_err(), "{bad}");
        }
    }

    #[test]
    fn the_command_gets_its_secrets_and_the_files_are_deleted_after() {
        let dir = TempDir::new().unwrap();
        let store = vault_with_secrets(dir.path(), true);
        let out = dir.path().join("out.txt");
        let script = if cfg!(windows) {
            format!(
                "(echo %TOKEN%& echo %KEY_FILE%& type %KEY_FILE%) > {} & exit /b 7",
                out.display()
            )
        } else {
            format!(
                "{{ echo \"$TOKEN\"; echo \"$KEY_FILE\"; cat \"$KEY_FILE\"; }} > '{}'; exit 7",
                out.display()
            )
        };
        let request = RunRequest {
            env: vec!["TOKEN=ci TOKEN".parse().unwrap()],
            files: vec!["KEY_FILE=key".parse().unwrap()],
            command: shell(&script),
        };
        let mut asked = String::new();
        let code = run_with_secrets(&store, dir.path(), &request, |reason| {
            asked = reason.to_string();
            Ok(())
        })
        .unwrap();

        assert_eq!(code, 7);
        assert!(asked.contains("TOKEN, KEY_FILE"), "{asked}");
        let output = fs::read_to_string(&out).unwrap().replace("\r\n", "\n");
        let mut lines = output.lines();
        assert_eq!(lines.next().map(str::trim), Some("tok_synthetic"));
        let key_path = PathBuf::from(lines.next().unwrap().trim());
        assert!(key_path.starts_with(dir.path().join("run")));
        assert!(output.contains("c3ludGhldGlj"));
        assert!(!key_path.exists());
        assert_eq!(fs::read_dir(dir.path().join("run")).unwrap().count(), 0);
    }

    #[test]
    fn runs_refuse_without_approval_quick_unlock_or_a_developer_secret() {
        let dir = TempDir::new().unwrap();
        let store = vault_with_secrets(dir.path(), true);
        let request = |entry: &str| RunRequest {
            env: vec![format!("VALUE={entry}").parse().unwrap()],
            files: vec![],
            command: shell("exit 0"),
        };
        let declined = run_with_secrets(&store, dir.path(), &request("tok"), |_| {
            Err(LibraryError::Validation("Declined.".into()))
        });
        assert!(declined.is_err());
        let login = run_with_secrets(&store, dir.path(), &request("Web"), |_| Ok(()));
        assert!(login.is_err(), "{login:?}");
        assert!(!dir.path().join("run").exists());

        let no_quick = TempDir::new().unwrap();
        let store = vault_with_secrets(no_quick.path(), false);
        let mut asked = false;
        let refused = run_with_secrets(&store, no_quick.path(), &request("tok"), |_| {
            asked = true;
            Ok(())
        });
        assert!(refused.unwrap_err().to_string().contains("unlock"));
        assert!(!asked);
    }
}
