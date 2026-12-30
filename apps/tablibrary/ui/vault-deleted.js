// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Undo for deleted vault entries, and the recently deleted list that keeps
// them restorable for 30 days.

import { el, toast } from "./dom.js";
import { render } from "./render.js";
import {
  clearSecureNote,
  flushSecureSave,
  secureState,
} from "./secure-notes.js";
import { $, state } from "./state.js";
import {
  ensureVaultUnlockedThen,
  refreshVaultEntriesInApp,
  renderPageCredentialPanels,
  vaultApi,
} from "./vault-ui.js";

const DAY_SECONDS = 86_400;
const KIND_LABELS = {
  sso: "SSO",
  "sensitive-note": "Secure note",
  "api-token": "API token",
  "ssh-key": "SSH key",
};

const deletedPath = (id, step) =>
  `/api/vault/deleted/${encodeURIComponent(id)}/${step}`;

async function restoreDeletedEntry(deletedId) {
  // A pending secure-note edit must reach the vault before its panel reloads.
  if (!await flushSecureSave()) {
    throw new Error("Save your secure note before restoring.");
  }
  const res = await vaultApi(deletedPath(deletedId, "restore"), {});
  if (res?.status) state.credStatus = res.status;
  const securePageId = secureState.pageId;
  clearSecureNote();
  secureState.pageId = securePageId;
  await refreshVaultEntriesInApp();
  render();
  renderPageCredentialPanels();
}

/** Confirms a deletion with a toast that can undo it. */
export function toastDeleted(deletedId) {
  toast("Deleted from Local Vault", {
    label: "Undo",
    onClick: () =>
      ensureVaultUnlockedThen(async () => {
        try {
          await restoreDeletedEntry(deletedId);
          toast("Restored to Local Vault");
        } catch (error) {
          toast(error.message);
        }
      }),
  });
}

function daysLeft(item) {
  const days = Math.max(
    1,
    Math.ceil((item.expiresEpoch - Date.now() / 1000) / DAY_SECONDS),
  );
  return days === 1 ? "1 day left" : `${days} days left`;
}

function buildRow(item) {
  const row = el("li", "vh-row");
  const meta = el("div", "login-card-meta");
  const title = el("span", "login-card-title");
  title.append(
    el("span", "login-card-title-text", item.username || item.label),
  );
  if (KIND_LABELS[item.kind]) {
    title.append(el("span", "notes-meta-pill", KIND_LABELS[item.kind]));
  }
  // Time left comes first so narrow windows never cut it off.
  const sub = [
    daysLeft(item),
    item.username && item.label !== item.username ? item.label : "",
    `Deleted ${new Date(item.deletedEpoch * 1000).toLocaleDateString()}`,
  ].filter(Boolean).join(" · ");
  meta.append(title, el("span", "login-card-sub", sub));

  const act = (button, run) =>
    button.addEventListener("click", async () => {
      $("vd-error").textContent = "";
      button.disabled = true;
      try {
        await run();
      } catch (error) {
        $("vd-error").textContent = error.message;
      } finally {
        button.disabled = false;
      }
    });

  const erase = el("button", "button small danger-subtle", "Erase");
  erase.type = "button";
  let armed = false;
  act(erase, async () => {
    if (!armed) {
      armed = true;
      erase.textContent = "Confirm erase";
      return;
    }
    await vaultApi(deletedPath(item.id, "purge"), {});
    await reloadDeleted();
    toast("Erased from Local Vault");
  });

  const restore = el("button", "button small", "Restore");
  restore.type = "button";
  act(restore, async () => {
    await restoreDeletedEntry(item.id);
    await reloadDeleted();
    toast("Restored to Local Vault");
  });
  row.append(meta, erase, restore);
  return row;
}

async function reloadDeleted() {
  const res = await vaultApi("/api/vault/deleted/list", {});
  const rows = (res?.deleted || []).map(buildRow);
  $("vd-list").replaceChildren(...rows);
  $("vd-list").hidden = !rows.length;
  $("vd-empty").hidden = rows.length > 0;
}

export function openVaultDeletedDialog() {
  ensureVaultUnlockedThen(async () => {
    $("vd-error").textContent = "";
    try {
      await reloadDeleted();
    } catch (error) {
      toast(error.message);
      return;
    }
    const dlg = $("vault-deleted-dialog");
    if (!dlg.open) dlg.showModal();
  });
}

export function initVaultDeleted() {
  $("vault-deleted-open").addEventListener("click", openVaultDeletedDialog);
  // The close event arrives late, so the dialog may be open again by then.
  $("vault-deleted-dialog").addEventListener("close", (event) => {
    if (!event.target.open) $("vd-list").replaceChildren();
  });
}
