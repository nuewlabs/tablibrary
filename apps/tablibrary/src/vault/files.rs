// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Private, atomic, size-bounded file reads and writes.

use crate::model::LibraryError;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) fn write_atomic_private(path: &Path, bytes: &[u8]) -> Result<(), LibraryError> {
    write_private(path, bytes, true)
}

pub(super) fn write_private(path: &Path, bytes: &[u8], replace: bool) -> Result<(), LibraryError> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    if replace {
        tmp.persist(path)
    } else {
        tmp.persist_noclobber(path)
    }
    .map_err(|err| err.error)?;
    // NTFS journals the rename; Windows cannot open a directory for fsync.
    #[cfg(unix)]
    if let Err(err) = fs::File::open(parent).and_then(|dir| dir.sync_all()) {
        eprintln!("tablibrary: credential file committed but directory sync failed: {err}");
    }
    Ok(())
}

pub(super) fn read_bounded_file(path: &Path, max_bytes: usize) -> Result<Vec<u8>, LibraryError> {
    let file = fs::File::open(path)?;
    let mut bytes = Vec::new();
    file.take(max_bytes as u64 + 1).read_to_end(&mut bytes)?;
    check_vault_size(bytes.len(), max_bytes)?;
    Ok(bytes)
}

pub(super) fn check_vault_size(size: usize, max_bytes: usize) -> Result<(), LibraryError> {
    if size > max_bytes {
        return Err(LibraryError::Validation(
            "Vault file exceeds maximum allowed size.".into(),
        ));
    }
    Ok(())
}

pub(super) fn now_unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub(super) fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}
