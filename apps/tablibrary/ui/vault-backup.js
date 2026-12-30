// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Daily encrypted vault backups: when the last one was made, where they are
// kept, and backing up on demand.

import { apiRequest } from "./data.js";
import { toast } from "./dom.js";
import { $, state } from "./state.js";
import { renderVaultSettingsDialog } from "./vault-ui.js";

// The service backs up daily, so an older date means backups are not running.
const OVERDUE_MS = 2 * 86_400_000;

function backupDateLabel(date) {
  return date.toDateString() === new Date().toDateString()
    ? `Today ${
      date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    }`
    : date.toLocaleDateString();
}

export function renderVaultBackup(status) {
  $("vault-backup-row").hidden = !status.vaultInitialized;
  const { lastEpoch, count, directory } = status.vaultBackup || {};
  const pill = $("vault-status-backup");
  const date = lastEpoch ? new Date(lastEpoch * 1000) : null;
  pill.textContent = date
    ? `Last backed up: ${backupDateLabel(date)}`
    : "No backup yet";
  pill.classList.toggle(
    "is-ok",
    Boolean(date) && Date.now() - date.getTime() < OVERDUE_MS,
  );
  $("vault-backup-note").textContent =
    `Encrypted copies made daily on this computer. Copy them to another drive in case this one fails.${
      count
        ? ` ${count} ${count === 1 ? "copy" : "copies"} in ${directory}`
        : ""
    }`;
}

export async function backUpVaultNow() {
  const button = $("vault-backup-btn");
  button.disabled = true;
  try {
    const { status } = await apiRequest("/api/vault/backup", {
      method: "POST",
      auth: true,
      body: {},
      fallbackError: "Could not back up the vault.",
    });
    if (status) state.credStatus = status;
    renderVaultSettingsDialog();
    toast("Local Vault backed up");
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

export function initVaultBackup() {
  $("vault-backup-btn").addEventListener("click", backUpVaultNow);
}
