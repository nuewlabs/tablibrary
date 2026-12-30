// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only
//! Command-line entry for `ops/release/version.sh`, compiled with plain
//! `rustc` so scripts get a version without building the app.

#[allow(dead_code)]
mod version;

use std::path::Path;
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = match args[..] {
        [root, "app"] => version::app(Path::new(root)).map(|version| version.to_string()),
        [root, "release"] => version::release(Path::new(root)).map(|version| version.to_string()),
        [root, "extension"] => {
            version::extension(Path::new(root)).map(|version| version.to_string())
        }
        [root, "check-release", tag] => version::check_release(Path::new(root), tag)
            .map(|()| format!("{tag} matches the changes merged since the last release.")),
        [_, "check-title", title] => match version::change_type(title) {
            Some("feat") => Ok("The next release raises the minor version.".into()),
            Some(_) => Ok("This change alone raises only the patch version.".into()),
            None => Err(format!(
                "\"{title}\" needs a change type, such as \"feat: add CSV export\" or \
                 \"fix(vault): keep the lock timer\". See CONTRIBUTING.md."
            )),
        },
        _ => Err(
            "Usage: version.sh app | release | extension | check-release TAG | check-title TITLE"
                .into(),
        ),
    };
    match result {
        Ok(message) => {
            println!("{message}");
            ExitCode::SUCCESS
        }
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}
