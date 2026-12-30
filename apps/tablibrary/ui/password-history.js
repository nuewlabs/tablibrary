// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Previous passwords in the login editor. They are fetched only when the
// person opens the list and leave the page when the editor closes.

import { el, toast } from "./dom.js";
import { iconSvg } from "./icons.js";
import { $ } from "./state.js";
import {
  copyVaultSecret,
  setAppPwVisible,
  setEyeToggleState,
  vaultApi,
} from "./vault-ui.js";

const historyState = { entryId: "", count: 0 };

function closeList() {
  $("ve-history-list").replaceChildren();
  $("ve-history-list").hidden = true;
  $("ve-history-toggle").setAttribute("aria-expanded", "false");
}

/** Points the editor's history at `entryId`, which has `count` passwords. */
export function setPasswordHistory(entryId = "", count = 0) {
  historyState.entryId = entryId;
  historyState.count = count;
  closeList();
  $("ve-history-toggle").textContent = `Previous passwords (${count})`;
}

/** Only logins have passwords, so other kinds hide the list. */
export function updatePasswordHistoryVisibility(kind) {
  $("ve-history").hidden = kind !== "login" || !historyState.count;
}

function buildRow(previous) {
  const row = el("li", "vh-row");
  const meta = el("div", "login-card-meta");
  const value = el("span", "ve-history-value", "••••••••••");
  const replaced = new Date(previous.replacedAt).toLocaleDateString();
  meta.append(value, el("span", "login-card-sub", `Replaced ${replaced}`));

  const show = $("ve-toggle-pw").cloneNode(true);
  show.removeAttribute("id");
  let visible = false;
  setEyeToggleState(show, visible, "previous password");
  show.addEventListener("click", () => {
    visible = !visible;
    value.textContent = visible ? previous.password : "••••••••••";
    setEyeToggleState(show, visible, "previous password");
  });

  const copyBtn = el("button", "app-pw-icon");
  copyBtn.type = "button";
  copyBtn.dataset.tip = "Copy previous password";
  copyBtn.setAttribute("aria-label", "Copy previous password");
  copyBtn.append(iconSvg("copy"));
  copyBtn.addEventListener("click", () => {
    copyVaultSecret({
      entryId: historyState.entryId,
      field: "previousPassword",
      previousId: previous.id,
    }, "previous password").catch((error) => toast(error.message));
  });

  const use = el("button", "button small", "Use");
  use.type = "button";
  use.setAttribute("aria-label", `Use password replaced ${replaced}`);
  use.addEventListener("click", () => {
    $("ve-pass").value = previous.password;
    setAppPwVisible($("ve-pass"), $("ve-toggle-pw"), false, "password");
    $("ve-entropy").hidden = true;
    closeList();
    $("ve-submit").focus();
    toast("Previous password filled in · save to keep it");
  });
  row.append(meta, show, copyBtn, use);
  return row;
}

async function toggleList() {
  if (!$("ve-history-list").hidden) {
    closeList();
    return;
  }
  const { entryId } = historyState;
  $("ve-error").textContent = "";
  try {
    const res = await vaultApi(
      `/api/vault/entries/${encodeURIComponent(entryId)}/password-history`,
      {},
    );
    if (entryId !== historyState.entryId || !$("vault-entry-dialog").open) {
      return;
    }
    $("ve-history-list").replaceChildren(
      ...res.previousPasswords.map(buildRow),
    );
    $("ve-history-list").hidden = false;
    $("ve-history-toggle").setAttribute("aria-expanded", "true");
  } catch (error) {
    $("ve-error").textContent = error.message;
  }
}

export function initPasswordHistory() {
  $("ve-history-toggle").addEventListener("click", toggleList);
  // The close event arrives late, so the editor may be open again by then.
  $("vault-entry-dialog").addEventListener("close", (event) => {
    if (!event.target.open) setPasswordHistory();
  });
}
