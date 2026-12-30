// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Popup entry: wires each feature, reads the active tab, and loads the vault.

import { normalizeHttpsOrigin } from "./autofill.js";
import { initCapture } from "./popup/capture.js";
import { initLoginForm } from "./popup/login-form.js";
import { countWebTabs, isWebUrl } from "./popup/model.js";
import { initPage, renderPageCard } from "./popup/page.js";
import { initSecureNote } from "./popup/secure-note.js";
import { initSettings, loadPortSetting } from "./popup/settings.js";
import { $, state } from "./popup/state.js";
import { fillIcons, onClick, send, showStatus, showView } from "./popup/ui.js";
import { initUnlock } from "./popup/unlock.js";
import { initVault, refresh } from "./popup/vault.js";

async function runAndClose(message) {
  try {
    await send(message);
    globalThis.close();
  } catch (error) {
    showStatus(error.message);
  }
}

async function updateSaveAllCount() {
  try {
    const count = countWebTabs(await chrome.tabs.query({}));
    $("save-all-label").textContent = count
      ? `Save pages (${count})`
      : "Save pages";
    $("save-all").disabled = count === 0;
  } catch (error) {
    console.warn("Could not count open tabs:", error);
    $("save-all-label").textContent = "Save pages";
  }
}

async function readActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    const url = tab?.url || tab?.pendingUrl || "";
    state.tab = {
      url,
      title: tab?.title || "",
      httpsOrigin: normalizeHttpsOrigin(url),
      isWebPage: isWebUrl(url),
    };
  } catch (error) {
    console.warn("Could not read the active tab:", error);
  }
}

async function readFillShortcut() {
  try {
    const commands = await chrome.commands.getAll();
    state.fillShortcut = commands.find((command) =>
      command.name === "fill-login"
    )?.shortcut || "";
  } catch (error) {
    console.warn("Could not read the fill shortcut:", error);
  }
}

function wireHeaderAndFooter() {
  onClick("btn-settings", () => showView("settings", { title: "Settings" }));
  onClick("sub-back", () => showView("main"));
  onClick("save-all", () => runAndClose({ type: "POPUP_IMPORT_OPEN" }));
  onClick("open-library", () => runAndClose({ type: "POPUP_OPEN_LIBRARY" }));
  onClick("export-json", () => runAndClose({ type: "POPUP_EXPORT_JSON" }));
}

async function init() {
  fillIcons();
  wireHeaderAndFooter();
  initPage();
  initCapture();
  initVault();
  initUnlock();
  initLoginForm();
  initSecureNote();
  initSettings();
  await Promise.all([readActiveTab(), readFillShortcut()]);
  renderPageCard();
  updateSaveAllCount();
  loadPortSetting();
  await refresh();
}

init().catch((error) => showStatus(error.message));
