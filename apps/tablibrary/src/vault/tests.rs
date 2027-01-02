// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use super::*;
use crate::storage::VaultRestoreLibrary;
use data_encoding::BASE32_NOPAD;
use std::time::{Duration, Instant, SystemTime};
use tempfile::TempDir;

fn fast_kdf() -> KdfParams {
    KdfParams {
        memory_kib: 1024,
        iterations: 1,
        parallelism: 1,
    }
}

fn test_entry(id: &str, kind: EntryKind) -> CredentialEntry {
    serde_json::from_value(serde_json::json!({
        "id": id, "kind": kind, "label": id, "createdAt": "", "updatedAt": ""
    }))
    .unwrap()
}

#[test]
fn independent_writers_keep_both_entries_and_link_retries_are_idempotent() {
    let dir = TempDir::new().unwrap();
    let pass = "synthetic master passphrase";
    let store = CredentialStore::with_test_kdf(dir.path());
    store.init_vault(pass, fast_kdf()).unwrap();
    let barrier = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        for id in ["first", "second"] {
            let barrier = &barrier;
            let path = dir.path();
            scope.spawn(move || {
                let writer = CredentialStore::with_test_kdf(path);
                let mut session = writer.unlock_with_passphrase(pass, None).unwrap();
                barrier.wait();
                writer
                    .upsert_entry_with_binding(
                        &mut session,
                        test_entry(id, EntryKind::Login),
                        Some((id, true)),
                    )
                    .unwrap();
            });
        }
    });
    let mut session = store.unlock_with_passphrase(pass, None).unwrap();
    let before = store.list_bindings(&mut session).unwrap();
    store
        .upsert_entry_with_binding(
            &mut session,
            test_entry("first", EntryKind::Login),
            Some(("first", true)),
        )
        .unwrap();
    assert_eq!(store.list_entries(&mut session).unwrap().len(), 2);
    assert_eq!(store.list_bindings(&mut session).unwrap(), before);
}

#[test]
fn updates_keep_fields_the_editor_omits_and_clear_explicit_nulls() {
    let dir = TempDir::new().unwrap();
    let store = CredentialStore::with_test_kdf(dir.path());
    let (_, mut session) = store
        .init_vault("synthetic master passphrase", fast_kdf())
        .unwrap();
    let upsert =
        |value: serde_json::Value| -> EntryUpsert { serde_json::from_value(value).unwrap() };
    let created = store
        .upsert_entry(
            &mut session,
            upsert(serde_json::json!({
                "id": "work", "kind": "login", "label": "Work",
                "username": "ada", "password": "old-secret",
                "loginUrl": "https://login.example.com/sign-in",
                "tenantHint": "prod-us", "secureNote": "recovery codes",
                "totp": "gezd gnbv gy3t qojq gezd gnbv gy3t qojq",
            })),
        )
        .unwrap();
    assert_eq!(
        created.totp.as_deref(),
        Some(
            "otpauth://totp/?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&algorithm=SHA1&digits=6&period=30"
        )
    );

    let updated = store
        .upsert_entry(
            &mut session,
            upsert(serde_json::json!({
                "id": "work", "password": "new-secret", "username": null,
                "createdAt": "", "updatedAt": "",
            })),
        )
        .unwrap();
    assert_eq!(updated.password.as_deref(), Some("new-secret"));
    assert_eq!(updated.username, None);
    assert_eq!(updated.kind, EntryKind::Login);
    assert_eq!(updated.label, "Work");
    assert_eq!(updated.tenant_hint.as_deref(), Some("prod-us"));
    assert_eq!(updated.secure_note.as_deref(), Some("recovery codes"));
    assert_eq!(updated.totp, created.totp);
    assert_eq!(updated.approved_origins, ["https://login.example.com"]);
    assert_eq!(updated.created_at, created.created_at);
    let stored = store.list_entries(&mut session).unwrap();
    assert_eq!(stored.as_slice(), [updated]);

    let cleared = store
        .upsert_entry(
            &mut session,
            upsert(serde_json::json!({ "id": "work", "totp": null })),
        )
        .unwrap();
    assert_eq!(cleared.totp, None);
    let note_with_code = store.upsert_entry(
        &mut session,
        upsert(serde_json::json!({
            "id": "note", "kind": "sensitive-note", "label": "Note",
            "totp": "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
        })),
    );
    assert!(
        matches!(note_with_code, Err(LibraryError::Validation(ref m)) if m.contains("Only logins")),
        "{note_with_code:?}"
    );

    let missing_kind = store.upsert_entry(
        &mut session,
        upsert(serde_json::json!({ "id": "new", "label": "New" })),
    );
    assert!(
        matches!(missing_kind, Err(LibraryError::Validation(ref m)) if m.contains("kind")),
        "{missing_kind:?}"
    );
}

#[test]
fn developer_secrets_keep_their_value_on_edit_and_stay_out_of_login_features() {
    let dir = TempDir::new().unwrap();
    let store = CredentialStore::with_test_kdf(dir.path());
    let (_, mut session) = store
        .init_vault("synthetic master passphrase", fast_kdf())
        .unwrap();
    let upsert =
        |value: serde_json::Value| -> EntryUpsert { serde_json::from_value(value).unwrap() };
    store
        .upsert_entry_with_binding(
            &mut session,
            upsert(serde_json::json!({
                "id": "gh", "kind": "api-token", "label": "GitHub CI",
                "username": "ci-bot", "secret": "ghp_synthetic_token",
                "loginUrl": "https://github.com/settings/tokens",
            })),
            Some(("page-1", false)),
        )
        .unwrap();
    let renamed = store
        .upsert_entry(
            &mut session,
            upsert(serde_json::json!({ "id": "gh", "label": "GitHub deploy" })),
        )
        .unwrap();
    assert_eq!(renamed.secret.as_deref(), Some("ghp_synthetic_token"));
    assert_eq!(renamed.password, None);

    let with_code = store.upsert_entry(
        &mut session,
        upsert(serde_json::json!({ "id": "gh", "totp": "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" })),
    );
    assert!(with_code.is_err(), "{with_code:?}");
    let emptied = store.upsert_entry(
        &mut session,
        upsert(serde_json::json!({ "id": "gh", "secret": null })),
    );
    assert!(emptied.is_err(), "{emptied:?}");

    let counts = store.public_page_counts().unwrap();
    assert_eq!(counts["page-1"].login_count, 0);
    assert_eq!(counts["page-1"].secret_count, 1);
    let entries = store.list_entries(&mut session).unwrap();
    assert!(password_health(&entries).is_empty());
    assert!(
        store
            .entries_for_origin(&mut session, "https://github.com")
            .unwrap()
            .is_empty()
    );
}

#[cfg(unix)]
#[test]
fn vault_write_limits_and_io_failure_preserve_existing_commit() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new().unwrap();
    let store = CredentialStore::with_test_kdf(dir.path());
    let (_, mut session) = store
        .init_vault("synthetic master passphrase", fast_kdf())
        .unwrap();
    let entry = test_entry("existing", EntryKind::Login);
    store.upsert_entry(&mut session, entry.clone()).unwrap();
    let before = fs::read(store.vault_path()).unwrap();
    let mut large = entry.clone();
    large.secure_note = Some("x".repeat(MAX_VAULT_FILE_BYTES));
    let err = store.upsert_entry(&mut session, large).unwrap_err();
    assert!(err.to_string().contains("maximum allowed size"), "{err}");
    assert_eq!(fs::read(store.vault_path()).unwrap(), before);
    fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o500)).unwrap();
    let result = store.upsert_entry_with_binding(&mut session, entry, Some(("page", true)));
    fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
    assert!(matches!(result, Err(LibraryError::Io(_))));
    assert_eq!(fs::read(store.vault_path()).unwrap(), before);
}

#[test]
fn a_screen_lock_or_sleep_discards_the_unlocked_key() {
    let dir = TempDir::new().unwrap();
    let session_monitor = Arc::new(crate::presence::ControlledSessionMonitor::default());
    let store =
        CredentialStore::with_test_kdf(dir.path()).with_session_monitor(session_monitor.clone());
    let pass = "synthetic master passphrase";
    let (_, mut session) = store.init_vault(pass, fast_kdf()).unwrap();
    assert!(!session.is_locked());

    session_monitor.set_inactive(true);
    assert!(session.is_locked());
    let refused = store.list_entries(&mut session);
    assert!(matches!(refused, Err(LibraryError::Validation(_))));

    session_monitor.set_inactive(false);
    let mut session = store.unlock_with_passphrase(pass, None).unwrap();
    assert!(!session.is_locked());
    session_monitor.sleep_and_wake();
    assert!(session.is_locked());

    let mut session = store.unlock_with_passphrase(pass, None).unwrap();
    assert!(!session.is_locked());
    assert!(store.list_entries(&mut session).unwrap().is_empty());
}

#[test]
fn unlock_repairs_a_summary_when_the_vault_commit_outlives_it() {
    let dir = TempDir::new().unwrap();
    let store = CredentialStore::with_test_kdf(dir.path());
    let pass = "synthetic master passphrase";
    let (_, mut session) = store.init_vault(pass, fast_kdf()).unwrap();
    let path = store.vault_page_links_path();
    fs::create_dir(&path).unwrap();
    store
        .upsert_entry_with_binding(
            &mut session,
            test_entry("example-login", EntryKind::Login),
            Some(("page", true)),
        )
        .unwrap();
    assert!(store.public_page_entries().unwrap().is_empty());
    let vault = fs::read(store.vault_path()).unwrap();
    fs::remove_dir(path).unwrap();
    store.unlock_with_passphrase(pass, None).unwrap();
    assert_eq!(
        store.public_page_entries().unwrap()["page"][0].entry_id,
        "example-login"
    );
    assert_eq!(fs::read(store.vault_path()).unwrap(), vault);
}

#[test]
fn verified_restore_uses_the_matching_sqlite_backup_and_preserves_a_working_vault_on_error() {
    use crate::storage::Library;
    use serde_json::json;
    let dir = TempDir::new().unwrap();
    let clean = TempDir::new().unwrap();
    let pass = "synthetic master passphrase";
    let source = CredentialStore::with_test_kdf(dir.path());
    let target = CredentialStore::with_test_kdf(clean.path());
    let (_, mut session) = source.init_vault(pass, fast_kdf()).unwrap();
    let library = Library::open(
        &dir.path().join("pages.db"),
        Some(
            crate::document::LibraryDocument::parse(json!({
                "schemaVersion": 1, "workspaces": [{"id": "default", "name": "Library"}],
                "groups": [], "tabs": [{
                    "libraryId": "page-1", "title": "Example", "url": "https://example.test/",
                    "workspaceId": "default", "groupId": -1, "category": "Inbox",
                    "tags": [], "notesMarkdown": "Plain note from the SQLite backup"
                }]
            }))
            .unwrap(),
        ),
        None,
    )
    .unwrap();
    for (id, kind) in [
        ("test-login", EntryKind::Login),
        ("test-note", EntryKind::SensitiveNote),
    ] {
        source
            .upsert_entry_with_binding(&mut session, test_entry(id, kind), Some(("page-1", false)))
            .unwrap();
    }
    let settings = source.load_or_create_settings().unwrap();
    let sqlite_backup = library
        .create_rotated_backup(
            &dir.path().join("backups"),
            1,
            Some(&settings.library_instance_id),
        )
        .unwrap();
    let restored_db = clean.path().join("pages.db");
    fs::copy(sqlite_backup, &restored_db).unwrap();
    let mut restored = Library::open(&restored_db, None, None).unwrap();
    assert_eq!(
        restored.read().unwrap().data.tabs[0]
            .notes_markdown
            .as_deref()
            .unwrap(),
        "Plain note from the SQLite backup"
    );
    let sqlite = VaultRestoreLibrary::read(&restored_db).unwrap();
    let encrypted = dir.path().join("vault.backup");
    source.export_encrypted_backup(&encrypted).unwrap();

    target
        .restore_encrypted_backup(&encrypted, pass, Some(&sqlite), false, false)
        .unwrap();
    let counts = target.public_page_counts().unwrap();
    assert_eq!(counts["page-1"].login_count, 1);
    assert!(counts["page-1"].has_sensitive_note);
    let mut old_session = target.unlock_with_passphrase(pass, None).unwrap();
    let original = fs::read(target.vault_path()).unwrap();
    let wrong = VaultRestoreLibrary {
        backup_identity: Some("different-library".into()),
        page_ids: sqlite.page_ids.clone(),
    };
    let corrupt = dir.path().join("corrupt.vault");
    let mut file = source.read_vault_file().unwrap();
    file.entries[0].ciphertext = "AAAA".into();
    fs::write(&corrupt, serde_json::to_vec(&file).unwrap()).unwrap();
    for (path, key, library, replace) in [
        (&encrypted, pass, &sqlite, false),
        (&encrypted, "wrong passphrase", &sqlite, true),
        (&encrypted, pass, &wrong, true),
        (&corrupt, pass, &sqlite, true),
    ] {
        assert!(
            target
                .restore_encrypted_backup(path, key, Some(library), replace, false)
                .is_err()
        );
        assert_eq!(fs::read(target.vault_path()).unwrap(), original);
    }
    target
        .restore_encrypted_backup(&encrypted, pass, Some(&sqlite), true, false)
        .unwrap();
    assert!(target.list_entries(&mut old_session).is_err());
    assert!(old_session.is_locked());

    let migrated = clean.path().join("migrated.backup");
    target.export_encrypted_backup(&migrated).unwrap();
    assert!(
        target
            .restore_encrypted_backup(&migrated, pass, Some(&sqlite), true, false)
            .is_err()
    );
    let migrated_settings = target.load_or_create_settings().unwrap();
    let migrated_db = restored
        .create_rotated_backup(
            &clean.path().join("backups"),
            1,
            Some(&migrated_settings.library_instance_id),
        )
        .unwrap();
    let migrated_sqlite = VaultRestoreLibrary::read(&migrated_db).unwrap();
    target
        .restore_encrypted_backup(&migrated, pass, Some(&migrated_sqlite), true, false)
        .unwrap();
    let counts = target.public_page_counts().unwrap();
    assert_eq!(counts["page-1"].login_count, 1);
    assert!(counts["page-1"].has_sensitive_note);
}

#[test]
fn idle_session_discards_the_key_without_another_request() {
    let dir = TempDir::new().unwrap();
    let store = CredentialStore::with_test_kdf(dir.path());
    let (_, session) = store
        .init_vault("synthetic passphrase", fast_kdf())
        .unwrap();
    session.secrets.lock().unwrap().idle_timeout = Duration::from_millis(30);
    let deadline = Instant::now() + Duration::from_secs(3);
    while session.secrets.lock().unwrap().root_key.is_some() {
        assert!(Instant::now() < deadline, "idle session retained its key");
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[test]
fn qr_svg_path_draws_finder_pattern_inside_quiet_zone() {
    let uri = totp_otpauth_uri("JBSWY3DPEHPK3PXP", "LocalVault");
    let (size, path) = qr_svg_path(&uri).expect("qr");
    assert!(size >= 21 + 8);
    assert!(path.starts_with("M4 4h1v1h-1z"));
    assert!(!path.contains("M0 ") && !path.contains("M3 "));
}

#[test]
fn rfc6238_appendix_b_totp_test_vectors() {
    // Official RFC 6238 Appendix B test secrets & vectors (8 digits, 30s period).
    let secret_sha1 = b"12345678901234567890";
    let secret_sha256 = b"12345678901234567890123456789012";
    let secret_sha512 = b"1234567890123456789012345678901234567890123456789012345678901234";

    assert_eq!(
        totp_code_at(secret_sha1, 59, 30, 8, TotpAlgorithm::Sha1).unwrap(),
        "94287082"
    );
    assert_eq!(
        totp_code_at(secret_sha256, 59, 30, 8, TotpAlgorithm::Sha256).unwrap(),
        "46119246"
    );
    assert_eq!(
        totp_code_at(secret_sha512, 59, 30, 8, TotpAlgorithm::Sha512).unwrap(),
        "90693936"
    );
    assert_eq!(
        totp_code_at(secret_sha1, 1_111_111_109, 30, 8, TotpAlgorithm::Sha1).unwrap(),
        "07081804"
    );
    assert_eq!(
        totp_code_at(secret_sha1, 1_234_567_890, 30, 8, TotpAlgorithm::Sha1).unwrap(),
        "89005924"
    );
}

#[test]
fn exact_https_origin_policy_rejects_http_wildcards_and_subdomains() {
    assert_eq!(
        normalize_https_origin("https://Login.Example.TEST:443/auth").unwrap(),
        "https://login.example.test"
    );
    assert_eq!(
        normalize_https_origin("https://login.example.test:8443/auth").unwrap(),
        "https://login.example.test:8443"
    );
    assert!(normalize_https_origin("http://login.example.test").is_err());
    assert!(normalize_https_origin("https://*.example.test").is_err());
    assert!(normalize_https_origin("https://user:pass@login.example.test").is_err());

    let approved = vec!["https://login.example.test".to_string()];
    assert!(origin_matches_approved(
        "https://login.example.test/sign-in",
        &approved
    ));
    assert!(!origin_matches_approved(
        "http://login.example.test/sign-in",
        &approved
    ));
    assert!(!origin_matches_approved(
        "https://sub.login.example.test/sign-in",
        &approved
    ));
    assert!(!origin_matches_approved(
        "https://login.example.test:8443/sign-in",
        &approved
    ));
}

#[test]
fn generator_enforces_144_bit_default_and_constraints() {
    let default_pw = generate_secret(&GeneratorPolicy::default()).unwrap();
    assert_eq!(default_pw.value.len(), 24);
    assert_eq!(default_pw.entropy_bits, 144.0);
    assert!(!default_pw.below_recommended_floor);

    let constrained = generate_secret(&GeneratorPolicy {
        mode: GeneratorMode::Random,
        length: 16,
        require_upper: true,
        require_lower: true,
        require_digit: true,
        require_symbol: true,
        words: 6,
    })
    .unwrap();
    assert_eq!(constrained.value.len(), 16);
    assert!(constrained.below_recommended_floor);
    assert!(constrained.warning.is_some());
    assert!(constrained.value.bytes().any(|b| b.is_ascii_uppercase()));
    assert!(constrained.value.bytes().any(|b| b.is_ascii_lowercase()));
    assert!(constrained.value.bytes().any(|b| b.is_ascii_digit()));
    assert!(constrained.value.bytes().any(|b| b == b'-' || b == b'_'));

    let phrase = generate_secret(&GeneratorPolicy {
        mode: GeneratorMode::Passphrase,
        words: 6,
        ..GeneratorPolicy::default()
    })
    .unwrap();
    assert_eq!(phrase.value.split('-').count(), 6);
}

#[test]
fn vault_encrypts_at_rest_supports_recovery_totp_replay_and_backup_restore() {
    let dir = TempDir::new().unwrap();
    let store = CredentialStore::with_test_kdf(dir.path());
    let (recovery_key, mut session) = store
        .init_vault("correct-horse-local-pass", fast_kdf())
        .unwrap();

    let created = store
        .upsert_entry(
            &mut session,
            CredentialEntry {
                id: String::new(),
                kind: EntryKind::Login,
                label: "Acme Prod Admin".into(),
                username: Some("ops-admin@acme.example".into()),
                password: Some("canary-vault-secret-991".into()),
                pending_password: None,
                previous_passwords: Vec::new(),
                login_url: Some("https://login.acme.example/auth".into()),
                approved_origins: vec![],
                match_path_prefix: None,
                tenant_hint: Some("prod-us".into()),
                secure_note: Some("canary-sensitive-note-772".into()),
                totp: None,
                secret: None,
                created_at: String::new(),
                updated_at: String::new(),
            },
        )
        .unwrap();
    store
        .bind_entry_to_page(&mut session, "page-1", &created.id, true)
        .unwrap();

    // Raw vault file on disk must NEVER contain plaintext secrets or usernames.
    let disk_raw = fs::read_to_string(store.vault_path()).unwrap();
    assert!(!disk_raw.contains("canary-vault-secret-991"));
    assert!(!disk_raw.contains("canary-sensitive-note-772"));
    assert!(!disk_raw.contains("ops-admin@acme.example"));
    assert!(!disk_raw.contains("Acme Prod Admin"));

    // Public counts are available even without an unlocked session.
    let counts = store.public_page_counts().unwrap();
    assert_eq!(counts["page-1"].login_count, 1);

    // Non-secret page card summary is available device-locally without exposing secrets.
    let page_entries = store.public_page_entries().unwrap();
    assert_eq!(page_entries["page-1"].len(), 1);
    assert_eq!(page_entries["page-1"][0].label, "Acme Prod Admin");
    let page_links_raw = fs::read_to_string(store.vault_page_links_path()).unwrap();
    assert!(!page_links_raw.contains("canary-vault-secret-991"));
    assert!(!page_links_raw.contains("canary-sensitive-note-772"));
    assert!(!page_links_raw.contains("ops-admin@acme.example"));

    // Optional virtual path prefix matching enforces boundary segments.
    assert!(path_matches_prefix(
        "https://portal.acme.example/hr/login",
        Some("/hr")
    ));
    assert!(path_matches_prefix(
        "https://portal.acme.example/hr",
        Some("/hr/")
    ));
    assert!(!path_matches_prefix(
        "https://portal.acme.example/hr-other/login",
        Some("/hr")
    ));

    // Enable TOTP, test valid code, replay rejection, wrong code, and recovery unlock.
    let totp_secret = generate_totp_secret_b32().unwrap();
    let raw_secret = BASE32_NOPAD.decode(totp_secret.as_bytes()).unwrap();
    let t0 = 1_700_000_010u64;
    let code0 = totp_code_at(&raw_secret, t0, 30, 6, TotpAlgorithm::Sha1).unwrap();
    store
        .enable_totp(&mut session, &totp_secret, &code0, t0)
        .unwrap();
    session.lock();
    assert!(session.is_locked());

    // Reusing the enrollment step fails (replay protection).
    assert!(
        store
            .unlock_with_passphrase_at("correct-horse-local-pass", Some(&code0), t0)
            .is_err()
    );

    // Next 30s step unlocks cleanly.
    let t1 = t0 + 30;
    let code1 = totp_code_at(&raw_secret, t1, 30, 6, TotpAlgorithm::Sha1).unwrap();
    let mut unlocked = store
        .unlock_with_passphrase_at("correct-horse-local-pass", Some(&code1), t1)
        .unwrap();
    let matches = store
        .entries_for_origin(&mut unlocked, "https://login.acme.example/sign-in")
        .unwrap();
    assert_eq!(matches.len(), 1);
    assert_eq!(
        matches[0].password.as_deref(),
        Some("canary-vault-secret-991")
    );

    // Touch ID approval stands in for the code only after opt-in and the passphrase.
    let approved = || Ok(());
    assert!(
        store
            .unlock_with_passphrase_and_presence("correct-horse-local-pass", approved)
            .is_err()
    );
    assert!(
        store
            .enable_user_presence_unlock(&mut unlocked, || {
                Err(LibraryError::Validation("cancelled".into()))
            })
            .is_err()
    );
    assert!(!store.has_user_presence_unlock().unwrap());
    store
        .enable_user_presence_unlock(&mut unlocked, approved)
        .unwrap();
    assert!(store.has_user_presence_unlock().unwrap());
    let prompted = std::cell::Cell::new(false);
    assert!(
        store
            .unlock_with_passphrase_and_presence("wrong-pass", || {
                prompted.set(true);
                Ok(())
            })
            .is_err()
    );
    assert!(!prompted.get());
    assert!(
        store
            .unlock_with_passphrase_and_presence("correct-horse-local-pass", || {
                Err(LibraryError::Validation("cancelled".into()))
            })
            .is_err()
    );
    let mut presence_session = store
        .unlock_with_passphrase_and_presence("correct-horse-local-pass", approved)
        .unwrap();
    assert!(!presence_session.is_locked());
    store.disable_user_presence_unlock(&mut unlocked).unwrap();
    assert!(!store.has_user_presence_unlock().unwrap());

    // Export encrypted backup and restore into a clean directory.
    let backup_path = dir.path().join("tablibrary-backup.vault");
    store.export_encrypted_backup(&backup_path).unwrap();
    let clean_dir = TempDir::new().unwrap();
    let clean_store = CredentialStore::with_test_kdf(clean_dir.path());
    assert!(
        clean_store
            .restore_encrypted_backup(&backup_path, "wrong-passphrase", None, false, false)
            .is_err()
    );
    clean_store
        .restore_encrypted_backup(&backup_path, "correct-horse-local-pass", None, false, true)
        .unwrap();
    let mut recovered = clean_store.unlock_with_recovery_key(&recovery_key).unwrap();
    assert_eq!(clean_store.list_entries(&mut recovered).unwrap().len(), 1);
}

#[test]
fn touch_id_quick_unlock_needs_approval_and_expires_after_30_days() {
    let dir = TempDir::new().unwrap();
    let store = CredentialStore::with_test_kdf(dir.path());
    let pass = "correct-horse-local-pass";
    let (_, mut session) = store.init_vault(pass, fast_kdf()).unwrap();
    let approved = || Ok(());
    let cancelled = || Err(LibraryError::Validation("cancelled".into()));
    let t0 = 1_700_000_000u64;

    assert!(store.unlock_with_quick_unlock_at(approved, t0).is_err());
    store
        .enable_user_presence_unlock_at(&mut session, approved, t0)
        .unwrap();
    let raw = fs::read_to_string(store.vault_path()).unwrap();
    assert!(raw.contains("quickUnlock"));

    // The Keychain key is read only after approval.
    assert!(
        store
            .unlock_with_quick_unlock_at(cancelled, t0 + 60)
            .is_err()
    );
    let mut quick = store
        .unlock_with_quick_unlock_at(approved, t0 + 60)
        .unwrap();
    assert!(!quick.is_locked());

    // Editing the stored expiry breaks the envelope and clears quick unlock.
    let tampered = raw.replace(
        &format!("\"expiresEpoch\": {}", t0 + QUICK_UNLOCK_MAX_AGE_SECONDS),
        &format!(
            "\"expiresEpoch\": {}",
            t0 + 10 * QUICK_UNLOCK_MAX_AGE_SECONDS
        ),
    );
    assert_ne!(tampered, raw);
    fs::write(store.vault_path(), &tampered).unwrap();
    assert!(
        store
            .unlock_with_quick_unlock_at(approved, t0 + 60)
            .is_err()
    );
    assert!(
        !fs::read_to_string(store.vault_path())
            .unwrap()
            .contains("quickUnlock")
    );

    // A passphrase unlock renews the 30-day window; quick unlocks don't.
    let t1 = t0 + 86_400;
    store.unlock_with_passphrase_at(pass, None, t1).unwrap();
    let prompted = std::cell::Cell::new(false);
    let watch = || {
        prompted.set(true);
        Ok(())
    };
    assert!(
        store
            .unlock_with_quick_unlock_at(watch, t1 + QUICK_UNLOCK_MAX_AGE_SECONDS)
            .is_err()
    );
    assert!(!prompted.get());
    assert!(
        !fs::read_to_string(store.vault_path())
            .unwrap()
            .contains("quickUnlock")
    );

    // Turning it off removes the key and the envelope.
    store.unlock_with_passphrase_at(pass, None, t1).unwrap();
    store.disable_user_presence_unlock(&mut session).unwrap();
    assert!(
        store
            .unlock_with_quick_unlock_at(approved, t1 + 60)
            .is_err()
    );
    assert!(!store.has_user_presence_unlock().unwrap());
}

fn random_password() -> String {
    generate_secret(&GeneratorPolicy::default())
        .unwrap()
        .value
        .clone()
}

fn save_password(
    store: &CredentialStore,
    session: &mut VaultSession,
    password: Option<&str>,
) -> CredentialEntry {
    let changes: EntryUpsert = serde_json::from_value(serde_json::json!({
        "id": "login", "kind": "login", "label": "Login", "password": password
    }))
    .unwrap();
    store.upsert_entry(session, changes).unwrap()
}

fn previous(entry: &CredentialEntry) -> Vec<&str> {
    entry
        .previous_passwords
        .iter()
        .map(|p| p.password.as_str())
        .collect()
}

#[test]
fn replaced_passwords_are_kept_newest_first_without_repeats() {
    let dir = TempDir::new().unwrap();
    let store = CredentialStore::with_test_kdf(dir.path());
    let (_, mut session) = store
        .init_vault("synthetic master passphrase", fast_kdf())
        .unwrap();
    let (one, two) = (random_password(), random_password());
    assert!(previous(&save_password(&store, &mut session, Some(&one))).is_empty());
    assert!(previous(&save_password(&store, &mut session, Some(&one))).is_empty());
    assert_eq!(
        previous(&save_password(&store, &mut session, Some(&two))),
        [&one]
    );
    // Going back to an earlier password swaps the two.
    assert_eq!(
        previous(&save_password(&store, &mut session, Some(&one))),
        [&two]
    );
    // Clearing a password keeps it; an edit that omits it changes nothing.
    assert_eq!(
        previous(&save_password(&store, &mut session, None)),
        [&one, &two]
    );
    let rename: EntryUpsert =
        serde_json::from_value(serde_json::json!({ "id": "login", "label": "Renamed" })).unwrap();
    assert_eq!(
        previous(&store.upsert_entry(&mut session, rename).unwrap()),
        [&one, &two]
    );
    // Only the newest are kept; the last password saved is the current one.
    let rotated: Vec<String> = (0..MAX_PREVIOUS_PASSWORDS + 2)
        .map(|_| random_password())
        .collect();
    for password in &rotated {
        save_password(&store, &mut session, Some(password));
    }
    let entries = store.list_entries(&mut session).unwrap();
    let kept: Vec<&str> = rotated.iter().rev().skip(1).map(String::as_str).collect();
    assert_eq!(previous(&entries[0]), kept[..MAX_PREVIOUS_PASSWORDS]);
    let disk = fs::read_to_string(store.vault_path()).unwrap();
    assert!(rotated.iter().all(|p| !disk.contains(p)));
}

#[test]
fn deleted_entries_restore_with_their_page_links() {
    let dir = TempDir::new().unwrap();
    let store = CredentialStore::with_test_kdf(dir.path());
    let pass = "synthetic master passphrase";
    let (_, mut session) = store.init_vault(pass, fast_kdf()).unwrap();
    let (old, new) = (random_password(), random_password());
    save_password(&store, &mut session, Some(&old));
    save_password(&store, &mut session, Some(&new));
    store
        .bind_entry_to_page(&mut session, "page-1", "login", true)
        .unwrap();
    let before = store.list_entries_and_bindings(&mut session).unwrap();

    let deleted_id = store.delete_entry(&mut session, "login").unwrap();
    assert!(store.list_entries(&mut session).unwrap().is_empty());
    assert!(store.list_bindings(&mut session).unwrap().is_empty());
    assert!(store.public_page_counts().unwrap().is_empty());
    let disk = fs::read_to_string(store.vault_path()).unwrap();
    assert!(
        ![old.as_str(), new.as_str(), "Login"]
            .iter()
            .any(|s| disk.contains(s))
    );

    // Changing the passphrase re-encrypts deleted entries too.
    store
        .change_passphrase(&mut session, "another master passphrase", fast_kdf())
        .unwrap();
    let mut session = store
        .unlock_with_passphrase("another master passphrase", None)
        .unwrap();
    store
        .restore_deleted_entry(&mut session, &deleted_id)
        .unwrap();
    assert_eq!(
        store.list_entries_and_bindings(&mut session).unwrap(),
        before
    );
    assert_eq!(store.public_page_counts().unwrap()["page-1"].login_count, 1);
    assert!(store.list_deleted_entries(&mut session).unwrap().is_empty());
    assert!(matches!(
        store.restore_deleted_entry(&mut session, &deleted_id),
        Err(LibraryError::NotFound(_))
    ));
}

#[test]
fn restoring_never_replaces_an_entry_or_preferred_login_added_since() {
    let dir = TempDir::new().unwrap();
    let store = CredentialStore::with_test_kdf(dir.path());
    let (_, mut session) = store
        .init_vault("synthetic master passphrase", fast_kdf())
        .unwrap();
    let (first, second) = (random_password(), random_password());
    for password in [&first, &second] {
        save_password(&store, &mut session, Some(password));
        store
            .bind_entry_to_page(&mut session, "page-1", "login", true)
            .unwrap();
        if password == &first {
            store.delete_entry(&mut session, "login").unwrap();
        }
    }
    let deleted_id = store.list_deleted_entries(&mut session).unwrap()[0]
        .id
        .clone();
    let restored = store
        .restore_deleted_entry(&mut session, &deleted_id)
        .unwrap();
    assert_ne!(restored.id, "login");
    let (entries, bindings) = store.list_entries_and_bindings(&mut session).unwrap();
    assert_eq!(
        entries
            .iter()
            .map(|e| e.password.as_deref().unwrap())
            .collect::<Vec<_>>(),
        [&second, &first]
    );
    assert_eq!(
        bindings
            .iter()
            .map(|b| (b.entry_id.as_str(), b.preferred))
            .collect::<Vec<_>>(),
        [("login", true), (restored.id.as_str(), false)]
    );
}

#[test]
fn deleted_entries_are_erased_after_thirty_days_or_on_request() {
    let dir = TempDir::new().unwrap();
    let store = CredentialStore::with_test_kdf(dir.path());
    let pass = "synthetic master passphrase";
    let (_, mut session) = store.init_vault(pass, fast_kdf()).unwrap();
    for id in ["expired", "recent", "purged"] {
        store
            .upsert_entry(&mut session, test_entry(id, EntryKind::Login))
            .unwrap();
    }
    let now = now_unix_seconds();
    let expired = store
        .delete_entry_at(&mut session, "expired", now - DELETED_RETENTION_SECONDS)
        .unwrap();
    assert!(store.list_deleted_entries(&mut session).unwrap().is_empty());
    assert!(store.restore_deleted_entry(&mut session, &expired).is_err());
    assert_eq!(store.read_vault_file().unwrap().deleted.len(), 1);
    let mut session = store.unlock_with_passphrase(pass, None).unwrap();
    assert!(store.read_vault_file().unwrap().deleted.is_empty());

    store.delete_entry(&mut session, "recent").unwrap();
    let purged = store.delete_entry(&mut session, "purged").unwrap();
    store.purge_deleted_entry(&mut session, &purged).unwrap();
    assert!(store.purge_deleted_entry(&mut session, &purged).is_err());
    let left = store.list_deleted_entries(&mut session).unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].entry.id, "recent");
}

#[test]
fn a_backup_carries_deleted_entries_without_blocking_its_restore() {
    let dir = TempDir::new().unwrap();
    let clean = TempDir::new().unwrap();
    let pass = "synthetic master passphrase";
    let source = CredentialStore::with_test_kdf(dir.path());
    let target = CredentialStore::with_test_kdf(clean.path());
    let (_, mut session) = source.init_vault(pass, fast_kdf()).unwrap();
    for page in ["kept-page", "gone-page"] {
        source
            .upsert_entry_with_binding(
                &mut session,
                test_entry("login", EntryKind::Login),
                Some((page, false)),
            )
            .unwrap();
    }
    source.delete_entry(&mut session, "login").unwrap();
    let backup = dir.path().join("vault.backup");
    source.export_encrypted_backup(&backup).unwrap();
    let library = VaultRestoreLibrary {
        backup_identity: Some(
            source
                .load_or_create_settings()
                .unwrap()
                .library_instance_id,
        ),
        page_ids: ["kept-page".to_string()].into(),
    };
    for (library, links) in [(Some(&library), 1), (None, 0)] {
        target
            .restore_encrypted_backup(&backup, pass, library, true, false)
            .unwrap();
        let mut session = target.unlock_with_passphrase(pass, None).unwrap();
        let deleted = target.list_deleted_entries(&mut session).unwrap();
        target
            .restore_deleted_entry(&mut session, &deleted[0].id)
            .unwrap();
        assert_eq!(target.list_bindings(&mut session).unwrap().len(), links);
        assert_eq!(
            target
                .public_page_counts()
                .unwrap()
                .contains_key("kept-page"),
            links == 1
        );
    }
}

#[test]
fn rotated_backups_keep_distinct_versions_and_restore() {
    let dir = TempDir::new().unwrap();
    let clean = TempDir::new().unwrap();
    let store = CredentialStore::with_test_kdf(dir.path());
    assert!(store.back_up_vault_if_due(2).unwrap().is_none());
    assert_eq!(store.vault_backup_summary().unwrap().last_epoch, None);

    let pass = "synthetic master passphrase";
    let (_, mut session) = store.init_vault(pass, fast_kdf()).unwrap();
    let first = store.back_up_vault_if_due(2).unwrap().unwrap();
    let make_old = |path: &Path| {
        fs::OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(86_400))
            .unwrap();
    };

    // An unchanged vault refreshes the date of its backup instead of copying.
    make_old(&first);
    let stale = store.vault_backup_summary().unwrap().last_epoch.unwrap();
    assert_eq!(store.back_up_vault_if_due(2).unwrap(), Some(first.clone()));
    let summary = store.vault_backup_summary().unwrap();
    assert_eq!(summary.count, 1);
    assert!(summary.last_epoch.unwrap() > stale);

    // A changed vault waits a day for its automatic backup, not for a manual one.
    let save = |session: &mut VaultSession, id: &str| {
        // Backup names carry milliseconds, and a fast disk can make two in one.
        std::thread::sleep(Duration::from_millis(2));
        store
            .upsert_entry(session, test_entry(id, EntryKind::Login))
            .unwrap();
    };
    save(&mut session, "one");
    assert!(store.back_up_vault_if_due(2).unwrap().is_none());
    let second = store.create_rotated_vault_backup(2).unwrap();
    save(&mut session, "two");
    make_old(&second);
    let third = store.back_up_vault_if_due(2).unwrap().unwrap();
    assert!(!first.exists() && second.exists() && third.exists());
    assert_eq!(store.vault_backup_summary().unwrap().count, 2);

    // A vault that cannot be read never replaces good backups.
    fs::write(store.vault_path(), "damaged").unwrap();
    assert!(store.create_rotated_vault_backup(1).is_err());
    assert!(second.exists() && third.exists());

    let target = CredentialStore::with_test_kdf(clean.path());
    target
        .restore_encrypted_backup(&third, pass, None, false, false)
        .unwrap();
    let mut session = target.unlock_with_passphrase(pass, None).unwrap();
    assert_eq!(target.list_entries(&mut session).unwrap().len(), 2);
}

#[test]
fn a_deleted_secure_note_does_not_restore_over_a_newer_one() {
    let dir = TempDir::new().unwrap();
    let store = CredentialStore::with_test_kdf(dir.path());
    let (_, mut session) = store
        .init_vault("synthetic master passphrase", fast_kdf())
        .unwrap();
    let mut deleted = Vec::new();
    for id in ["older", "newer"] {
        store
            .upsert_entry_with_binding(
                &mut session,
                test_entry(id, EntryKind::SensitiveNote),
                Some(("page-1", false)),
            )
            .unwrap();
        if id == "older" {
            deleted.push(store.delete_entry(&mut session, id).unwrap());
        }
    }
    assert!(matches!(
        store.restore_deleted_entry(&mut session, &deleted[0]),
        Err(LibraryError::Conflict(_))
    ));
    store.delete_entry(&mut session, "newer").unwrap();
    store
        .restore_deleted_entry(&mut session, &deleted[0])
        .unwrap();
    assert_eq!(store.list_entries(&mut session).unwrap()[0].id, "older");
}
