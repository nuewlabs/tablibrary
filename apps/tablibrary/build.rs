// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only
//! Stamps the binary and the extension it embeds with their computed versions.

#[path = "build/version.rs"]
#[allow(dead_code)]
mod version;

use std::path::PathBuf;
use std::{env, fs};

fn main() {
    let crate_dir = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap());
    let root = crate_dir.ancestors().nth(2).unwrap();
    let manifest_path = root.join(version::EXTENSION_MANIFEST);

    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=build/version.rs");
    println!("cargo:rerun-if-changed={}", manifest_path.display());
    for path in version::history_paths(root) {
        println!("cargo:rerun-if-changed={}", path.display());
    }

    // A source archive or shallow clone has no history to count, so it builds
    // with the placeholder version instead of a wrong one.
    let app = version::app(root).map_or_else(
        |reason| {
            println!("cargo:warning=Building without a release version: {reason}");
            env::var("CARGO_PKG_VERSION").unwrap()
        },
        |version| version.to_string(),
    );
    println!("cargo:rustc-env=TABLIBRARY_VERSION={app}");

    let manifest = fs::read_to_string(&manifest_path).unwrap();
    let manifest = match version::extension(root) {
        Ok(version) => version::stamp_manifest(&manifest, version).unwrap(),
        Err(_) => manifest,
    };
    let out_dir = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::write(out_dir.join("extension-manifest.json"), manifest).unwrap();
}
