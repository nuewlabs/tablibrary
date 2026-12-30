// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only
//! Computes the app and extension versions from the changes merged to `main`.
//!
//! Every merge is one commit titled by its pull request. Between releases each
//! commit raises the app's patch, and the next release raises the minor once if
//! any of them is a `feat`. The extension has no release tags, so each `feat`
//! raises its minor and any other title its patch. `build.rs` and
//! `ops/release/version.sh` share this file, so it uses only the standard
//! library.

use std::fmt;
use std::path::{Path, PathBuf};
use std::process::Command;

pub const EXTENSION_MANIFEST: &str = "apps/browser-extension/extension/manifest.json";

const CHANGE_TYPES: &[&str] = &[
    "feat", "fix", "build", "chore", "ci", "docs", "perf", "refactor", "revert", "test",
];

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct Version {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
}

impl Version {
    pub fn parse(text: &str) -> Option<Self> {
        let mut parts = text.split('.').map(|part| part.parse().ok());
        let version = Self {
            major: parts.next()??,
            minor: parts.next()??,
            patch: parts.next()??,
        };
        (parts.next().is_none() && version.to_string() == text).then_some(version)
    }

    fn after(self, title: &str) -> Self {
        if change_type(title) == Some("feat") {
            self.next_minor()
        } else {
            Self {
                patch: self.patch + 1,
                ..self
            }
        }
    }

    fn next_minor(self) -> Self {
        Self {
            minor: self.minor + 1,
            patch: 0,
            ..self
        }
    }

    fn next_major(self) -> Self {
        Self {
            major: self.major + 1,
            minor: 0,
            patch: 0,
        }
    }
}

impl fmt::Display for Version {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)
    }
}

/// Reads the type from a `type: summary` or `type(scope): summary` title.
pub fn change_type(title: &str) -> Option<&str> {
    let (head, summary) = title.split_once(": ")?;
    let name = match head.split_once('(') {
        Some((name, scope)) => {
            let scope = scope.strip_suffix(')')?;
            if scope.trim().is_empty() || scope.contains(['(', ')']) {
                return None;
            }
            name
        }
        None => head,
    };
    (CHANGE_TYPES.contains(&name) && !summary.trim().is_empty()).then_some(name)
}

/// The version a build at `HEAD` carries: the latest release, with its patch
/// raised by every commit since. A tagged commit has its tag's version.
pub fn app(root: &Path) -> Result<Version, String> {
    let latest = latest_release(root)?;
    Ok(build_after(latest, &titles_since(root, latest)?))
}

/// The version to release `HEAD` as: the next minor when a feature merged since
/// the latest release, otherwise the version its build already carries.
pub fn release(root: &Path) -> Result<Version, String> {
    let latest = latest_release(root)?;
    Ok(release_after(latest, &titles_since(root, latest)?))
}

fn build_after(release: Version, titles: &[String]) -> Version {
    Version {
        patch: release.patch + titles.len() as u64,
        ..release
    }
}

fn release_after(previous: Version, titles: &[String]) -> Version {
    if titles
        .iter()
        .any(|title| change_type(title) == Some("feat"))
    {
        previous.next_minor()
    } else {
        build_after(previous, titles)
    }
}

/// The extension version at `HEAD`: the manifest's version plus the merges
/// since the commit that set it.
pub fn extension(root: &Path) -> Result<Version, String> {
    require_full_history(root)?;
    let manifest = std::fs::read_to_string(root.join(EXTENSION_MANIFEST))
        .map_err(|err| format!("could not read {EXTENSION_MANIFEST}: {err}"))?;
    let field = manifest_version_field(&manifest)?;
    let set_in = git(
        root,
        &[
            "log",
            "-1",
            "--first-parent",
            "--format=%H",
            &format!("-S{}", field.text),
            "--",
            EXTENSION_MANIFEST,
        ],
    )?;
    match set_in.trim() {
        // The version is still uncommitted, so no merge counts toward it yet.
        "" => Ok(field.version),
        commit => Ok(titles(root, commit)?
            .iter()
            .fold(field.version, |version, title| version.after(title))),
    }
}

/// Accepts a release tag only when it is the next release version or the next
/// major version.
pub fn check_release(root: &Path, tag: &str) -> Result<(), String> {
    require_full_history(root)?;
    let version = tag
        .strip_prefix('v')
        .and_then(Version::parse)
        .ok_or_else(|| format!("{tag} is not a vMAJOR.MINOR.PATCH tag"))?;
    let previous = releases(root)?
        .into_iter()
        .filter(|release| *release < version)
        .max()
        .ok_or_else(|| format!("no release comes before {tag}"))?;
    let expected = release_after(previous, &titles_since(root, previous)?);
    let major = expected.next_major();
    if version == expected || version == major {
        return Ok(());
    }
    Err(format!(
        "{tag} does not follow v{previous}: the merged changes give v{expected}, or v{major} for a major release"
    ))
}

pub fn stamp_manifest(manifest: &str, version: Version) -> Result<String, String> {
    let field = manifest_version_field(manifest)?;
    Ok(manifest.replacen(field.text, &format!("\"version\": \"{version}\""), 1))
}

/// Git files that change when a commit or tag can change a version.
pub fn history_paths(root: &Path) -> Vec<PathBuf> {
    git(
        root,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "logs/HEAD",
            "--git-path",
            "refs/tags",
            "--git-path",
            "packed-refs",
        ],
    )
    .unwrap_or_default()
    .lines()
    .map(PathBuf::from)
    .filter(|path| path.exists())
    .collect()
}

struct ManifestVersion<'a> {
    text: &'a str,
    version: Version,
}

fn manifest_version_field(manifest: &str) -> Result<ManifestVersion<'_>, String> {
    const PREFIX: &str = "\"version\": \"";
    let invalid = || format!("{EXTENSION_MANIFEST} needs a \"version\": \"x.y.z\" field");
    let start = manifest.find(PREFIX).ok_or_else(invalid)?;
    let value = &manifest[start + PREFIX.len()..];
    let length = value.find('"').ok_or_else(invalid)?;
    Ok(ManifestVersion {
        text: &manifest[start..start + PREFIX.len() + length + 1],
        version: Version::parse(&value[..length]).ok_or_else(invalid)?,
    })
}

fn require_full_history(root: &Path) -> Result<(), String> {
    let state = git(
        root,
        &["rev-parse", "--show-prefix", "--is-shallow-repository"],
    )?;
    match state.trim() {
        "false" => Ok(()),
        "true" => Err("this clone is shallow; run git fetch --unshallow --tags".into()),
        _ => Err("this folder is not the top of a TabLibrary checkout".into()),
    }
}

fn releases(root: &Path) -> Result<Vec<Version>, String> {
    Ok(git(root, &["tag", "--merged", "HEAD", "--list", "v*"])?
        .lines()
        .filter_map(|tag| Version::parse(tag.strip_prefix('v')?))
        .collect())
}

fn latest_release(root: &Path) -> Result<Version, String> {
    require_full_history(root)?;
    releases(root)?
        .into_iter()
        .max()
        .ok_or_else(|| "no v* release tag found; run git fetch --tags".into())
}

fn titles_since(root: &Path, release: Version) -> Result<Vec<String>, String> {
    titles(root, &format!("refs/tags/v{release}"))
}

fn titles(root: &Path, since: &str) -> Result<Vec<String>, String> {
    let range = format!("{since}..HEAD");
    let log = git(
        root,
        &[
            "log",
            "--first-parent",
            "--reverse",
            "--format=%s",
            &range,
            "--",
        ],
    )?;
    Ok(log.lines().map(str::to_owned).collect())
}

fn git(root: &Path, args: &[&str]) -> Result<String, String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["-c", "log.showSignature=false"])
        .args(args)
        .output()
        .map_err(|err| format!("could not run git: {err}"))?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).into_owned());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    Err(stderr.lines().next().unwrap_or("git failed").to_string())
}
