// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Adding and editing a login for the page.

import { clearCapture } from "./capture.js";
import {
  defaultLoginLabel,
  hostOf,
  loginFormEntry,
  signInPageUrl,
} from "./model.js";
import { pageTitle, savePageInLibrary, saveVaultEntry } from "./page.js";
import { $, state } from "./state.js";
import {
  armDelete,
  clearStatus,
  confirmDelete,
  onClick,
  send,
  setPasswordVisible,
  showStatus,
  showView,
} from "./ui.js";
import { reloadEntries } from "./vault.js";

function setMoreOptionsOpen(open) {
  $("login-more").hidden = !open;
  $("login-more-toggle").setAttribute("aria-expanded", String(open));
}

function updateLoginKind() {
  $("login-pass-wrap").hidden = $("login-sso").checked;
}

function updateLabelPlaceholder() {
  $("login-label").placeholder = defaultLoginLabel($("login-url").value, {
    httpsOrigin: state.tab.httpsOrigin,
    pageTitle: pageTitle(),
  });
}

/** Opens the login form, filled with `entry`'s saved values when editing. */
export async function openLoginForm(entry = null) {
  clearStatus();
  const { url, httpsOrigin } = state.tab;
  state.loginDraftId = null;
  $("login-id").value = "";
  $("login-user").value = "";
  $("login-pass").value = "";
  $("login-label").value = "";
  $("login-url").value = httpsOrigin ? signInPageUrl(url, httpsOrigin) : "";
  $("login-path").value = "";
  $("login-sso").checked = false;
  $("login-gen-meta").hidden = true;
  setPasswordVisible($("login-pass"), $("login-pass-toggle"), false);
  armDelete($("login-delete"));
  $("login-delete").hidden = !entry;
  $("login-save-hint").hidden = Boolean(entry || state.page.context);
  if (entry) {
    try {
      const res = await send({
        type: "VAULT_GET_ENTRY_SECRET",
        entryId: entry.id,
      });
      const full = res.entry;
      $("login-id").value = full.id;
      $("login-user").value = full.username || "";
      $("login-pass").value = full.password || "";
      $("login-label").value = full.label || "";
      $("login-url").value = full.loginUrl || full.approvedOrigins?.[0] || "";
      $("login-path").value = full.matchPathPrefix || "";
      $("login-sso").checked = full.kind === "sso";
    } catch (error) {
      showStatus(error.message);
      return;
    }
  }
  updateLabelPlaceholder();
  setMoreOptionsOpen(
    Boolean(entry && ($("login-sso").checked || $("login-path").value)),
  );
  updateLoginKind();
  showView("login", {
    title: entry ? "Edit login" : "New login",
    ctx: hostOf(url),
  });
  $("login-user").focus();
}

async function submitLoginForm(event) {
  event.preventDefault();
  if (state.busy.save) return;
  clearStatus();
  const editId = $("login-id").value;
  const result = loginFormEntry({
    loginUrl: $("login-url").value,
    path: $("login-path").value,
    label: $("login-label").value,
    username: $("login-user").value,
    password: $("login-pass").value,
    sso: $("login-sso").checked,
  }, {
    id: editId || (state.loginDraftId ??= crypto.randomUUID()),
    existing: editId ? state.vault.entries.find((e) => e.id === editId) : null,
    httpsOrigin: state.tab.httpsOrigin,
    tabUrl: state.tab.url,
    pageTitle: pageTitle(),
  });
  if (result.error) {
    setMoreOptionsOpen(true);
    showStatus(result.error);
    $(result.field).focus();
    return;
  }
  state.busy.save = true;
  try {
    await saveVaultEntry(result.entry, { linkToPage: !editId });
    if (state.capture.pending) await clearCapture();
    if (!editId && !state.page.context && state.tab.isWebPage) {
      await savePageInLibrary();
      return;
    }
    showView("main");
    await reloadEntries();
    showStatus(editId ? "Login updated." : "Login saved.", { ok: true });
  } catch (error) {
    showStatus(error.message);
  } finally {
    state.busy.save = false;
  }
}

export function initLoginForm() {
  $("login-form").addEventListener("submit", submitLoginForm);
  onClick("login-cancel", () => showView("main"));
  onClick(
    "login-more-toggle",
    () => setMoreOptionsOpen($("login-more").hidden),
  );
  $("login-sso").addEventListener("change", updateLoginKind);
  $("login-url").addEventListener("input", updateLabelPlaceholder);
  onClick("login-pass-toggle", () => {
    setPasswordVisible(
      $("login-pass"),
      $("login-pass-toggle"),
      $("login-pass").type === "password",
    );
  });
  onClick("login-gen", async () => {
    clearStatus();
    try {
      const { generated } = await send({ type: "VAULT_GENERATE" });
      $("login-pass").value = generated.value;
      setPasswordVisible($("login-pass"), $("login-pass-toggle"), true);
      $("login-gen-meta").textContent =
        `${generated.value.length} chars · ${generated.entropyBits}-bit`;
      $("login-gen-meta").hidden = false;
    } catch (error) {
      showStatus(error.message);
    }
  });
  onClick("login-delete", async () => {
    const entryId = $("login-id").value;
    if (!entryId || !confirmDelete($("login-delete"))) return;
    try {
      await send({ type: "VAULT_DELETE_ENTRY", entryId });
      showView("main");
      await reloadEntries();
      showStatus("Login deleted. Restore it in TabLibrary within 30 days.", {
        ok: true,
      });
    } catch (error) {
      showStatus(error.message);
    }
  });
}
