// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Emergency kit: an encrypted, offline HTML copy of every vault entry for a
// trusted person, plus a printed recovery sheet. The server encrypts the kit,
// so secrets never reach this script in plaintext.

import { downloadFile } from "./downloads.js";
import { $, PRESENCE_NAME, state } from "./state.js";
import {
  ensureVaultUnlockedThen,
  setAppPwVisible,
  vaultApi,
} from "./vault-ui.js";

const MIN_KIT_CHARS = 12;
let lastKit = null;

function usesPresence() {
  return Boolean(state.credStatus?.touchIdAvailable);
}

function clearSecrets() {
  for (const id of ["vk-passphrase", "vk-confirm", "vk-master"]) {
    $(id).value = "";
  }
  setAppPwVisible($("vk-passphrase"), $("vk-toggle-pw"), false, "passphrase");
}

function showStep(done) {
  $("vk-setup").hidden = done;
  $("vk-done").hidden = !done;
  $("vk-commit").hidden = done;
  $("vk-print").hidden = !done;
  $("vk-cancel").textContent = done ? "Done" : "Cancel";
}

function resetKit() {
  clearSecrets();
  $("vk-error").textContent = "";
  $("vk-commit").disabled = false;
  showStep(false);
}

export function openEmergencyKitDialog() {
  ensureVaultUnlockedThen(() => {
    resetKit();
    const presence = usesPresence();
    $("vk-master-wrap").hidden = presence;
    $("vk-commit").textContent = presence
      ? `Create with ${PRESENCE_NAME}`
      : "Create kit";
    const dlg = $("vault-kit-dialog");
    if (!dlg.open) dlg.showModal();
    $("vk-passphrase").focus();
  });
}

function kitPassphraseError(passphrase, confirm) {
  if ([...passphrase].length < MIN_KIT_CHARS) {
    return `The kit passphrase must be at least ${MIN_KIT_CHARS} characters.`;
  }
  if (passphrase !== confirm) return "The kit passphrases don't match.";
  if (!usesPresence() && !$("vk-master").value) {
    return "Enter your master passphrase to continue.";
  }
  return "";
}

async function createKit(event) {
  event.preventDefault();
  const kitPassphrase = $("vk-passphrase").value;
  const error = kitPassphraseError(kitPassphrase, $("vk-confirm").value);
  $("vk-error").textContent = error;
  if (error) return;
  $("vk-commit").disabled = true;
  const master = $("vk-master").value;
  try {
    const res = await vaultApi("/api/vault/emergency-kit", {
      kitPassphrase,
      ...(master ? { passphrase: master } : {}),
    });
    downloadFile(res.html, res.filename, "text/html");
    lastKit = {
      filename: res.filename,
      entries: res.entries,
      dataDir: res.dataDir,
    };
    clearSecrets();
    const count = res.entries === 1 ? "1 entry" : `${res.entries} entries`;
    $("vk-done-text").textContent = `Saved ${res.filename} with ${count}.`;
    showStep(true);
    $("vk-print").focus();
  } catch (err) {
    $("vk-error").textContent = err.message;
    $("vk-commit").disabled = false;
  } finally {
    $("vk-master").value = "";
  }
}

function printRecoverySheet() {
  if (!lastKit) return;
  const count = lastKit.entries === 1
    ? "1 entry"
    : `${lastKit.entries} entries`;
  $("rs-date").textContent = new Date().toLocaleDateString();
  $("rs-file").textContent = `${lastKit.filename} (${count})`;
  $("rs-data-dir").textContent = lastKit.dataDir;
  $("vault-kit-dialog").close();
  document.body.classList.add("printing-sheet");
  globalThis.addEventListener(
    "afterprint",
    () => document.body.classList.remove("printing-sheet"),
    { once: true },
  );
  globalThis.print();
}

async function suggestPassphrase() {
  $("vk-error").textContent = "";
  try {
    const res = await vaultApi("/api/vault/generate", {
      mode: "passphrase",
      words: 6,
    });
    $("vk-passphrase").value = res.generated.value;
    $("vk-confirm").value = res.generated.value;
    setAppPwVisible($("vk-passphrase"), $("vk-toggle-pw"), true, "passphrase");
  } catch (error) {
    $("vk-error").textContent = error.message;
  }
}

export function initEmergencyKit() {
  $("vault-kit-form").addEventListener("submit", createKit);
  $("vault-kit-dialog").addEventListener("close", resetKit);
  $("vk-print").addEventListener("click", printRecoverySheet);
  $("vk-suggest").addEventListener("click", suggestPassphrase);
  $("vk-toggle-pw").addEventListener("click", () => {
    const show = $("vk-passphrase").type === "password";
    setAppPwVisible($("vk-passphrase"), $("vk-toggle-pw"), show, "passphrase");
  });
  $("vault-kit-open").addEventListener("click", () => {
    $("vault-settings-dialog").close();
    openEmergencyKitDialog();
  });
}
