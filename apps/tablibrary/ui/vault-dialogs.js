// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Vault unlock, entry, TOTP setup, and settings dialogs.

import { noteDownloadFilename } from "../notes.js";
import {
  decodeOpenSetting,
  isOpenTargetAvailable,
  normalizeOpenSetting,
  SYSTEM_TARGET_VALUE,
} from "../open-targets.js";
import { apiRequest, save } from "./data.js";
import { el, toast } from "./dom.js";
import {
  activeNoteTab,
  renderNotesPreviewAndOutline,
  saveActiveNote,
  updateNotesFooter,
} from "./notes-ui.js";
import {
  canonicalEditorCategory,
  findIndex,
  notesState,
  openRemove,
} from "./page-editor.js";
import {
  loadCredentialStatus,
  loadPageExternalLinks,
  renderVaultLockButton,
  setDetailsPanel,
} from "./page-pane.js";
import { copy, dot } from "./page-rows.js";
import { render } from "./render.js";
import { clearSecureNote, secureState } from "./secure-notes.js";
import { $, PRESENCE_NAME, state } from "./state.js";
import { toastDeleted } from "./vault-deleted.js";
import {
  defaultVeLabel,
  ensureVaultUnlockedThen,
  isDeveloperSecretKind,
  openVaultUnlockDialog,
  refreshVaultEntriesInApp,
  renderPageCredentialPanels,
  renderVaultSettingsDialog,
  resetVaultIdleTimer,
  setAppPwVisible,
  setVeAdvOpen,
  updateCredentialConfig,
  updateVaultUnlockMode,
  updateVeFormFields,
  vaultApi,
  vaultUiState,
  vaultUnlockUsesTouchId,
} from "./vault-ui.js";
import { workspaceById, workspaceDot } from "./workspaces.js";

let vuUnlockInFlight = false;

// Authenticator app (TOTP) setup & disable inside Vault & Logins settings dialog
function renderTotpQr(qr) {
  const box = $("vault-totp-qr");
  if (!qr?.path) {
    box.replaceChildren();
    box.hidden = true;
    return;
  }
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${qr.size} ${qr.size}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("aria-hidden", "true");
  const bg = document.createElementNS(ns, "rect");
  bg.setAttribute("width", String(qr.size));
  bg.setAttribute("height", String(qr.size));
  bg.setAttribute("fill", "#fff");
  const modules = document.createElementNS(ns, "path");
  modules.setAttribute("d", qr.path);
  modules.setAttribute("fill", "#000");
  svg.append(bg, modules);
  box.replaceChildren(svg);
  box.hidden = false;
}

async function beginTotpSetupInSettings() {
  $("vault-totp-error").textContent = "";
  try {
    const res = await vaultApi("/api/vault/totp/begin", {});
    vaultUiState.pendingTotpSecret = res.secret;
    $("vault-totp-secret-code").textContent = res.secret.match(/.{1,4}/g).join(
      " ",
    );
    renderTotpQr(res.qr);
    $("vault-totp-setup-box").querySelector(".totp-manual").open = false;
    $("vault-totp-verify-code").value = "";
    $("vault-totp-setup-box").hidden = false;
    $("vault-totp-setup-btn").hidden = true;
    $("vault-totp-verify-code").focus();
  } catch (error) {
    toast(error.message);
  }
}

/** Wires this feature's controls; called once at startup. */
export function initVaultDialogs() {
  $("vu-unlock-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    $("vu-error").textContent = "";
    const mode = vaultUiState.unlockMode;
    const useTouchId = vaultUnlockUsesTouchId();
    if (mode === "passphrase" && !$("vu-totp-wrap").hidden) {
      if (!$("vu-passphrase").value) {
        $("vu-passphrase").focus();
        return;
      }
      if (!useTouchId && !/^\d{6}$/.test($("vu-totp").value)) {
        $("vu-totp").focus();
        return;
      }
    }
    if (vuUnlockInFlight) return;
    vuUnlockInFlight = true;
    if (useTouchId) {
      $("vu-submit").disabled = true;
      $("vu-submit").textContent = `Approve with ${PRESENCE_NAME}…`;
    }
    try {
      const payload = mode === "quick"
        ? { quickUnlock: true }
        : mode === "recovery"
        ? { recoveryKey: $("vu-recovery").value.trim() }
        : useTouchId
        ? { passphrase: $("vu-passphrase").value, userPresence: true }
        : {
          passphrase: $("vu-passphrase").value,
          totpCode: $("vu-totp").value.trim() || undefined,
        };
      const res = await vaultApi("/api/vault/unlock", payload, {
        requireToken: false,
      });
      vaultUiState.token = res.vaultToken;
      vaultUiState.unlocked = true;
      resetVaultIdleTimer();
      renderVaultLockButton();
      $("vu-passphrase").value = "";
      $("vu-totp").value = "";
      $("vu-recovery").value = "";
      await refreshVaultEntriesInApp();
      $("vault-unlock-dialog").close();
      renderPageCredentialPanels();
      toast("Local Vault unlocked");
      const cb = vaultUiState.onAfterUnlock;
      vaultUiState.onAfterUnlock = null;
      if (typeof cb === "function") cb();
    } catch (error) {
      $("vu-error").textContent = error.message;
      if (mode === "quick") {
        if (/passphrase/i.test(error.message) && state.credStatus) {
          state.credStatus.quickUnlockExpiresAt = null;
        }
        vaultUiState.unlockMode = "passphrase";
        updateVaultUnlockMode();
        $("vu-passphrase").focus();
      }
    } finally {
      vuUnlockInFlight = false;
      $("vu-submit").disabled = false;
      updateVaultUnlockMode();
    }
  });

  $("vu-init-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    $("vu-init-error").textContent = "";
    const pass = $("vu-init-pass").value;
    const confirm = $("vu-init-confirm").value;
    if (pass.length < 8) {
      $("vu-init-error").textContent =
        "Master passphrase must be at least 8 characters.";
      return;
    }
    if (pass !== confirm) {
      $("vu-init-error").textContent = "Passphrases do not match.";
      return;
    }
    try {
      const res = await vaultApi(
        "/api/vault/init",
        { passphrase: pass },
        { requireToken: false },
      );
      vaultUiState.token = res.vaultToken;
      vaultUiState.unlocked = true;
      if (res.status) state.credStatus = res.status;
      resetVaultIdleTimer();
      renderVaultLockButton();
      $("vu-init-pass").value = "";
      $("vu-init-confirm").value = "";
      await refreshVaultEntriesInApp();
      $("vu-title").textContent = "Save your recovery key";
      $("vu-init-form").hidden = true;
      $("vu-recovery-code").textContent = res.recoveryKey;
      $("vu-recovery-created").hidden = false;
      renderPageCredentialPanels();
    } catch (error) {
      $("vu-init-error").textContent = error.message;
    }
  });

  $("vu-copy-recovery").addEventListener("click", () => {
    navigator.clipboard.writeText($("vu-recovery-code").textContent || "").then(
      () => toast("Copied recovery key"),
    ).catch(() =>
      toast("Could not copy. Select the text and copy it instead.")
    );
  });

  $("vu-recovery-done").addEventListener("click", () => {
    $("vu-recovery-code").textContent = "";
    $("vault-unlock-dialog").close();
    toast("Local Vault created and unlocked");
    const cb = vaultUiState.onAfterUnlock;
    vaultUiState.onAfterUnlock = null;
    if (typeof cb === "function") cb();
  });

  for (const btn of $("ve-kind-row").querySelectorAll("[data-ve-kind]")) {
    btn.addEventListener("click", () => {
      $("ve-kind").value = btn.dataset.veKind;
      updateVeFormFields();
    });
  }

  $("ve-adv-toggle").addEventListener("click", () => {
    setVeAdvOpen($("ve-adv-box").hidden);
  });

  $("ve-url").addEventListener("input", updateVeFormFields);

  $("ve-page").addEventListener("change", updateVeFormFields);

  $("ve-toggle-pw").addEventListener("click", () => {
    const show = $("ve-pass").type === "password";
    setAppPwVisible($("ve-pass"), $("ve-toggle-pw"), show, "password");
  });

  $("ve-gen-pw").addEventListener("click", async () => {
    $("ve-error").textContent = "";
    try {
      const res = await vaultApi("/api/vault/generate", {});
      const gen = res.generated;
      $("ve-pass").value = gen.value;
      setAppPwVisible($("ve-pass"), $("ve-toggle-pw"), true, "password");
      $("ve-entropy").textContent =
        `${gen.value.length} chars · ${gen.entropyBits} bits`;
      $("ve-entropy").hidden = false;
    } catch (error) {
      $("ve-error").textContent = error.message;
    }
  });

  $("ve-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    $("ve-error").textContent = "";
    const kind = $("ve-kind").value;
    const isNote = kind === "sensitive-note";
    const isSecret = isDeveloperSecretKind(kind);
    const editId = $("ve-id").value || "";
    const rawUrl = $("ve-url").value.trim();
    const bindPageId = $("ve-page").value || "";
    if (!editId && !isNote && !$("ve-page-wrap").hidden && !bindPageId) {
      $("ve-error").textContent = isSecret
        ? "Choose the saved page this secret belongs with."
        : "Choose a saved page for this login.";
      return;
    }
    if (!isNote && rawUrl && !rawUrl.startsWith("https://")) {
      $("ve-error").textContent = isSecret
        ? "The URL must start with https://."
        : "Login URL must start with https://.";
      return;
    }
    const existing = editId
      ? vaultUiState.entries.find((e) => e.id === editId)
      : null;
    const approvedOrigins = existing?.approvedOrigins
      ? [...existing.approvedOrigins]
      : [];
    if (!isNote && rawUrl) {
      try {
        const u = new URL(rawUrl);
        const norm = u.port && u.port !== "443"
          ? `https://${u.hostname.toLowerCase()}:${u.port}`
          : `https://${u.hostname.toLowerCase()}`;
        if (!approvedOrigins.includes(norm)) approvedOrigins.push(norm);
      } catch {
        $("ve-error").textContent = "Enter a valid https:// login URL.";
        return;
      }
    }
    const rawLabel = isNote
      ? $("ve-note-label").value.trim()
      : $("ve-label").value.trim();
    const label = rawLabel || defaultVeLabel(kind, rawUrl, bindPageId);
    const rawPath = $("ve-path").value.trim();
    try {
      const res = await vaultApi("/api/vault/entries/upsert", {
        entry: {
          id: editId || ($("ve-form").dataset.draftId ??= crypto.randomUUID()),
          kind,
          label,
          username: isNote ? null : ($("ve-user").value.trim() || null),
          password: (isNote || isSecret || kind === "sso")
            ? null
            : ($("ve-pass").value || null),
          ...(isNote ? { secureNote: $("ve-note").value || null } : isSecret
            ? {
              secret: (kind === "ssh-key"
                ? $("ve-key").value
                : $("ve-token").value.trim()) || null,
            }
            : {
              totp: $("ve-totp").value.trim() || null,
              ...($("ve-form").dataset.hasNote
                ? { secureNote: $("ve-note").value || null }
                : {}),
            }),
          loginUrl: isNote ? null : (rawUrl || null),
          approvedOrigins: isNote ? [] : approvedOrigins,
          matchPathPrefix: (isNote || isSecret) ? null : (rawPath || null),
        },
        bindPageId: bindPageId || null,
        preferred: !editId && Boolean(bindPageId),
      });
      if (res?.status) state.credStatus = res.status;
      if (editId && editId === secureState.entryId) {
        const securePageId = secureState.pageId;
        clearSecureNote();
        secureState.pageId = securePageId;
      }
      await refreshVaultEntriesInApp();
      $("vault-entry-dialog").close();
      render();
      renderPageCredentialPanels();
      toast(editId ? "Updated entry in Local Vault" : "Saved to Local Vault");
    } catch (error) {
      $("ve-error").textContent = error.message;
    }
  });

  $("ve-delete-btn").addEventListener("click", async () => {
    const editId = $("ve-id").value;
    if (!editId) return;
    if (!vaultUiState.confirmDeleteArmed) {
      vaultUiState.confirmDeleteArmed = true;
      $("ve-delete-btn").textContent = "Confirm delete";
      return;
    }
    $("ve-error").textContent = "";
    try {
      const res = await vaultApi(
        `/api/vault/entries/${encodeURIComponent(editId)}/delete`,
        {},
      );
      if (res?.status) state.credStatus = res.status;
      vaultUiState.confirmDeleteArmed = false;
      if (editId && editId === secureState.entryId) {
        const securePageId = secureState.pageId;
        clearSecureNote();
        secureState.pageId = securePageId;
      }
      await refreshVaultEntriesInApp();
      $("vault-entry-dialog").close();
      render();
      renderPageCredentialPanels();
      toastDeleted(res.deletedId);
    } catch (error) {
      $("ve-error").textContent = error.message;
    }
  });

  $("vault-totp-setup-btn").addEventListener("click", () => {
    ensureVaultUnlockedThen(() => beginTotpSetupInSettings());
  });

  $("vault-totp-copy-secret").addEventListener("click", () => {
    navigator.clipboard.writeText(vaultUiState.pendingTotpSecret || "").then(
      () => toast("Copied authenticator setup key"),
    ).catch(() =>
      toast("Could not copy. Select the text and copy it instead.")
    );
  });

  $("vault-totp-cancel").addEventListener("click", () => {
    vaultUiState.pendingTotpSecret = "";
    renderTotpQr(null);
    $("vault-totp-secret-code").textContent = "";
    $("vault-totp-setup-box").hidden = true;
    $("vault-totp-setup-btn").hidden = false;
    $("vault-totp-verify-code").value = "";
    $("vault-totp-error").textContent = "";
  });

  $("vault-totp-setup-box").addEventListener("submit", async (event) => {
    event.preventDefault();
    $("vault-totp-error").textContent = "";
    const code = $("vault-totp-verify-code").value.trim();
    if (!/^\d{6}$/.test(code)) {
      $("vault-totp-error").textContent =
        "Enter the 6-digit code from your authenticator app.";
      return;
    }
    try {
      const res = await vaultApi("/api/vault/totp/enable", {
        secret: vaultUiState.pendingTotpSecret,
        code,
      });
      if (res?.status) state.credStatus = res.status;
      vaultUiState.pendingTotpSecret = "";
      renderTotpQr(null);
      $("vault-totp-secret-code").textContent = "";
      $("vault-totp-setup-box").hidden = true;
      $("vault-totp-verify-code").value = "";
      renderVaultSettingsDialog();
      toast("Authenticator app (TOTP) enabled");
    } catch (error) {
      $("vault-totp-error").textContent = error.message;
    }
  });

  $("vault-totp-disable-btn").addEventListener("click", () => {
    ensureVaultUnlockedThen(async () => {
      try {
        const res = await vaultApi("/api/vault/totp/disable", {});
        if (res?.status) state.credStatus = res.status;
        renderVaultSettingsDialog();
        toast("Authenticator app (TOTP) disabled");
      } catch (error) {
        toast(error.message);
      }
    });
  });

  $("vault-touchid-btn").addEventListener("click", () => {
    const turnOn = !state.credStatus?.touchIdEnabled;
    ensureVaultUnlockedThen(async () => {
      const btn = $("vault-touchid-btn");
      btn.disabled = true;
      if (turnOn) btn.textContent = "Approve…";
      try {
        const res = await vaultApi(
          turnOn ? "/api/vault/touchid/enable" : "/api/vault/touchid/disable",
          {},
        );
        if (res?.status) state.credStatus = res.status;
        toast(
          turnOn
            ? `${PRESENCE_NAME} unlock turned on`
            : `${PRESENCE_NAME} unlock turned off`,
        );
      } catch (error) {
        toast(error.message);
      } finally {
        btn.disabled = false;
        renderVaultSettingsDialog();
      }
    });
  });

  $("builtin-open-setup-btn").addEventListener("click", () => {
    openVaultUnlockDialog();
  });

  $("page-tab-edit").addEventListener("click", () => setDetailsPanel("page"));

  $("page-tab-notes").addEventListener("click", () => setDetailsPanel("notes"));

  $("page-tab-secure").addEventListener(
    "click",
    () => setDetailsPanel("secure"),
  );

  $("page-tab-logins").addEventListener(
    "click",
    () => setDetailsPanel("logins"),
  );

  $("pane-page-remove").addEventListener("click", () => {
    const tab = activeNoteTab();
    if (tab) openRemove(tab);
  });

  $("pane-page-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const tab = activeNoteTab();
    if (!tab) return;
    $("pane-page-error").textContent = "";
    const title = $("pane-page-title").value.trim();
    const url = $("pane-page-url").value.trim();
    const workspaceId = $("pane-page-workspace").value || tab.workspaceId;
    const category = canonicalEditorCategory(
      workspaceId,
      $("pane-page-category").value,
    );
    if (!title || !category) {
      $("pane-page-error").textContent = "A title and category are required.";
      return;
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      $("pane-page-error").textContent =
        "Enter a full URL, such as https://example.com.";
      return;
    }
    if (
      tab.url !== url && !["http:", "https:"].includes(parsed.protocol)
    ) {
      $("pane-page-error").textContent =
        "New URLs must start with http:// or https://.";
      return;
    }
    const next = structuredClone(state.data);
    const idx = findIndex(next, tab.libraryId);
    if (idx < 0) return;
    const page = next.tabs[idx];
    const formTags = $("pane-page-tags").value.split(",").map((t) => t.trim())
      .filter(Boolean);
    const nextPageSetting = !$("pane-page-open-target-wrap").hidden
      ? decodeOpenSetting($("pane-page-open-target").value)
      : normalizeOpenSetting(page.openTarget);
    if (
      nextPageSetting !== null &&
      nextPageSetting !== SYSTEM_TARGET_VALUE &&
      !isOpenTargetAvailable(
        nextPageSetting,
        state.browsers,
        state.browsersLoaded,
      )
    ) {
      $("pane-page-error").textContent =
        "Choose an available profile or switch to Inherit before saving.";
      return;
    }
    Object.assign(page, {
      workspaceId,
      title,
      url,
      category,
      tags: [...new Set(formTags)],
    });
    if (nextPageSetting === null) delete page.openTarget;
    else page.openTarget = nextPageSetting;
    delete page.pinned;
    try {
      await save(next, "Page updated");
      notesState.workspaceId = workspaceId;
      $("notes-drawer-title").textContent = title;
      $("notes-drawer-url").textContent = url;
      const pills = [];
      const ws = workspaceById(workspaceId);
      if (ws && state.workspaces.length > 1) {
        const wsPill = el("span", "notes-meta-pill");
        wsPill.append(workspaceDot(ws), el("span", "", ws.name));
        pills.push(wsPill);
      }
      if (category) {
        const catPill = el("span", "notes-meta-pill");
        catPill.append(dot(category), el("span", "", category));
        pills.push(catPill);
      }
      $("notes-meta-pills").replaceChildren(...pills);
      renderPageCredentialPanels();
    } catch (error) {
      $("pane-page-error").textContent = error.message;
    }
  });

  $("cred-provider-builtin").addEventListener("click", () => {
    updateCredentialConfig({ provider: "built-in" });
  });

  $("cred-provider-external").addEventListener("click", () => {
    updateCredentialConfig({ provider: "external" });
  });

  $("cred-manager-select").addEventListener("change", () => {
    updateCredentialConfig({
      provider: "external",
      externalManager: $("cred-manager-select").value,
    });
  });

  $("vault-clipboard-clear").addEventListener("change", () => {
    const seconds = Number($("vault-clipboard-clear").value);
    updateCredentialConfig(
      { clipboardClearSeconds: seconds },
      `Copied passwords now clear after ${seconds} seconds`,
    );
  });

  $("vault-breach-btn").addEventListener("click", () => {
    const enable = !state.credStatus?.breachCheck;
    updateCredentialConfig(
      { breachCheck: enable },
      enable
        ? "Breach check on. Run it from Password health"
        : "Breach check off",
    );
  });

  $("vault-agent-libraries").addEventListener("change", (event) => {
    const box = event.target;
    const ids = [
      ...$("vault-agent-libraries").querySelectorAll("input:checked"),
    ].map((input) => input.value);
    const name = box.closest("label")?.textContent || "this library";
    updateCredentialConfig(
      { agentSignInWorkspaces: ids },
      box.checked
        ? `Agents may now ask to sign in to pages in ${name}`
        : `Agent sign-in turned off for ${name}`,
    );
  });

  $("logins-override-select").addEventListener("change", () => {
    const val = $("logins-override-select").value;
    notesState.profileOverride = val ? val : null;
    $("logins-error").textContent = "";
  });

  for (const btn of document.querySelectorAll("[data-copy-cli]")) {
    btn.addEventListener("click", () => {
      navigator.clipboard.writeText(btn.dataset.copyCli || "").then(() => {
        toast("Copied command");
      }).catch(() =>
        toast("Could not copy. Select the text and copy it instead.")
      );
    });
  }

  $("builtin-refresh-status").addEventListener("click", () => {
    loadCredentialStatus().then(() => {
      renderVaultSettingsDialog();
      toast("Refreshed vault status");
    });
  });

  $("ext-link-kind").addEventListener("change", () => {
    $("ext-link-url-wrap").hidden =
      $("ext-link-kind").value === "sensitive-note";
  });

  $("external-link-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!notesState.pageId) return;
    $("logins-error").textContent = "";
    const kind = $("ext-link-kind").value;
    const label = $("ext-link-label").value.trim();
    const loginUrl = kind === "sensitive-note"
      ? null
      : $("ext-link-url").value.trim();
    const managerItemUri = $("ext-link-uri").value.trim() || null;
    const preferred = $("ext-link-preferred").checked;
    try {
      const res = await apiRequest("/api/credentials/external-links", {
        method: "POST",
        auth: true,
        body: {
          pageId: notesState.pageId,
          kind,
          manager: state.credStatus?.externalManager || "keepassxc",
          label,
          loginUrl,
          managerItemUri,
          preferred,
        },
        fallbackError: "Could not save association.",
      });
      if (res?.status) state.credStatus = res.status;
      notesState.externalLinks = await loadPageExternalLinks(notesState.pageId);
      $("ext-link-label").value = "";
      $("ext-link-uri").value = "";
      $("ext-link-preferred").checked = false;
      $("external-link-details").open = false;
      render();
      renderPageCredentialPanels();
      toast("Saved password manager association");
    } catch (error) {
      $("logins-error").textContent = error.message;
    }
  });

  $("notes-conflict-keep").addEventListener("click", () => {
    $("notes-conflict-banner").hidden = true;
    saveActiveNote({ immediate: true });
  });

  $("notes-conflict-reload").addEventListener("click", () => {
    if (notesState.latestServerVersion) {
      state.version = notesState.latestServerVersion;
    }
    const nextNote = notesState.latestServerNote ?? "";
    $("notes-editor").value = nextNote;
    notesState.lastSavedText = nextNote;
    notesState.conflict = false;
    $("notes-conflict-banner").hidden = true;
    renderNotesPreviewAndOutline();
    updateNotesFooter({ dirty: false });
    toast("Reloaded latest saved note");
  });

  $("notes-copy-md").addEventListener("click", () => {
    copy($("notes-editor").value, "Copied Markdown");
  });

  $("notes-export-md").addEventListener("click", () => {
    const tab = activeNoteTab();
    const text = $("notes-editor").value;
    const blob = new Blob([text], { type: "text/markdown; charset=utf-8" });
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = noteDownloadFilename(tab);
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    toast(`Exported ${a.download}`);
  });
}
