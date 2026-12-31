// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

pub mod broker;
pub mod browsers;
pub mod categories;
pub mod clipboard;
pub mod document;
pub mod extension;
pub mod keychain;
pub mod logfile;
pub mod mcp;
pub mod model;
pub mod organize;
pub mod organizer;
pub mod pages;
pub mod paths;
pub mod presence;
pub mod query;
pub mod run;
pub mod server;
pub mod service;
pub mod storage;
pub mod vault;
#[cfg(windows)]
pub mod win;

/// The version `build.rs` computed for this build.
pub const VERSION: &str = env!("TABLIBRARY_VERSION");
