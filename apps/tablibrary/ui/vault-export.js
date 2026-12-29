// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Unencrypted CSV export of vault logins, approved fresh each time with the
// OS presence prompt or, where none is available, the master passphrase.

import { toast } from "./dom.js";
import { downloadFile } from "./downloads.js";
import { $, PRESENCE_NAME, state } from "./state.js";
import { ensureVaultUnlockedThen, vaultApi } from "./vault-ui.js";

function usesPresence() {
  return Boolean(state.credStatus?.touchIdAvailable);
}

function resetExport() {
  $("vx-passphrase").value = "";
  $("vx-error").textContent = "";
  $("vx-commit").disabled = false;
}

export function openVaultExportDialog() {
  ensureVaultUnlockedThen(() => {
    resetExport();
    const presence = usesPresence();
    $("vx-passphrase-wrap").hidden = presence;
    $("vx-commit").textContent = presence
      ? `Export with ${PRESENCE_NAME}`
      : "Export";
    const dlg = $("vault-export-dialog");
    if (!dlg.open) dlg.showModal();
    (presence ? $("vx-format") : $("vx-passphrase")).focus();
  });
}

async function commitExport(event) {
  event.preventDefault();
  const passphrase = $("vx-passphrase").value;
  if (!usesPresence() && !passphrase) {
    $("vx-error").textContent = "Enter your vault passphrase to export.";
    return;
  }
  $("vx-error").textContent = "";
  $("vx-commit").disabled = true;
  try {
    const res = await vaultApi("/api/vault/export", {
      format: $("vx-format").value,
      ...(passphrase ? { passphrase } : {}),
    });
    downloadFile(res.csv, res.filename, "text/csv");
    $("vault-export-dialog").close();
    toast(
      res.exported === 1
        ? "Exported 1 login · delete the file after use"
        : `Exported ${res.exported} logins · delete the file after use`,
    );
  } catch (error) {
    $("vx-error").textContent = error.message;
    $("vx-commit").disabled = false;
  } finally {
    $("vx-passphrase").value = "";
  }
}

export function initVaultExport() {
  $("vault-export-form").addEventListener("submit", commitExport);
  $("vault-export-dialog").addEventListener("close", resetExport);
  $("vault-export-open").addEventListener("click", () => {
    $("vault-settings-dialog").close();
    openVaultExportDialog();
  });
}
