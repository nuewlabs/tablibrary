// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Vault state, entries, and login cards in the page pane.

import {
  encodeOpenTarget,
  formatOpenTarget,
  SYSTEM_TARGET_VALUE,
} from "../open-targets.js";
import { apiRequest } from "./data.js";
import { el, toast } from "./dom.js";
import { iconSvg, showIconTip, tipAnchor } from "./icons.js";
import { openTargetLabelText } from "./menus.js";
import {
  isDeveloperSecretKind,
  loginChoices,
  suggestedLogins,
} from "./login-links.js";
import { closeLoginPane, loginPaneOpen } from "./login-pane.js";
import { forgetLoginSearch } from "./logins-view.js";
import { activeNoteTab } from "./notes-ui.js";
import { notesState } from "./page-editor.js";
import {
  loadPasskeySites,
  passkeyHintText,
  passkeySupportFor,
} from "./passkeys.js";
import {
  loadCredentialStatus,
  loadPageExternalLinks,
  loginProfileTargetState,
  openLoginDestination,
  renderVaultLockButton,
  setDetailsPanel,
} from "./page-pane.js";
import { copy } from "./page-rows.js";
import {
  setPasswordHistory,
  updatePasswordHistoryVisibility,
} from "./password-history.js";
import { render } from "./render.js";
import { renderVaultBackup } from "./vault-backup.js";
import {
  clearSecureNote,
  flushSecureSave,
  renderSecureNote,
  secureState,
} from "./secure-notes.js";
import { $, PRESENCE_METHODS, PRESENCE_NAME, state } from "./state.js";
import {
  linkLogin,
  openLoginPicker,
  savedPageIds,
  unlinkButton,
} from "./vault-link.js";

// In-App Local Vault Session State (token held strictly in JS memory, never in storage/cookies)
export const vaultUiState = {
  token: "",
  unlocked: false,
  entries: [],
  unlockMode: "passphrase",
  onAfterUnlock: null,
  pendingTotpSecret: "",
  confirmDeleteArmed: false,
  idleTimer: null,
};

const MAX_SUGGESTED_LOGINS = 3;

function clearVaultUiSecrets() {
  vaultUiState.token = "";
  vaultUiState.unlocked = false;
  vaultUiState.entries = [];
  clearTimeout(vaultUiState.idleTimer);
  const securePageId = secureState.pageId;
  clearSecureNote();
  secureState.pageId = securePageId;
  closeLoginPane({ discard: true });
  blankEntryForm();
  $("vault-entry-dialog").close();
  $("vault-deleted-dialog").close();
  $("vault-link-dialog").close();
  renderVaultLockButton();
  forgetLoginSearch();
}

async function reconcileVaultSession() {
  const token = vaultUiState.token;
  if (!token || document.hidden) return;
  try {
    const status = await vaultApi("/api/vault/status", {});
    if (!status?.unlocked && token === vaultUiState.token) {
      clearVaultUiSecrets();
      renderPageCredentialPanels();
    }
  } catch (error) {
    console.warn("Could not check the local vault session:", error.message);
  }
}

export function resetVaultIdleTimer() {
  clearTimeout(vaultUiState.idleTimer);
  const seconds = Number(state.credStatus?.idleLockSeconds) || 300;
  vaultUiState.idleTimer = setTimeout(() => {
    if (!vaultUiState.unlocked) return;
    lockVaultInApp({ quiet: true });
    toast("Local Vault locked after inactivity");
  }, seconds * 1000);
}

export function setAppPwVisible(inputEl, btnEl, visible, noun) {
  inputEl.type = visible ? "text" : "password";
  setEyeToggleState(btnEl, visible, noun);
}

export function setEyeToggleState(btnEl, visible, noun) {
  const open = btnEl.querySelector(".eye-open");
  const off = btnEl.querySelector(".eye-off");
  if (open) open.hidden = visible;
  if (off) off.hidden = !visible;
  const label = visible ? `Hide ${noun}` : `Show ${noun}`;
  btnEl.removeAttribute("title");
  btnEl.dataset.tip = label;
  if (tipAnchor === btnEl) showIconTip(btnEl);
  btnEl.setAttribute("aria-label", label);
}

export async function vaultApi(path, body = {}, { requireToken = true } = {}) {
  const headers = { "Content-Type": "application/json" };
  const token = vaultUiState.token;
  if (requireToken && token) {
    headers["X-Vault-Token"] = token;
  }
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers,
    body: JSON.stringify(body),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (response.status === 401 && requireToken && token === vaultUiState.token) {
    clearVaultUiSecrets();
    renderPageCredentialPanels();
    throw new Error(data?.error || "Vault is locked. Unlock to continue.");
  }
  if (!response.ok) {
    throw new Error(
      data?.error || `Vault request failed (${response.status}).`,
    );
  }
  if (requireToken && path !== "/api/vault/lock") {
    if (token !== vaultUiState.token) {
      throw new Error("Vault session changed. Try again.");
    }
    if (token && path !== "/api/vault/status") resetVaultIdleTimer();
  }
  if (data?.warning) console.warn(data.warning);
  return data;
}

export async function refreshVaultEntriesInApp() {
  if (!vaultUiState.unlocked || !vaultUiState.token) return [];
  const token = vaultUiState.token;
  const res = await vaultApi("/api/vault/entries/list", {});
  if (token !== vaultUiState.token) return [];
  vaultUiState.entries = Array.isArray(res?.entries) ? res.entries : [];
  document.dispatchEvent(new Event("vault-entries-loaded"));
  return vaultUiState.entries;
}

export async function lockVaultInApp({ quiet = false } = {}) {
  if (!quiet && !await flushSecureSave()) {
    setDetailsPanel("secure");
    toast("Save your secure note before locking.");
    return;
  }
  const lock = vaultUiState.token ? vaultApi("/api/vault/lock", {}) : null;
  clearVaultUiSecrets();
  renderPageCredentialPanels();
  try {
    await lock;
    if (!quiet && !vaultUiState.unlocked) toast("Local Vault locked");
  } catch (error) {
    toast(
      `Cleared vault data from this page, but could not confirm lock: ${error.message}`,
    );
  }
}

export function openVaultUnlockDialog({ onAfterUnlock = null } = {}) {
  vaultUiState.onAfterUnlock = onAfterUnlock;
  vaultUiState.unlockMode = "passphrase";
  $("vu-error").textContent = "";
  $("vu-init-error").textContent = "";
  $("vu-passphrase").value = "";
  $("vu-totp").value = "";
  $("vu-recovery").value = "";
  $("vu-init-pass").value = "";
  $("vu-init-confirm").value = "";
  setAppPwVisible($("vu-passphrase"), $("vu-toggle-pw"), false, "passphrase");
  setAppPwVisible(
    $("vu-init-pass"),
    $("vu-init-toggle-pw"),
    false,
    "passphrase",
  );

  const initialized = Boolean(state.credStatus?.vaultInitialized);
  if (initialized && quickUnlockReady()) vaultUiState.unlockMode = "quick";
  $("vu-title").textContent = initialized
    ? "Unlock Local Vault"
    : "Create Local Vault";
  $("vu-unlock-form").hidden = !initialized;
  $("vu-init-form").hidden = initialized;
  $("vu-recovery-created").hidden = true;
  updateVaultUnlockMode();

  const dlg = $("vault-unlock-dialog");
  if (!dlg.open) dlg.showModal();
  if (!initialized) $("vu-init-pass").focus();
  else if (vaultUiState.unlockMode === "quick") {
    $("vu-unlock-form").requestSubmit();
  } else $("vu-passphrase").focus();
}

function quickUnlockReady() {
  const expiresAt = Number(state.credStatus?.quickUnlockExpiresAt || 0);
  return Boolean(state.credStatus?.touchIdEnabled) &&
    expiresAt * 1000 > Date.now();
}

function isoDateFromEpoch(seconds) {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

const VU_TOTP_HINT =
  "After your passphrase, enter the 6-digit code from your authenticator app. Unlocks when the 6th digit is entered.";

const VU_TOUCHID_HINT =
  `After your passphrase, approve with ${PRESENCE_METHODS}, or type the 6-digit code from your authenticator app.`;

export function vaultUnlockUsesTouchId() {
  const mode = vaultUiState.unlockMode;
  return mode === "quick" ||
    (mode === "passphrase" &&
      Boolean(
        state.credStatus?.totpEnabled && state.credStatus?.touchIdEnabled,
      ) &&
      !$("vu-totp").value);
}

export function updateVaultUnlockMode() {
  const mode = vaultUiState.unlockMode;
  const touchId = Boolean(
    state.credStatus?.totpEnabled && state.credStatus?.touchIdEnabled,
  );
  $("vu-quick-wrap").hidden = mode !== "quick";
  if (mode === "quick") {
    $("vu-quick-hint").textContent =
      `Approve with ${PRESENCE_METHODS}. Your master passphrase is needed again after ${
        isoDateFromEpoch(state.credStatus.quickUnlockExpiresAt)
      }.`;
  }
  $("vu-pass-wrap").hidden = mode !== "passphrase";
  $("vu-totp-wrap").hidden = mode !== "passphrase" ||
    !state.credStatus?.totpEnabled;
  $("vu-recovery-wrap").hidden = mode !== "recovery";
  $("vu-toggle-recovery").textContent = mode === "passphrase"
    ? "Use offline recovery key"
    : "Use master passphrase";
  $("vu-totp-label").textContent = touchId
    ? "Authenticator code (optional)"
    : "Authenticator code";
  $("vu-totp-hint").textContent = touchId ? VU_TOUCHID_HINT : VU_TOTP_HINT;
  $("vu-submit").textContent = vaultUnlockUsesTouchId()
    ? `Unlock with ${PRESENCE_NAME}`
    : "Unlock Vault";
}

export function ensureVaultUnlockedThen(fn) {
  if (vaultUiState.unlocked && vaultUiState.token) {
    fn();
  } else {
    openVaultUnlockDialog({ onAfterUnlock: fn });
  }
}

function savedPageTitle(pageId) {
  const page = (state.allTabs || []).find((tab) => tab.libraryId === pageId);
  return page ? page.title || page.url || "Untitled" : "";
}

export { isDeveloperSecretKind };

const KIND_NOUNS = {
  "sso": "SSO login",
  "sensitive-note": "secure note",
  "api-token": "API token",
  "ssh-key": "SSH key",
};

/** A pill naming what an entry is, or null for an ordinary login. */
export function credentialPill(kind) {
  const text = kind === "sso"
    ? "SSO"
    : isDeveloperSecretKind(kind)
    ? KIND_NOUNS[kind]
    : "";
  return text ? el("span", "notes-meta-pill", text) : null;
}

function kindNoun(kind) {
  return KIND_NOUNS[kind] || "login";
}

/** Logins plus API tokens and SSH keys linked to a page; all show in its
 * Logins tab. */
export function pageCredentialTotal(counts) {
  return (counts?.loginCount || 0) + (counts?.secretCount || 0);
}

/** "2 logins", "1 developer secret", or "1 login, 2 developer secrets". */
export function savedCountText(counts) {
  const logins = counts?.loginCount || 0;
  const secrets = counts?.secretCount || 0;
  return [
    logins ? `${logins} ${logins === 1 ? "login" : "logins"}` : "",
    secrets
      ? `${secrets} developer ${secrets === 1 ? "secret" : "secrets"}`
      : "",
  ].filter(Boolean).join(", ");
}

export function setVeAdvOpen(open) {
  const kind = $("ve-kind").value;
  const isNote = kind === "sensitive-note";
  $("ve-adv-toggle").hidden = isNote;
  $("ve-adv-box").hidden = isNote || !open;
  $("ve-adv-toggle").textContent = (open ? "▾ " : "▸ ") +
    (isDeveloperSecretKind(kind)
      ? "Label & where it's managed (optional)"
      : "Label, URL & path scope (optional)");
}

/** A `tablibrary run` command line that hands this entry to a command: an
 * environment variable named after the label for tokens, or a temporary
 * file path for SSH keys. */
export function runCommandFor(entry) {
  const fallback = entry.kind === "ssh-key" ? "SSH_KEY" : "API_TOKEN";
  let name = String(entry.label || "").toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || fallback;
  if (/^[0-9]/.test(name)) name = `_${name}`;
  const flag = entry.kind === "ssh-key" ? "--file" : "--env";
  return `tablibrary run ${flag} ${name}=${entry.id} -- `;
}

export function defaultVeLabel(kind, rawUrl, pageId) {
  const pageTitle = savedPageTitle(pageId);
  if (kind === "sensitive-note" || isDeveloperSecretKind(kind)) {
    const noun = kind === "sensitive-note" ? "Secure note" : KIND_NOUNS[kind];
    return pageTitle ? `${noun} — ${pageTitle.slice(0, 120)}` : noun;
  }
  if (pageTitle) return pageTitle.slice(0, 160);
  if (rawUrl) {
    try {
      return new URL(rawUrl).hostname;
    } catch {
      // fall through
    }
  }
  return kind === "sso" ? "SSO login" : "Saved login";
}

export function updateVeFormFields() {
  const kind = $("ve-kind").value;
  const isNote = kind === "sensitive-note";
  const isSso = kind === "sso";
  const isSecret = isDeveloperSecretKind(kind);
  const editing = Boolean($("ve-id").value);
  if (!editing) $("ve-title").textContent = `New ${kindNoun(kind)}`;
  $("ve-kind-row").hidden = isNote;
  for (const b of $("ve-kind-row").querySelectorAll("[data-ve-kind]")) {
    b.setAttribute("aria-pressed", String(b.dataset.veKind === kind));
    // A saved entry switches only within its family: login and SSO, or
    // API token and SSH key.
    b.hidden = editing &&
      isDeveloperSecretKind(b.dataset.veKind) !== isSecret;
  }
  $("ve-user-wrap").hidden = isNote;
  $("ve-user-label").textContent = isSecret
    ? "Account (optional)"
    : "Username or email";
  $("ve-user").placeholder = isSecret ? "e.g. ci-bot" : "name@example.com";
  $("ve-pass-wrap").hidden = isNote || isSso || isSecret;
  $("ve-token-wrap").hidden = kind !== "api-token";
  $("ve-key-wrap").hidden = kind !== "ssh-key";
  updatePasswordHistoryVisibility(kind);
  $("ve-totp-wrap").hidden = isNote || isSecret;
  $("ve-url-wrap").hidden = isNote;
  $("ve-url-label").textContent = isSecret
    ? "Where it's managed (HTTPS URL)"
    : "Approved HTTPS login URL";
  $("ve-path-wrap").hidden = isNote || isSecret;
  $("ve-note-label-wrap").hidden = !isNote;
  // Importing keeps a login's notes; its editor shows them when there are any.
  $("ve-note-wrap").hidden = !isNote &&
    (isSecret || !$("ve-form").dataset.hasNote);
  setVeAdvOpen(
    !isNote && (!$("ve-adv-box").hidden || (isSecret && !editing)),
  );
  const fallback = defaultVeLabel(kind, $("ve-url").value, $("ve-page").value);
  $("ve-label").placeholder = `Optional — defaults to "${fallback}"`;
  $("ve-note-label").placeholder = `Optional — defaults to "${fallback}"`;
}

/** Whether the entry form is on screen, in its dialog or the login pane. */
export const entryFormOpen = () =>
  $("vault-entry-dialog").open || loginPaneOpen();

/** Empties the entry form, so no secret stays in the page. */
export function blankEntryForm() {
  for (const field of $("ve-form").elements) {
    if (field.tagName !== "BUTTON") field.value = "";
  }
  $("ve-kind").value = "login";
  $("ve-form").dataset.hasNote = "";
  delete $("ve-form").dataset.draftId;
  setPasswordHistory();
  $("ve-error").textContent = "";
  $("ve-entropy").hidden = true;
  vaultUiState.confirmDeleteArmed = false;
  $("ve-delete-btn").textContent = "Delete";
  setAppPwVisible($("ve-pass"), $("ve-toggle-pw"), false, "password");
}

/** Fills the entry form with a saved entry, secrets included. */
export async function fillEntryForm(entryId, defaultPageId = "") {
  const { entry: full } = await vaultApi(
    `/api/vault/entries/${encodeURIComponent(entryId)}/reveal`,
    {},
  );
  blankEntryForm();
  const summary = vaultUiState.entries.find((e) => e.id === entryId);
  $("ve-id").value = full.id;
  $("ve-kind").value = full.kind || "login";
  $("ve-label").value = full.label || "";
  $("ve-note-label").value = full.label || "";
  $("ve-user").value = full.username || "";
  $("ve-pass").value = full.password || "";
  setPasswordHistory(full.id, full.previousPasswordCount || 0);
  $("ve-totp").value = full.totp || "";
  $("ve-token").value = full.kind === "api-token" ? full.secret || "" : "";
  $("ve-key").value = full.kind === "ssh-key" ? full.secret || "" : "";
  $("ve-note").value = full.secureNote || "";
  $("ve-form").dataset.hasNote = full.secureNote ? "1" : "";
  $("ve-url").value = full.loginUrl || full.approvedOrigins?.[0] || "";
  $("ve-path").value = full.matchPathPrefix || "";
  $("ve-page").value = defaultPageId || summary?.linkedPageIds?.[0] || "";
  $("ve-context-sub").hidden = true;
  $("ve-title").textContent = `Edit ${full.label}`;
  $("ve-submit").textContent = "Save changes";
  $("ve-delete-btn").hidden = false;
  // A login without a site can't fill, so its editor shows where to add one.
  setVeAdvOpen(full.kind === "login" && !$("ve-url").value);
  updateVeFormFields();
}

export async function openVaultEntryDialog({
  kind = "login",
  entryId = null,
  defaultPageId = "",
  defaultUrl = "",
} = {}) {
  if (!vaultUiState.unlocked) {
    openVaultUnlockDialog({
      onAfterUnlock: () =>
        openVaultEntryDialog({ kind, entryId, defaultPageId, defaultUrl }),
    });
    return;
  }
  if (entryId) {
    try {
      await fillEntryForm(entryId, defaultPageId);
    } catch (error) {
      toast(error.message);
      return;
    }
  } else {
    blankEntryForm();
    $("ve-kind").value = kind;
    const httpsDefault = defaultUrl && defaultUrl.startsWith("https://")
      ? defaultUrl
      : "";
    $("ve-url").value = httpsDefault;
    $("ve-page").value = defaultPageId;
    const pageTitle = savedPageTitle(defaultPageId);
    $("ve-context-sub").textContent = `For ${pageTitle.slice(0, 56)}`;
    $("ve-context-sub").hidden = !pageTitle;
    $("ve-submit").textContent = "Save";
    $("ve-delete-btn").hidden = true;
    setVeAdvOpen(
      kind !== "sensitive-note" &&
        (!httpsDefault || isDeveloperSecretKind(kind)),
    );
    updateVeFormFields();
  }

  const dlg = $("vault-entry-dialog");
  if (!dlg.open) dlg.showModal();
  const focusKind = $("ve-kind").value;
  if (focusKind === "sensitive-note") $("ve-note").focus();
  else if (focusKind === "api-token") $("ve-token").focus();
  else if (focusKind === "ssh-key") $("ve-key").focus();
  else $("ve-user").focus();
}

/** Copies a vault secret through the server, which clears the clipboard
 * after the configured delay unless something else was copied since. */
export async function copyVaultSecret(request, noun) {
  const res = await vaultApi("/api/vault/clipboard/copy", request);
  toast(`Copied ${noun} · clears in ${res.clearAfterSeconds}s`);
}

async function copyVaultEntrySecret(entryId, field, noun = "") {
  try {
    if (field !== "username") {
      const nouns = { note: "secure note", totp: "one-time code" };
      await copyVaultSecret(
        { entryId, field: field === "note" ? "secureNote" : field },
        noun || nouns[field] || field,
      );
      return;
    }
    const res = await vaultApi(
      `/api/vault/entries/${encodeURIComponent(entryId)}/reveal`,
      {},
    );
    if (!res.entry?.username) {
      toast("No username stored on this entry");
      return;
    }
    await navigator.clipboard.writeText(res.entry.username);
    toast("Copied username");
  } catch (error) {
    toast(error.message);
  }
}

function isRedundantPageLabel(label, pageTitle, pageHost, loginHost) {
  const norm = String(label || "").trim().toLowerCase();
  if (!norm) return true;
  if (pageTitle && norm === String(pageTitle).trim().toLowerCase()) {
    return true;
  }
  if (pageHost && norm === pageHost.toLowerCase()) return true;
  if (loginHost && norm === loginHost.toLowerCase()) return true;
  return false;
}

/** A card for one vault entry in its page's list. */
export function buildAppVaultCard(entry, pageTab) {
  const host = shortHostDisplay(
    entry.loginUrl || entry.approvedOrigins?.[0] || "",
  );
  const pageHost = shortHostDisplay(pageTab.url || "");
  const username = String(entry.username || "").trim();
  const rawLabel = String(entry.label || "").trim();

  const customLabel = rawLabel && rawLabel !== username &&
      !isRedundantPageLabel(rawLabel, pageTab.title, pageHost, host)
    ? rawLabel
    : "";
  const diffHost = host && host.toLowerCase() !== pageHost.toLowerCase()
    ? host
    : "";
  const isSecret = isDeveloperSecretKind(entry.kind);
  const primaryText = isSecret
    ? rawLabel || KIND_NOUNS[entry.kind]
    : username || customLabel ||
      (entry.kind === "sso" ? "SSO login" : "Saved login");
  const subParts = isSecret ? [username, diffHost].filter(Boolean) : [
    username ? customLabel : "",
    diffHost,
    entry.matchPathPrefix || "",
  ].filter(Boolean);

  const card = el("div", "external-link-card");
  const row = el("div", "login-card-row");
  const meta = el("div", "login-card-meta");
  const title = el("span", "login-card-title");
  title.append(el("span", "login-card-title-text", primaryText));
  const pill = credentialPill(entry.kind);
  if (pill) title.append(pill);
  meta.append(title);
  if (subParts.length) {
    meta.append(el("span", "login-card-sub", subParts.join(" · ")));
  }
  row.append(meta, entryActions(entry, { pageTab }));
  card.append(row);
  return card;
}

/** Icon buttons for one vault entry. On a page's own list (`pageTab`) it can
 * be edited and unlinked. In the Logins view, where its row opens the login
 * pane, `onLink` picks a page for it. */
export function entryActions(entry, { pageTab = null, onLink = null } = {}) {
  const isSecret = isDeveloperSecretKind(entry.kind);
  const isNote = entry.kind === "sensitive-note";
  const actions = el("div", "login-card-actions");
  const iconAct = (svg, label, onClick) => {
    const btn = el("button", "app-pw-icon");
    btn.type = "button";
    btn.dataset.tip = label;
    btn.setAttribute("aria-label", label);
    btn.append(svg);
    btn.addEventListener("click", onClick);
    return btn;
  };
  if (isSecret) {
    const noun = KIND_NOUNS[entry.kind];
    actions.append(
      iconAct(
        iconSvg("key"),
        `Copy ${noun}`,
        () => copyVaultEntrySecret(entry.id, "secret", noun),
      ),
      iconAct(
        iconSvg("terminal"),
        "Copy run command",
        async () => {
          try {
            await navigator.clipboard.writeText(runCommandFor(entry));
            toast("Copied run command · add your command after --");
          } catch (error) {
            toast(error.message);
          }
        },
      ),
    );
  }
  if (isNote) {
    actions.append(
      iconAct(
        iconSvg("copy"),
        "Copy secure note",
        () => copyVaultEntrySecret(entry.id, "note"),
      ),
    );
  }
  if (entry.username && !isSecret) {
    actions.append(
      iconAct(
        iconSvg("copy"),
        "Copy username",
        () => copyVaultEntrySecret(entry.id, "username"),
      ),
    );
  }
  if (entry.kind === "login") {
    actions.append(
      iconAct(
        iconSvg("key"),
        "Copy password",
        () => copyVaultEntrySecret(entry.id, "password"),
      ),
    );
  }
  if (entry.hasTotp) {
    actions.append(
      iconAct(
        iconSvg("timer"),
        "Copy one-time code",
        () => copyVaultEntrySecret(entry.id, "totp"),
      ),
    );
  }
  if (pageTab) {
    actions.append(
      iconAct(
        iconSvg("edit"),
        isSecret ? `Edit ${KIND_NOUNS[entry.kind]}` : "Edit login",
        () =>
          openVaultEntryDialog({
            kind: entry.kind,
            entryId: entry.id,
            defaultPageId: pageTab.libraryId,
          }),
      ),
      unlinkButton(entry, pageTab),
    );
  }
  if (onLink) {
    actions.append(iconAct(iconSvg("link"), "Link to page…", onLink));
  }
  return actions;
}

/** Same-site logins not linked to this page yet, each one click from it. */
function loginSuggestions(page) {
  const found = suggestedLogins(vaultUiState.entries, page, savedPageIds())
    .slice(0, MAX_SUGGESTED_LOGINS);
  if (!found.length) return [];
  const rows = found.map((entry) => {
    const row = el("div", "login-suggestion");
    const meta = el("div", "login-card-meta");
    const title = el("span", "login-card-title");
    const name = entry.username || entry.label;
    title.append(el("span", "login-card-title-text", name));
    const pill = credentialPill(entry.kind);
    if (pill) title.append(pill);
    meta.append(title);
    if (entry.label && entry.label !== name) {
      meta.append(el("span", "login-card-sub", entry.label));
    }
    const link = el("button", "button small", "Link");
    link.type = "button";
    link.setAttribute("aria-label", `Link ${name} to this page`);
    link.addEventListener("click", async () => {
      link.disabled = true;
      try {
        await linkLogin(entry, page);
      } catch (error) {
        link.disabled = false;
        toast(error.message);
      }
    });
    row.append(meta, link);
    return row;
  });
  return [
    el("h3", "logins-sec-label login-suggest-head", "Saved for this site"),
    ...rows,
  ];
}

export function renderVaultSettingsDialog() {
  const status = state.credStatus || {
    provider: "built-in",
    externalManager: "keepassxc",
    externalManagerName: "KeePassXC",
    vaultInitialized: false,
    totpEnabled: false,
    nativeHostInstalled: false,
  };
  const isBuiltIn = status.provider !== "external";
  $("cred-provider-builtin").setAttribute("aria-pressed", String(isBuiltIn));
  $("cred-provider-external").setAttribute("aria-pressed", String(!isBuiltIn));
  $("cred-manager-row").hidden = isBuiltIn;
  $("cred-manager-select").value = status.externalManager || "keepassxc";
  $("vault-settings-builtin-box").hidden = !isBuiltIn;
  const clearSeconds = String(status.clipboardClearSeconds || 30);
  const clearSelect = $("vault-clipboard-clear");
  if (![...clearSelect.options].some((o) => o.value === clearSeconds)) {
    clearSelect.append(new Option(`${clearSeconds} seconds`, clearSeconds));
  }
  clearSelect.value = clearSeconds;
  const setupReady = Boolean(
    status.vaultInitialized && status.nativeHostInstalled,
  );
  $("vault-cli-setup-box").hidden = setupReady;
  const initPill = $("vault-status-init");
  initPill.textContent = status.vaultInitialized
    ? "Initialized"
    : "Not initialized yet";
  initPill.classList.toggle("is-ok", Boolean(status.vaultInitialized));
  const totpPill = $("vault-status-totp");
  totpPill.textContent = status.totpEnabled ? "Enabled" : "Off";
  totpPill.classList.toggle("is-ok", Boolean(status.totpEnabled));
  $("vault-totp-setup-btn").hidden = !status.vaultInitialized ||
    Boolean(status.totpEnabled) || !$("vault-totp-setup-box").hidden;
  $("vault-totp-disable-btn").hidden = !status.totpEnabled;
  $("vault-touchid-row").hidden = !status.vaultInitialized ||
    !(status.touchIdAvailable || status.touchIdEnabled);
  $("vault-touchid-note").textContent = !status.touchIdEnabled
    ? "Master passphrase needed at least every 30 days."
    : status.quickUnlockExpiresAt
    ? `Master passphrase needed again after ${
      isoDateFromEpoch(status.quickUnlockExpiresAt)
    }.`
    : "Unlock once with your master passphrase to resume.";
  const touchIdPill = $("vault-status-touchid");
  touchIdPill.textContent = status.touchIdEnabled ? "On" : "Off";
  touchIdPill.classList.toggle("is-ok", Boolean(status.touchIdEnabled));
  $("vault-touchid-btn").textContent = status.touchIdEnabled
    ? "Turn off"
    : "Turn on";
  const hostPill = $("vault-status-host");
  hostPill.textContent = status.nativeHostInstalled
    ? "Installed"
    : "Not installed yet";
  hostPill.classList.toggle("is-ok", Boolean(status.nativeHostInstalled));
  const breachPill = $("vault-status-breach");
  breachPill.textContent = status.breachCheck ? "On" : "Off";
  breachPill.classList.toggle("is-ok", Boolean(status.breachCheck));
  $("vault-breach-btn").textContent = status.breachCheck
    ? "Turn off"
    : "Turn on";
  renderVaultBackup(status);
  renderAgentSignInLibraries(status);
}

/**
 * Per-library switches letting AI agents sign in through TabLibrary's MCP
 * server. Each sign-in still needs the user's approval with the platform's
 * presence check, so the row only appears where that check exists.
 */
function renderAgentSignInLibraries(status) {
  const row = $("vault-agent-row");
  row.hidden = !status.vaultInitialized || !status.touchIdAvailable;
  $("vault-agent-log-row").hidden = row.hidden;
  if (row.hidden) return;
  $("vault-agent-note").textContent =
    `Each sign-in asks for ${PRESENCE_NAME} in the browser. Agents never see the password.`;
  const enabled = new Set(status.agentSignInWorkspaces || []);
  const list = $("vault-agent-libraries");
  list.replaceChildren();
  const libraries = state.workspaces.filter((ws) =>
    !ws.keepOutOfAi && (!ws.archived || enabled.has(ws.id))
  );
  if (!libraries.length) {
    list.append(el("span", "vault-form-hint", "No libraries yet"));
    return;
  }
  for (const ws of libraries) {
    const label = el("label", "agent-library-option");
    const box = el("input");
    box.type = "checkbox";
    box.value = ws.id;
    box.checked = enabled.has(ws.id);
    label.append(box, el("span", "", ws.name || "Untitled library"));
    list.append(label);
  }
}

function shortHostDisplay(rawUrl) {
  if (!rawUrl) return "";
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return rawUrl;
  }
}

export function openVaultSettingsDialog() {
  renderVaultSettingsDialog();
  loadCredentialStatus().then(() => renderVaultSettingsDialog()).catch(
    () => {},
  );
  const dlg = $("vault-settings-dialog");
  if (!dlg.open) dlg.showModal();
}

async function renderPasskeyHint(tab) {
  const hint = $("logins-passkey-hint");
  const support = passkeySupportFor(tab.url, await loadPasskeySites());
  if (activeNoteTab()?.libraryId !== tab.libraryId) return;
  hint.hidden = !support;
  if (!support) return;
  $("logins-passkey-text").textContent = passkeyHintText(support);
  const docs = $("logins-passkey-docs");
  docs.hidden = !support.docs;
  if (support.docs) docs.href = support.docs;
  else docs.removeAttribute("href");
}

export function renderPageCredentialPanels() {
  const tab = activeNoteTab();
  if (!tab) return;
  const status = state.credStatus || {
    provider: "built-in",
    externalManager: "keepassxc",
    externalManagerName: "KeePassXC",
    vaultInitialized: false,
    totpEnabled: false,
    nativeHostInstalled: false,
    pageCounts: {},
    pageEntries: {},
  };
  renderVaultSettingsDialog();
  const isBuiltIn = status.provider !== "external";
  const pageCount = status.pageCounts?.[tab.libraryId] || {
    loginCount: 0,
    hasSensitiveNote: false,
  };
  const savedCount = pageCredentialTotal(pageCount);
  const linkedEntries = Array.isArray(status.pageEntries?.[tab.libraryId])
    ? status.pageEntries[tab.libraryId]
    : [];
  const linkedLogins = linkedEntries.filter((e) => e.kind !== "sensitive-note");
  const linkedNotes = linkedEntries.filter((e) => e.kind === "sensitive-note");
  const pill = $("page-tab-logins-count");
  if (savedCount > 0) {
    pill.hidden = false;
    pill.textContent = String(savedCount);
  } else {
    pill.hidden = true;
  }

  $("logins-builtin-view").hidden = !isBuiltIn;
  $("logins-external-view").hidden = isBuiltIn;
  $("vault-setup-banner").hidden = true;
  renderPasskeyHint(tab);

  const { intended, available } = loginProfileTargetState(tab);
  const profileDisplay = openTargetLabelText(intended);
  const warnBox = $("logins-profile-warn");
  if (!available) {
    warnBox.hidden = false;
    $("logins-profile-warn-title").textContent =
      `Intended profile unavailable: ${profileDisplay}.`;
    const select = $("logins-override-select");
    const opts = [el("option", "", "Choose an available profile…")];
    opts[0].value = "";
    const sysOpt = el("option", "", "System default browser");
    sysOpt.value = SYSTEM_TARGET_VALUE;
    opts.push(sysOpt);
    for (const browser of state.browsers) {
      if (browser.profiles?.length) {
        for (const p of browser.profiles) {
          const t = { browserId: browser.id, profileId: p.id };
          const o = el("option", "", formatOpenTarget(t, state.browsers));
          o.value = encodeOpenTarget(t);
          opts.push(o);
        }
      } else {
        const t = { browserId: browser.id };
        const o = el("option", "", formatOpenTarget(t, state.browsers));
        o.value = encodeOpenTarget(t);
        opts.push(o);
      }
    }
    select.replaceChildren(...opts);
    select.value = notesState.profileOverride ?? "";
  } else {
    warnBox.hidden = true;
    notesState.profileOverride = null;
  }

  // Built-in Local Vault Logins tab — Add login template + linked logins
  if (isBuiltIn) {
    const list = $("builtin-links-list");
    const nodes = [];
    const addCard = el("button", "login-add-card");
    addCard.id = "logins-add-btn";
    addCard.type = "button";
    addCard.append(iconSvg("plus"), el("span", "", "Add login"));
    addCard.addEventListener("click", () =>
      openVaultEntryDialog({
        kind: "login",
        defaultPageId: tab.libraryId,
        defaultUrl: tab.url || "",
      }));
    const addRow = el("div", "login-add-row");
    addRow.append(addCard);
    const choices = loginChoices(vaultUiState.entries, tab, savedPageIds());
    if (
      status.vaultInitialized &&
      (!vaultUiState.unlocked || Object.values(choices).some((c) => c.length))
    ) {
      const linkCard = el("button", "login-add-card");
      linkCard.id = "logins-link-btn";
      linkCard.type = "button";
      linkCard.append(iconSvg("link"), el("span", "", "Link login"));
      linkCard.addEventListener("click", () => openLoginPicker(tab));
      addRow.append(linkCard);
    }
    nodes.push(addRow);

    const unlockedLogins = vaultUiState.unlocked
      ? vaultUiState.entries.filter((e) =>
        e.kind !== "sensitive-note" &&
        Array.isArray(e.linkedPageIds) &&
        e.linkedPageIds.includes(tab.libraryId)
      )
      : [];

    if (vaultUiState.unlocked) {
      if (!unlockedLogins.length) {
        nodes.push(
          el("p", "logins-empty-inline", "No logins saved for this page yet."),
        );
      } else {
        for (const entry of unlockedLogins) {
          nodes.push(buildAppVaultCard(entry, tab));
        }
      }
      nodes.push(...loginSuggestions(tab));
    } else if (!linkedLogins.length) {
      const msg = savedCount > 0
        ? `${savedCountText(pageCount)} saved. Unlock to view or manage.`
        : "No logins saved for this page yet.";
      nodes.push(el("p", "logins-empty-inline", msg));
    } else {
      const pageHost = shortHostDisplay(tab.url || "");
      for (const item of linkedLogins) {
        const card = el("div", "external-link-card");
        const row = el("div", "login-card-row");
        const host = shortHostDisplay(
          item.loginUrl || item.approvedOrigins?.[0] || "",
        );
        const rawLabel = String(item.label || "").trim();
        const customLabel = rawLabel &&
            !isRedundantPageLabel(rawLabel, tab.title, pageHost, host)
          ? rawLabel
          : "";
        const diffHost = host && host.toLowerCase() !== pageHost.toLowerCase()
          ? host
          : "";
        const itemIsSecret = isDeveloperSecretKind(item.kind);
        const primaryText = itemIsSecret
          ? rawLabel || KIND_NOUNS[item.kind]
          : customLabel ||
            (item.kind === "sso" ? "SSO login" : "Saved login");
        const meta = el("div", "login-card-meta");
        const title = el("span", "login-card-title");
        title.append(el("span", "login-card-title-text", primaryText));
        if (item.kind === "sso" || itemIsSecret) {
          title.append(
            el(
              "span",
              "notes-meta-pill",
              itemIsSecret ? KIND_NOUNS[item.kind] : "SSO",
            ),
          );
        }
        const subParts = [
          diffHost,
          itemIsSecret ? "" : item.matchPathPrefix || "",
          "Locked",
        ].filter(Boolean);
        meta.append(title, el("span", "login-card-sub", subParts.join(" · ")));
        const actions = el("div", "login-card-actions");
        const unlockBtn = el("button", "app-pw-icon");
        unlockBtn.type = "button";
        unlockBtn.dataset.tip = "Vault unlock";
        unlockBtn.setAttribute("aria-label", "Vault unlock");
        unlockBtn.append(iconSvg("lock"));
        unlockBtn.addEventListener("click", () => openVaultUnlockDialog());
        actions.append(unlockBtn);
        row.append(meta, actions);
        card.append(row);
        nodes.push(card);
      }
    }
    list.replaceChildren(...nodes);
  }

  renderSecureNote({ tab, status, linkedNotes, pageCount });

  // External manager links list inside Logins panel
  if (!isBuiltIn) {
    const list = $("external-links-list");
    const loginLinks = notesState.externalLinks.filter(
      (l) => l.kind === "login" || l.kind === "sso",
    );
    if (!loginLinks.length) {
      const empty = el(
        "p",
        "field-note",
        `No ${
          status.externalManagerName || "manager"
        } logins linked to this page yet. Add an association below to open the approved login page in the right profile.`,
      );
      list.replaceChildren(empty);
    } else {
      const pageHost = shortHostDisplay(tab.url || "");
      list.replaceChildren(
        ...loginLinks.map((link) => {
          const card = el("div", "external-link-card");
          const row = el("div", "login-card-row");
          const meta = el("div", "login-card-meta");
          const title = el("span", "login-card-title");
          if (link.loginUrl) {
            const titleBtn = el("button", "login-card-title-btn");
            titleBtn.type = "button";
            titleBtn.dataset.tip = "Open login";
            titleBtn.append(el("span", "login-card-title-text", link.label));
            titleBtn.addEventListener(
              "click",
              () => openLoginDestination(link.loginUrl),
            );
            title.append(titleBtn);
          } else {
            title.append(el("span", "login-card-title-text", link.label));
          }
          if (link.kind === "sso") {
            title.append(el("span", "notes-meta-pill", "SSO"));
          }
          const host = shortHostDisplay(link.loginUrl || "");
          const diffHost = host && host.toLowerCase() !== pageHost.toLowerCase()
            ? host
            : "";
          const subParts = [
            diffHost,
            status.externalManagerName || "Manager",
          ].filter(Boolean);
          meta.append(
            title,
            el("span", "login-card-sub", subParts.join(" · ")),
          );
          const actions = el("div", "login-card-actions");
          if (link.managerItemUri) {
            const copyRef = el("button", "app-pw-icon");
            copyRef.type = "button";
            copyRef.dataset.tip = "Copy manager link";
            copyRef.setAttribute("aria-label", "Copy manager link");
            copyRef.append(iconSvg("copy"));
            copyRef.addEventListener(
              "click",
              () => copy(link.managerItemUri, "Manager item link copied"),
            );
            actions.append(copyRef);
          }
          const unlinkBtn = el("button", "app-pw-icon is-danger");
          unlinkBtn.type = "button";
          unlinkBtn.dataset.tip = "Unlink login";
          unlinkBtn.setAttribute("aria-label", "Unlink login");
          unlinkBtn.append(iconSvg("trash"));
          unlinkBtn.addEventListener(
            "click",
            () => deleteExternalLinkById(link.id),
          );
          actions.append(unlinkBtn);
          row.append(meta, actions);
          card.append(row);
          return card;
        }),
      );
    }
  }
}

export async function updateCredentialConfig(patch, successMessage = "") {
  $("logins-error").textContent = "";
  try {
    const status = await apiRequest("/api/credentials/config", {
      method: "PUT",
      auth: true,
      body: patch,
      fallbackError: "Could not update credential settings.",
    });
    state.credStatus = status;
    if (notesState.pageId && status.provider === "external") {
      notesState.externalLinks = await loadPageExternalLinks(notesState.pageId);
    }
    render();
    renderVaultSettingsDialog();
    renderPageCredentialPanels();
    toast(
      successMessage ||
        (status.provider === "built-in"
          ? "Switched to Built-in Local Vault"
          : `Switched to ${status.externalManagerName}`),
    );
  } catch (error) {
    $("logins-error").textContent = error.message;
  }
}

export async function deleteExternalLinkById(linkId) {
  $("logins-error").textContent = "";
  try {
    const res = await apiRequest(
      `/api/credentials/external-links/${encodeURIComponent(linkId)}`,
      {
        method: "DELETE",
        auth: true,
        fallbackError: "Could not unlink entry.",
      },
    );
    if (res?.status) state.credStatus = res.status;
    notesState.externalLinks = notesState.externalLinks.filter(
      (l) => l.id !== linkId,
    );
    render();
    renderPageCredentialPanels();
    toast("Unlinked association (manager entry untouched)");
  } catch (error) {
    $("logins-error").textContent = error.message;
  }
}

/** Wires this feature's controls; called once at startup. */
export function initVaultUi() {
  globalThis.addEventListener("focus", reconcileVaultSession);

  document.addEventListener("visibilitychange", reconcileVaultSession);
}
