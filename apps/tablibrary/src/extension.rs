// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::model::LibraryError;
use crate::paths::AppPaths;
use crate::storage::ensure_private_dir;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

const EXT_FILES: &[(&str, &[u8])] = &[
    (
        "manifest.json",
        include_bytes!("../../browser-extension/extension/manifest.json"),
    ),
    (
        "background.js",
        include_bytes!("../../browser-extension/extension/background.js"),
    ),
    (
        "autofill.js",
        include_bytes!("../../browser-extension/extension/autofill.js"),
    ),
    (
        "vault-bridge.js",
        include_bytes!("../../browser-extension/extension/vault-bridge.js"),
    ),
    (
        "content-monitor.js",
        include_bytes!("../../browser-extension/extension/content-monitor.js"),
    ),
    (
        "popup.html",
        include_bytes!("../../browser-extension/extension/popup.html"),
    ),
    (
        "popup.css",
        include_bytes!("../../browser-extension/extension/popup.css"),
    ),
    (
        "popup.js",
        include_bytes!("../../browser-extension/extension/popup.js"),
    ),
    (
        "icons/icon-16.png",
        include_bytes!("../../browser-extension/extension/icons/icon-16.png"),
    ),
    (
        "icons/icon-32.png",
        include_bytes!("../../browser-extension/extension/icons/icon-32.png"),
    ),
    (
        "icons/icon-48.png",
        include_bytes!("../../browser-extension/extension/icons/icon-48.png"),
    ),
    (
        "icons/icon-128.png",
        include_bytes!("../../browser-extension/extension/icons/icon-128.png"),
    ),
];

#[derive(Debug, Copy, Clone, Eq, PartialEq)]
pub enum BrowserTarget {
    Chrome,
    Edge,
    Brave,
    Arc,
}

impl BrowserTarget {
    pub fn app_name(self) -> &'static str {
        match self {
            BrowserTarget::Chrome => "Google Chrome",
            BrowserTarget::Edge => "Microsoft Edge",
            BrowserTarget::Brave => "Brave Browser",
            BrowserTarget::Arc => "Arc",
        }
    }

    pub fn extensions_url(self) -> &'static str {
        match self {
            BrowserTarget::Chrome => "chrome://extensions",
            BrowserTarget::Edge => "edge://extensions",
            BrowserTarget::Brave => "brave://extensions",
            BrowserTarget::Arc => "arc://extensions",
        }
    }
}

pub fn stage_extension(extension_dir: &Path, port: u16) -> Result<(), LibraryError> {
    if port == 0 {
        return Err(LibraryError::Validation(
            "Extension port must be between 1 and 65535.".into(),
        ));
    }
    ensure_private_dir(extension_dir)?;
    ensure_private_dir(&extension_dir.join("icons"))?;
    for (rel_path, bytes) in EXT_FILES {
        fs::write(extension_dir.join(rel_path), bytes)?;
    }
    let config_js = format!(
        "// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors\n\
         // SPDX-License-Identifier: AGPL-3.0-only\n\
         \n\
         export const DEFAULT_PORT = {port};\n"
    );
    fs::write(extension_dir.join("config.js"), config_js)?;
    Ok(())
}

fn copy_to_clipboard(text: &str) -> bool {
    #[cfg(target_os = "macos")]
    {
        if let Ok(mut child) = Command::new("pbcopy").stdin(Stdio::piped()).spawn() {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            return child.wait().map(|s| s.success()).unwrap_or(false);
        }
    }
    let _ = text;
    false
}

pub fn extension_command(
    action: &str,
    paths: &AppPaths,
    browser: BrowserTarget,
    port: u16,
) -> Result<(), LibraryError> {
    match action {
        "path" => {
            println!("{}", paths.extension_dir.display());
            Ok(())
        }
        "update" => {
            stage_extension(&paths.extension_dir, port)?;
            println!(
                "Updated browser extension bundle (port {port}): {}",
                paths.extension_dir.display()
            );
            println!(
                "If already loaded, click Reload on {} in your browser profiles.",
                browser.extensions_url()
            );
            Ok(())
        }
        "install" => {
            stage_extension(&paths.extension_dir, port)?;
            let ext_str = paths.extension_dir.display().to_string();
            let copied = copy_to_clipboard(&ext_str);

            #[cfg(target_os = "macos")]
            {
                let status = Command::new("open")
                    .args(["-a", browser.app_name(), browser.extensions_url()])
                    .status();
                match status {
                    Ok(s) if s.success() => {}
                    _ => {
                        eprintln!(
                            "Could not open {} automatically. Open {} manually.",
                            browser.app_name(),
                            browser.extensions_url()
                        );
                    }
                }
            }

            println!("Staged TabLibrary browser extension (port {port}): {ext_str}");
            if copied {
                println!("Extension folder path copied to clipboard.");
            }
            println!();
            println!(
                "Finish loading in {} ({}):",
                browser.app_name(),
                browser.extensions_url()
            );
            println!("  1. Switch to the browser profile you want to connect.");
            println!("  2. Turn on Developer mode, then click \"Load unpacked\".");
            if copied {
                println!(
                    "  3. Press Command-Shift-G, press Command-V to paste the path, press Return, and click Open."
                );
            } else {
                println!(
                    "  3. Press Command-Shift-G, paste the path above, press Return, and click Open."
                );
            }
            Ok(())
        }
        other => Err(LibraryError::Other(format!(
            "Unknown extension action: {other}"
        ))),
    }
}
