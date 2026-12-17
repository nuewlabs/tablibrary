// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use clap::{Parser, Subcommand, ValueEnum};
use std::io::{self, BufRead, IsTerminal, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tablibrary::broker::{
    install_native_host_manifest, is_any_native_host_installed, run_native_messaging_loop,
};
use tablibrary::extension::{BrowserTarget, extension_command};
use tablibrary::mcp::{McpServer, render_mcp_config_snippet, run_stdio_loop};
use tablibrary::model::{DEFAULT_CATEGORY, LibraryError, load_seed_library, read_json_library};
use tablibrary::paths::{
    AppPaths, DEFAULT_BACKUP_RETENTION, DEFAULT_DEV_PORT, DEFAULT_LIVE_PORT,
    default_repo_db_candidate, find_repo_seed_candidates,
};
use tablibrary::server::{ServerConfig, probe_health, start_server, wait_for_shutdown_signal};
use tablibrary::service::{migrate_db, open_browser, service_command};
use tablibrary::storage::{Library, VaultRestoreLibrary};
use tablibrary::vault::{CredentialStore, KdfParams};
use zeroize::Zeroizing;

#[derive(Parser)]
#[command(
    name = "tablibrary",
    version,
    about = "Local-first personal tab and bookmark library"
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand)]
enum Commands {
    /// Run the local HTTP server (default if no subcommand is given)
    Serve {
        #[arg(long)]
        db: Option<PathBuf>,
        #[arg(long)]
        port: Option<u16>,
        #[arg(long)]
        seed: Option<PathBuf>,
        #[arg(long)]
        import: Option<PathBuf>,
        #[arg(long)]
        dev: bool,
        /// Rotate and append output to this file, detaching from the console
        /// on Windows (used by the background service)
        #[arg(long, hide = true)]
        background_log: Option<PathBuf>,
        /// Data directory override, equivalent to TABLIBRARY_HOME
        #[arg(long, hide = true)]
        home: Option<PathBuf>,
    },
    /// Manage the background service (macOS launchd or Windows Task Scheduler)
    Service {
        #[arg(value_enum)]
        action: ServiceAction,
        #[arg(long)]
        port: Option<u16>,
    },
    /// Open TabLibrary in your browser
    Open {
        #[arg(long)]
        workspace: Option<String>,
        #[arg(long)]
        query: Option<String>,
        #[arg(long)]
        port: Option<u16>,
    },
    /// Create a rotated snapshot backup of the database
    Backup {
        #[arg(long)]
        db: Option<PathBuf>,
        #[arg(long)]
        retain: Option<usize>,
        #[arg(long)]
        dev: bool,
    },
    /// List saved library history entries
    History {
        #[arg(long)]
        db: Option<PathBuf>,
        #[arg(long, default_value_t = 20)]
        limit: usize,
        #[arg(long)]
        dev: bool,
    },
    /// Restore a saved history entry by ID
    Restore {
        id: i64,
        #[arg(long)]
        db: Option<PathBuf>,
        #[arg(long)]
        dev: bool,
    },
    /// Seed a new database from a JSON export (no-op if already initialized)
    Seed {
        path: PathBuf,
        #[arg(long)]
        db: Option<PathBuf>,
        #[arg(long)]
        dev: bool,
    },
    /// Replace the library with a JSON export (previous contents kept in history)
    Import {
        path: PathBuf,
        #[arg(long)]
        db: Option<PathBuf>,
        #[arg(long)]
        dev: bool,
    },
    /// Stage, update, or open browser installation for the companion extension
    Extension {
        #[arg(value_enum)]
        action: ExtensionAction,
        #[arg(long, value_enum, default_value_t = BrowserCliTarget::Chrome)]
        browser: BrowserCliTarget,
        #[arg(long)]
        port: Option<u16>,
    },
    /// Copy/migrate an existing database (e.g. a repo-root tablibrary.db) to the OS data directory
    MigrateDb {
        #[arg(long)]
        from: Option<PathBuf>,
        #[arg(long)]
        to: Option<PathBuf>,
        #[arg(long)]
        force: bool,
    },
    /// Run a local stdio MCP server for AI assistants (Antigravity, Claude Desktop, Gemini CLI)
    Mcp {
        #[arg(long)]
        db: Option<PathBuf>,
        #[arg(long)]
        port: Option<u16>,
        #[arg(long)]
        dev: bool,
        #[arg(long)]
        allow_writes: bool,
        #[arg(long)]
        print_config: bool,
    },
    /// Manage the local encrypted vault, backups, and extension pairings
    Vault {
        #[command(subcommand)]
        action: VaultAction,
        #[arg(long)]
        dev: bool,
    },
    /// Run the native messaging stdio broker for the browser extension (invoked by browser)
    VaultHost {
        #[arg(long)]
        dev: bool,
    },
}

#[derive(Subcommand)]
enum VaultAction {
    /// Show non-secret local vault and native host status
    Status,
    /// Initialize a new encrypted local vault (reads master passphrase from stdin)
    Init,
    /// Install the Chrome/Chromium native messaging host manifest
    InstallHost {
        #[arg(long, value_enum, default_value_t = BrowserCliTarget::Chrome)]
        browser: BrowserCliTarget,
    },
    /// Export an encrypted vault backup (excludes device pairings and quick unlock)
    Backup { path: PathBuf },
    /// Restore an authenticated encrypted vault backup
    Restore {
        path: PathBuf,
        /// Confirm replacement of an existing vault
        #[arg(long)]
        replace: bool,
        /// Restore credentials without any page links
        #[arg(long)]
        entries_only: bool,
    },
    /// List device-local extension pairings
    Pairings,
    /// Revoke an extension pairing by ID
    RevokePairing { id: String },
}

#[derive(Copy, Clone, ValueEnum)]
enum ServiceAction {
    Install,
    Uninstall,
    Start,
    Stop,
    Restart,
    Status,
    Logs,
}

impl ServiceAction {
    fn as_str(self) -> &'static str {
        match self {
            ServiceAction::Install => "install",
            ServiceAction::Uninstall => "uninstall",
            ServiceAction::Start => "start",
            ServiceAction::Stop => "stop",
            ServiceAction::Restart => "restart",
            ServiceAction::Status => "status",
            ServiceAction::Logs => "logs",
        }
    }
}

#[derive(Copy, Clone, ValueEnum)]
enum ExtensionAction {
    Install,
    Update,
    Path,
}

impl ExtensionAction {
    fn as_str(self) -> &'static str {
        match self {
            ExtensionAction::Install => "install",
            ExtensionAction::Update => "update",
            ExtensionAction::Path => "path",
        }
    }
}

#[derive(Copy, Clone, ValueEnum)]
enum BrowserCliTarget {
    Chrome,
    Edge,
    Brave,
    Arc,
}

impl From<BrowserCliTarget> for BrowserTarget {
    fn from(value: BrowserCliTarget) -> Self {
        match value {
            BrowserCliTarget::Chrome => BrowserTarget::Chrome,
            BrowserCliTarget::Edge => BrowserTarget::Edge,
            BrowserCliTarget::Brave => BrowserTarget::Brave,
            BrowserCliTarget::Arc => BrowserTarget::Arc,
        }
    }
}

fn open_library(
    paths: &AppPaths,
    seed_path: Option<&PathBuf>,
    import_path: Option<&PathBuf>,
) -> Result<Library, LibraryError> {
    let imported = match import_path {
        Some(p) => Some(read_json_library(p, Some(DEFAULT_CATEGORY))?),
        None => None,
    };
    let cwd = std::env::current_dir()?;
    let seed_owned = seed_path.cloned();
    let library =
        Library::open_with_seed(&paths.db_path, imported, Some(&paths.backups_dir), || {
            if let Some(ref p) = seed_owned {
                let data = read_json_library(p, Some(DEFAULT_CATEGORY))?;
                println!("Seeded the new database from {}", p.display());
                return Ok(Some(data));
            }
            let candidates = find_repo_seed_candidates(&cwd);
            if let Some((found, data)) = load_seed_library(&candidates, DEFAULT_CATEGORY)? {
                println!("Seeded the new database from {}", found.display());
                return Ok(Some(data));
            }
            Ok(None)
        })?;
    if let Some(p) = import_path {
        println!("Imported {}", p.display());
    }
    Ok(library)
}

fn run() -> Result<(), LibraryError> {
    let cli = Cli::parse();
    let command = cli.command.unwrap_or(Commands::Serve {
        db: None,
        port: None,
        seed: None,
        import: None,
        dev: false,
        background_log: None,
        home: None,
    });

    match command {
        Commands::Serve {
            db,
            port,
            seed,
            import,
            dev,
            background_log,
            home,
        } => {
            if let Some(home) = home.filter(|h| !h.as_os_str().is_empty()) {
                // SAFETY: no other threads exist yet.
                unsafe { std::env::set_var(tablibrary::paths::HOME_ENV, home) };
            }
            if let Some(log) = background_log {
                tablibrary::logfile::start_background_log(&log)?;
            }
            let paths = AppPaths::resolve(dev, db)?;
            let config = paths.load_config();
            let chosen_port = port.unwrap_or_else(|| {
                if dev {
                    DEFAULT_DEV_PORT
                } else {
                    config.port.unwrap_or(DEFAULT_LIVE_PORT)
                }
            });
            if chosen_port != 0 && probe_health(chosen_port).is_some() {
                return Err(LibraryError::Other(format!(
                    "TabLibrary is already running on http://127.0.0.1:{chosen_port}."
                )));
            }
            let library = open_library(&paths, seed.as_ref(), import.as_ref())?;
            let db_display = library.path().display().to_string();
            let handle = start_server(
                Arc::new(Mutex::new(library)),
                ServerConfig {
                    port: chosen_port,
                    dev_assets_dir: paths.dev_assets_dir.clone(),
                    runtime_path: Some(paths.runtime_path.clone()),
                    config_path: Some(paths.config_path.clone()),
                },
            )?;
            let actual_port = handle.port();
            println!(
                "TabLibrary{}: http://localhost:{actual_port}",
                if dev { " (dev)" } else { "" }
            );
            println!("Database: {db_display}");

            wait_for_shutdown_signal();
            handle.shutdown();
            handle.join();
            Ok(())
        }
        Commands::Service { action, port } => {
            let paths = AppPaths::resolve(false, None)?;
            let config = paths.load_config();
            let chosen_port = port.unwrap_or(config.port.unwrap_or(DEFAULT_LIVE_PORT));
            service_command(action.as_str(), &paths, chosen_port)
        }
        Commands::Open {
            workspace,
            query,
            port,
        } => {
            let paths = AppPaths::resolve(false, None)?;
            let config = paths.load_config();
            let chosen_port = port.unwrap_or(config.port.unwrap_or(DEFAULT_LIVE_PORT));
            open_browser(chosen_port, workspace.as_deref(), query.as_deref())
        }
        Commands::Backup { db, retain, dev } => {
            let paths = AppPaths::resolve(dev, db)?;
            let config = paths.load_config();
            let retention =
                retain.unwrap_or(config.backup_retention.unwrap_or(DEFAULT_BACKUP_RETENTION));
            let library = open_library(&paths, None, None)?;
            let settings = CredentialStore::new(&paths.data_dir).load_or_create_settings()?;
            let dest = library.create_rotated_backup(
                &paths.backups_dir,
                retention,
                Some(&settings.library_instance_id),
            )?;
            println!("Backup saved: {}", dest.display());
            Ok(())
        }
        Commands::History { db, limit, dev } => {
            let paths = AppPaths::resolve(dev, db)?;
            let library = open_library(&paths, None, None)?;
            for entry in library.history(limit)? {
                if let Some(ref label) = entry.label {
                    println!(
                        "id={} rev={} savedAt={} pages={} label={:?}",
                        entry.id, entry.revision, entry.saved_at, entry.pages, label
                    );
                } else {
                    println!(
                        "id={} rev={} savedAt={} pages={}",
                        entry.id, entry.revision, entry.saved_at, entry.pages
                    );
                }
            }
            Ok(())
        }
        Commands::Restore { id, db, dev } => {
            let paths = AppPaths::resolve(dev, db)?;
            let mut library = open_library(&paths, None, None)?;
            let state = library.restore(id)?;
            let count = state
                .data
                .get("tabs")
                .and_then(|t| t.as_array())
                .map(|a| a.len())
                .unwrap_or(0);
            println!("Restored entry {id}: {count} pages.");
            Ok(())
        }
        Commands::Seed { path, db, dev } => {
            let paths = AppPaths::resolve(dev, db)?;
            let _library = open_library(&paths, Some(&path), None)?;
            Ok(())
        }
        Commands::Import { path, db, dev } => {
            let paths = AppPaths::resolve(dev, db)?;
            let _library = open_library(&paths, None, Some(&path))?;
            Ok(())
        }
        Commands::Extension {
            action,
            browser,
            port,
        } => {
            let paths = AppPaths::resolve(false, None)?;
            let config = paths.load_config();
            let chosen_port = port.unwrap_or(config.port.unwrap_or(DEFAULT_LIVE_PORT));
            extension_command(action.as_str(), &paths, browser.into(), chosen_port)
        }
        Commands::MigrateDb { from, to, force } => {
            let paths = AppPaths::resolve(false, None)?;
            let cwd = std::env::current_dir()?;
            let source = from
                .or_else(|| default_repo_db_candidate(&cwd))
                .ok_or_else(|| {
                    LibraryError::Other(
                        "No source database found. Pass --from PATH explicitly.".into(),
                    )
                })?;
            let target = to.unwrap_or(paths.db_path);
            migrate_db(&source, &target, force)?;
            println!("Migrated {} -> {}", source.display(), target.display());
            Ok(())
        }
        Commands::Mcp {
            db,
            port,
            dev,
            allow_writes,
            print_config,
        } => {
            if print_config {
                let exe = std::env::current_exe()?;
                println!("{}", render_mcp_config_snippet(&exe, allow_writes));
                return Ok(());
            }
            let paths = AppPaths::resolve(dev, db)?;
            let config = paths.load_config();
            let chosen_port = port.unwrap_or_else(|| {
                if dev {
                    DEFAULT_DEV_PORT
                } else {
                    config.port.unwrap_or(DEFAULT_LIVE_PORT)
                }
            });
            let library = open_library(&paths, None, None)?;
            let mut mcp = McpServer::new(library, chosen_port, allow_writes);
            run_stdio_loop(&mut mcp)
        }
        Commands::Vault { action, dev } => {
            let paths = AppPaths::resolve(dev, None)?;
            let store = CredentialStore::new(&paths.data_dir);
            match action {
                VaultAction::Status => {
                    let settings = store.load_or_create_settings()?;
                    println!("Provider: {:?}", settings.provider);
                    println!(
                        "External manager: {}",
                        settings.external_manager.display_name()
                    );
                    println!("Vault initialized: {}", store.vault_exists());
                    println!("Vault path: {}", store.vault_path().display());
                    println!("Native host installed: {}", is_any_native_host_installed());
                    println!(
                        "TOTP unlock verification: {}",
                        store.has_totp_enabled().unwrap_or(false)
                    );
                    Ok(())
                }
                VaultAction::Init => {
                    let pass = read_new_passphrase()?;
                    let (recovery_key, mut session) =
                        store.init_vault(&pass, KdfParams::default())?;
                    session.lock();
                    println!(
                        "Encrypted local vault created: {}",
                        store.vault_path().display()
                    );
                    println!("Offline recovery key (store offline, outside TabLibrary):");
                    println!("  {recovery_key}");
                    Ok(())
                }
                VaultAction::InstallHost { browser } => {
                    let exe = std::env::current_exe()?;
                    let dest = install_native_host_manifest(browser.into(), &paths.data_dir, &exe)?;
                    println!(
                        "Installed native messaging host manifest: {}",
                        dest.display()
                    );
                    Ok(())
                }
                VaultAction::Backup { path } => {
                    store.export_encrypted_backup(&path)?;
                    println!("Encrypted vault backup saved: {}", path.display());
                    Ok(())
                }
                VaultAction::Restore {
                    path,
                    replace,
                    entries_only,
                } => {
                    let library = if !entries_only && paths.db_path.try_exists()? {
                        Some(VaultRestoreLibrary::read(&paths.db_path)?)
                    } else {
                        None
                    };
                    let pass = read_vault_passphrase("Enter the backup's master passphrase: ")?;
                    store.restore_encrypted_backup(
                        &path,
                        &pass,
                        library.as_ref(),
                        replace,
                        entries_only,
                    )?;
                    println!("Encrypted vault restored from: {}", path.display());
                    Ok(())
                }
                VaultAction::Pairings => {
                    for p in store.list_pairings()? {
                        let state = if p.revoked_at.is_some() {
                            "revoked"
                        } else {
                            "active"
                        };
                        println!(
                            "id={} state={} profile={:?} label={:?} createdAt={}",
                            p.id, state, p.browser_profile, p.label, p.created_at
                        );
                    }
                    Ok(())
                }
                VaultAction::RevokePairing { id } => {
                    store.revoke_pairing(&id)?;
                    println!("Revoked pairing {id}.");
                    Ok(())
                }
            }
        }
        Commands::VaultHost { dev } => {
            let paths = AppPaths::resolve(dev, None)?;
            let store = CredentialStore::new(&paths.data_dir);
            run_native_messaging_loop(store)
        }
    }
}

fn read_new_passphrase() -> Result<Zeroizing<String>, LibraryError> {
    let first = read_vault_passphrase("Enter new master passphrase (min 8 chars): ")?;
    if io::stdin().is_terminal() {
        let confirm = read_vault_passphrase("Confirm master passphrase: ")?;
        if *first != *confirm {
            return Err(LibraryError::Validation(
                "Passphrases did not match.".into(),
            ));
        }
    }
    Ok(first)
}

fn read_vault_passphrase(prompt: &str) -> Result<Zeroizing<String>, LibraryError> {
    if io::stdin().is_terminal() {
        eprint!("{prompt}");
        io::stderr().flush()?;
        return Ok(Zeroizing::new(rpassword::read_password()?));
    }
    let mut line = Zeroizing::new(String::new());
    io::stdin().lock().read_line(&mut line)?;
    let trimmed = line.trim_end_matches(&['\r', '\n'][..]).to_string();
    Ok(Zeroizing::new(trimmed))
}

fn main() {
    if let Err(err) = run() {
        eprintln!("Cannot run TabLibrary: {err}");
        std::process::exit(1);
    }
}
