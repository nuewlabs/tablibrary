// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

#[path = "../build/version.rs"]
#[allow(dead_code)]
mod version;

use serde_json::Value;
use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};
use tablibrary::extension::stage_extension;
use tempfile::TempDir;

fn git(repo: &Path, args: &[&str]) {
    let status = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["-c", "user.name=Test", "-c", "user.email=test@example.com"])
        .args(["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
        .args(args)
        .stdout(Stdio::null())
        .status()
        .unwrap();
    assert!(status.success(), "git {args:?}");
}

fn merge(repo: &Path, titles: &[&str]) {
    for title in titles {
        git(repo, &["commit", "--quiet", "--allow-empty", "-m", title]);
    }
}

fn set_extension_version(repo: &Path, version: &str, title: &str) {
    let manifest = repo.join(version::EXTENSION_MANIFEST);
    fs::create_dir_all(manifest.parent().unwrap()).unwrap();
    fs::write(
        manifest,
        format!("{{\n  \"manifest_version\": 3,\n  \"version\": \"{version}\"\n}}\n"),
    )
    .unwrap();
    git(repo, &["add", "."]);
    merge(repo, &[title]);
}

/// A repository released as app 0.3.1 with extension 2.1.1.
fn released_repo() -> TempDir {
    let repo = TempDir::new().unwrap();
    git(repo.path(), &["init", "--quiet", "-b", "main"]);
    set_extension_version(repo.path(), "2.1.1", "chore: start");
    git(repo.path(), &["tag", "v0.3.1"]);
    repo
}

fn app(repo: &TempDir) -> String {
    version::app(repo.path()).unwrap().to_string()
}

fn release(repo: &TempDir) -> String {
    version::release(repo.path()).unwrap().to_string()
}

fn extension(repo: &TempDir) -> String {
    version::extension(repo.path()).unwrap().to_string()
}

#[test]
fn builds_count_up_to_a_release_that_raises_the_minor_once() {
    let repo = released_repo();
    assert_eq!(
        (app(&repo), release(&repo)),
        ("0.3.1".into(), "0.3.1".into())
    );

    // Without a feature, the release is the build that was tested.
    merge(repo.path(), &["fix: keep the lock timer", "docs: tidy"]);
    assert_eq!(
        (app(&repo), release(&repo)),
        ("0.3.3".into(), "0.3.3".into())
    );

    merge(
        repo.path(),
        &[
            "feat: add search",
            "fix: sort results",
            "feat(vault): export",
        ],
    );
    assert_eq!(
        (app(&repo), release(&repo)),
        ("0.3.6".into(), "0.4.0".into())
    );

    git(repo.path(), &["tag", "v0.4.0"]);
    assert_eq!(
        (app(&repo), release(&repo)),
        ("0.4.0".into(), "0.4.0".into())
    );
    merge(repo.path(), &["feat: import bookmarks"]);
    assert_eq!(
        (app(&repo), release(&repo)),
        ("0.4.1".into(), "0.5.0".into())
    );
}

#[test]
fn each_feature_raises_the_extension_minor_and_other_merges_the_patch() {
    let repo = released_repo();

    merge(repo.path(), &["fix: keep the lock timer", "docs: tidy"]);
    assert_eq!(extension(&repo), "2.1.3");

    merge(repo.path(), &["feat(vault): export logins"]);
    assert_eq!(extension(&repo), "2.2.0");

    merge(repo.path(), &["Untyped title", "build(deps): bump url"]);
    assert_eq!(extension(&repo), "2.2.2");
}

#[test]
fn a_major_app_release_restarts_only_the_app_version() {
    let repo = released_repo();
    merge(repo.path(), &["feat: add search"]);
    git(repo.path(), &["tag", "v1.0.0"]);
    assert_eq!(app(&repo), "1.0.0");

    merge(repo.path(), &["fix: sort results"]);
    assert_eq!(
        (app(&repo), extension(&repo)),
        ("1.0.1".into(), "2.2.1".into())
    );
}

#[test]
fn a_major_extension_version_applies_from_the_merge_that_sets_it() {
    let repo = released_repo();
    merge(repo.path(), &["feat: add search"]);
    set_extension_version(repo.path(), "3.0.0", "feat: rebuild the popup");
    assert_eq!(
        (app(&repo), extension(&repo)),
        ("0.3.3".into(), "3.0.0".into())
    );

    merge(repo.path(), &["fix: sort results"]);
    assert_eq!(extension(&repo), "3.0.1");
}

#[test]
fn release_tags_must_be_the_next_release_or_the_next_major() {
    let repo = released_repo();
    merge(repo.path(), &["feat: add search", "fix: sort results"]);
    let check = |tag: &str| version::check_release(repo.path(), tag);

    // The release workflow runs after the tag exists, so it must not count
    // itself as the previous release.
    git(repo.path(), &["tag", "v0.4.0"]);
    assert_eq!(check("v0.4.0"), Ok(()));
    assert_eq!(check("v1.0.0"), Ok(()));
    for tag in [
        "v0.3.2", "v0.3.3", "v0.4.1", "v0.5.0", "v1.0.1", "v2.0.0", "v0.4", "0.4.0",
    ] {
        assert!(check(tag).is_err(), "{tag}");
    }
}

#[test]
fn versions_need_the_full_history_and_a_release_tag() {
    let repo = released_repo();
    merge(repo.path(), &["fix: keep the lock timer"]);

    let clone = TempDir::new().unwrap();
    let source = format!("file://{}", repo.path().display()).replace('\\', "/");
    git(
        clone.path(),
        &["clone", "--quiet", "--depth=1", &source, "."],
    );
    assert!(version::app(clone.path()).unwrap_err().contains("shallow"));
    assert!(version::extension(clone.path()).is_err());

    git(repo.path(), &["tag", "-d", "v0.3.1"]);
    assert!(
        version::app(repo.path())
            .unwrap_err()
            .contains("no v* release tag")
    );

    // A source archive unpacked inside another repository must not use that
    // repository's history.
    let nested = repo.path().join("apps");
    assert!(version::app(&nested).is_err());
}

#[test]
fn change_titles_need_a_known_type_and_a_summary() {
    for (title, expected) in [
        ("feat: add CSV export", Some("feat")),
        ("fix(vault): keep the lock timer", Some("fix")),
        ("build(deps): bump url from 2.5 to 2.6", Some("build")),
        ("vault: approved CSV export", None),
        ("feature: add CSV export", None),
        ("Feat: add CSV export", None),
        ("feat!: drop schema v1", None),
        ("feat(): add CSV export", None),
        ("feat:add CSV export", None),
        ("feat: ", None),
        ("Revert \"feat: add CSV export\"", None),
    ] {
        assert_eq!(version::change_type(title), expected, "{title}");
    }
}

#[test]
fn builds_carry_the_versions_computed_for_this_checkout() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_tablibrary"))
        .arg("--version")
        .output()
        .unwrap();
    let expected = version::app(root).map_or("0.0.0".into(), |version| version.to_string());
    assert_eq!(
        String::from_utf8(output.stdout).unwrap().trim(),
        format!("tablibrary {expected}")
    );

    let dir = TempDir::new().unwrap();
    stage_extension(dir.path(), 8765).unwrap();
    let manifest: Value =
        serde_json::from_str(&fs::read_to_string(dir.path().join("manifest.json")).unwrap())
            .unwrap();
    if let Ok(expected) = version::extension(root) {
        assert_eq!(manifest["version"], expected.to_string());
    }
}

#[cfg(windows)]
#[test]
fn windows_reads_the_app_version_from_the_executable() {
    let output = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-Command",
            "$v = (Get-Item -LiteralPath $env:TABLIBRARY_EXE).VersionInfo; \
             \"$($v.FileVersionRaw) $($v.ProductVersionRaw) $($v.FileVersion) $($v.ProductVersion)\"",
        ])
        .env("TABLIBRARY_EXE", env!("CARGO_BIN_EXE_tablibrary"))
        .output()
        .unwrap();
    let app = tablibrary::VERSION;
    assert_eq!(
        String::from_utf8(output.stdout).unwrap().trim(),
        format!("{app}.0 {app}.0 {app} {app}")
    );
}
