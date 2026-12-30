// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::broker::refresh_native_hosts;
use crate::model::LibraryError;
use crate::paths::AppPaths;
use crate::storage::ensure_private_dir;
use std::fs;
use std::path::Path;

const EXT_FILES: &[(&str, &[u8])] = &[
    (
        "manifest.json",
        include_bytes!(concat!(env!("OUT_DIR"), "/extension-manifest.json")),
    ),
    (
        "background.js",
        include_bytes!("../../browser-extension/extension/background.js"),
    ),
    (
        "background-service.js",
        include_bytes!("../../browser-extension/extension/background-service.js"),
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
    ("design-tokens.css", include_bytes!("../design-tokens.css")),
    (
        "popup.css",
        include_bytes!("../../browser-extension/extension/popup.css"),
    ),
    (
        "popup.js",
        include_bytes!("../../browser-extension/extension/popup.js"),
    ),
    (
        "popup/capture.js",
        include_bytes!("../../browser-extension/extension/popup/capture.js"),
    ),
    (
        "popup/login-form.js",
        include_bytes!("../../browser-extension/extension/popup/login-form.js"),
    ),
    (
        "popup/model.js",
        include_bytes!("../../browser-extension/extension/popup/model.js"),
    ),
    (
        "popup/page.js",
        include_bytes!("../../browser-extension/extension/popup/page.js"),
    ),
    (
        "popup/secure-note.js",
        include_bytes!("../../browser-extension/extension/popup/secure-note.js"),
    ),
    (
        "popup/settings.js",
        include_bytes!("../../browser-extension/extension/popup/settings.js"),
    ),
    (
        "popup/state.js",
        include_bytes!("../../browser-extension/extension/popup/state.js"),
    ),
    (
        "popup/ui.js",
        include_bytes!("../../browser-extension/extension/popup/ui.js"),
    ),
    (
        "popup/unlock.js",
        include_bytes!("../../browser-extension/extension/popup/unlock.js"),
    ),
    (
        "popup/vault.js",
        include_bytes!("../../browser-extension/extension/popup/vault.js"),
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
    pub const ALL: [Self; 4] = [Self::Chrome, Self::Edge, Self::Brave, Self::Arc];

    pub fn app_name(self) -> &'static str {
        match self {
            BrowserTarget::Chrome => "Google Chrome",
            BrowserTarget::Edge => "Microsoft Edge",
            BrowserTarget::Brave => "Brave Browser",
            BrowserTarget::Arc => "Arc",
        }
    }

    /// Executable relative to `%LOCALAPPDATA%` or a Program Files folder.
    pub fn windows_exe_rel(self) -> Option<&'static str> {
        match self {
            BrowserTarget::Chrome => Some(r"Google\Chrome\Application\chrome.exe"),
            BrowserTarget::Edge => Some(r"Microsoft\Edge\Application\msedge.exe"),
            BrowserTarget::Brave => Some(r"BraveSoftware\Brave-Browser\Application\brave.exe"),
            BrowserTarget::Arc => None,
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
    for (rel_path, bytes) in EXT_FILES {
        let path = extension_dir.join(rel_path);
        if let Some(parent) = path.parent() {
            ensure_private_dir(parent)?;
        }
        fs::write(path, bytes)?;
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
    #[cfg(windows)]
    {
        crate::win::set_clipboard_text(text)
    }
    #[cfg(target_os = "macos")]
    {
        use std::io::Write;
        use std::process::{Command, Stdio};
        if let Ok(mut child) = Command::new("pbcopy").stdin(Stdio::piped()).spawn() {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            return child.wait().map(|s| s.success()).unwrap_or(false);
        }
        false
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = text;
        false
    }
}

fn folder_picker_step(copied: bool) -> &'static str {
    match (cfg!(windows), copied) {
        (true, true) => {
            "Press Ctrl+L, press Ctrl+V to paste the path, press Enter, and click Select Folder."
        }
        (true, false) => {
            "Press Ctrl+L, paste the path above, press Enter, and click Select Folder."
        }
        (false, true) => {
            "Press Command-Shift-G, press Command-V to paste the path, press Return, and click Open."
        }
        (false, false) => {
            "Press Command-Shift-G, paste the path above, press Return, and click Open."
        }
    }
}

/// Opens the browser's extensions page. Browsers ignore `chrome://` links
/// handed over by the shell, so Windows passes the URL to the executable.
fn open_extensions_page(browser: BrowserTarget) -> bool {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-a", browser.app_name(), browser.extensions_url()])
            .status()
            .is_ok_and(|s| s.success())
    }
    #[cfg(windows)]
    {
        let Some(rel) = browser.windows_exe_rel() else {
            return false;
        };
        let Some(exe) = crate::win::program_roots()
            .into_iter()
            .map(|root| root.join(rel))
            .find(|p| p.is_file())
        else {
            return false;
        };
        std::process::Command::new(exe)
            .arg(browser.extensions_url())
            .spawn()
            .is_ok()
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = browser;
        false
    }
}

/// Updates the staged extension and the vault connections of browsers that
/// already have one, so a changed extension ID keeps reaching the vault.
pub fn update_extension(paths: &AppPaths, port: u16) -> Result<(), LibraryError> {
    stage_extension(&paths.extension_dir, port)?;
    refresh_native_hosts(&paths.data_dir);
    Ok(())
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
            update_extension(paths, port)?;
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
            update_extension(paths, port)?;
            let ext_str = paths.extension_dir.display().to_string();
            let copied = copy_to_clipboard(&ext_str);

            if !open_extensions_page(browser) {
                eprintln!(
                    "Could not open {} automatically. Open {} manually.",
                    browser.app_name(),
                    browser.extensions_url()
                );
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
            println!("  3. {}", folder_picker_step(copied));
            Ok(())
        }
        other => Err(LibraryError::Other(format!(
            "Unknown extension action: {other}"
        ))),
    }
}
