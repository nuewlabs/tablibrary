// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// The page pane: its tabs, page form, and login destinations.

import { hasNote } from "../notes.js";
import {
  decodeOpenTarget,
  formatOpenTarget,
  getCategoryOpenSetting,
  isOpenTargetAvailable,
  normalizeOpenSetting,
  normalizeOpenTarget,
  resolvePageOpenTarget,
} from "../open-targets.js";
import { canonicalUrlKey } from "../organizer.js";
import { formatSavedAge } from "../page-signals.js";
import { apiRequest } from "./data.js";
import { el, host, isPlainClick, toast } from "./dom.js";
import { iconSvg } from "./icons.js";
import { closeContextMenus } from "./menus.js";
import {
  activeNoteTab,
  saveActiveNote,
  setNotesMode,
  setNotesWide,
  updateNotesFooter,
} from "./notes-ui.js";
import {
  openSingleTab,
  openUrlsViaServer,
  populateOpenSettingSelect,
  savedExtensionId,
  sendExtensionMessage,
} from "./opening.js";
import { notesState, populateWorkspaceSelect } from "./page-editor.js";
import { dot } from "./page-rows.js";
import { closeSuggest } from "./palette.js";
import { render } from "./render.js";
import {
  activateSecureNote,
  clearSecureNote,
  flushSecureSave,
} from "./secure-notes.js";
import { $, IS_MAC, MOD_KEY, state } from "./state.js";
import {
  lockVaultInApp,
  openVaultUnlockDialog,
  pageCredentialTotal,
  renderPageCredentialPanels,
  setAppPwVisible,
  updateVaultUnlockMode,
  vaultUiState,
} from "./vault-ui.js";
import { workspaceById, workspaceDot } from "./workspaces.js";

export function loginPageIdsSet() {
  const counts = state.credStatus?.pageCounts || {};
  const set = new Set();
  for (const [pageId, entry] of Object.entries(counts)) {
    if (pageCredentialTotal(entry) > 0) set.add(pageId);
  }
  return set;
}

export function securePageIdsSet() {
  const counts = state.credStatus?.pageCounts || {};
  const set = new Set();
  for (const [pageId, entry] of Object.entries(counts)) {
    if (entry && entry.hasSensitiveNote) set.add(pageId);
  }
  return set;
}

export function openPageIdsSet() {
  const set = new Set();
  if (!state.openUrlKeys.size) return set;
  for (const tab of state.allTabs) {
    if (state.openUrlKeys.has(canonicalUrlKey(tab.url))) {
      set.add(tab.libraryId);
    }
  }
  return set;
}

export function renderVaultLockButton() {
  const btn = $("vault-lock-btn");
  if (!btn) return;
  const active = state.credStatus?.provider !== "external" &&
    Boolean(state.credStatus?.vaultInitialized);
  btn.hidden = !active;
  if (!active) return;
  const unlocked = Boolean(vaultUiState.unlocked);
  const shortcut = `${MOD_KEY}⇧L`;
  const label = unlocked ? "Vault lock" : "Vault unlock";
  btn.classList.toggle("is-unlocked", unlocked);
  btn.dataset.tip = `${label} · ${shortcut}`;
  btn.setAttribute("aria-label", label);
  btn.setAttribute(
    "aria-keyshortcuts",
    IS_MAC ? "Meta+Shift+L" : "Control+Shift+L",
  );
  if (unlocked) {
    btn.replaceChildren(iconSvg("lockOpen"), el("span", "vault-live-dot"));
  } else {
    btn.replaceChildren(iconSvg("lock"));
  }
}

export function toggleVaultLockInApp() {
  if (
    state.credStatus?.provider === "external" ||
    !state.credStatus?.vaultInitialized
  ) {
    return;
  }
  if (vaultUiState.unlocked) {
    lockVaultInApp();
  } else {
    openVaultUnlockDialog();
  }
}

export async function loadCredentialStatus() {
  try {
    const status = await apiRequest("/api/credentials/status", {
      fallbackError: "Unable to load credential status.",
    });
    state.credStatus = status;
    renderVaultLockButton();
    render();
    if (!$("notes-backdrop").hidden) {
      renderPageCredentialPanels();
    }
    return status;
  } catch {
    return null;
  }
}

export async function loadPageExternalLinks(pageId) {
  if (!pageId) return [];
  try {
    const res = await apiRequest(
      `/api/credentials/external-links?pageId=${encodeURIComponent(pageId)}`,
      { fallbackError: "Unable to load external links." },
    );
    return Array.isArray(res?.links) ? res.links : [];
  } catch {
    return [];
  }
}

export const PAGE_PANELS = ["logins", "notes", "secure", "page"];

export function setDetailsPanel(panel) {
  notesState.panel = PAGE_PANELS.includes(panel) ? panel : "notes";
  const isPage = notesState.panel === "page";
  const isLogins = notesState.panel === "logins";
  const isSecure = notesState.panel === "secure";
  $("page-tab-edit").setAttribute("aria-selected", String(isPage));
  $("page-tab-notes").setAttribute(
    "aria-selected",
    String(notesState.panel === "notes"),
  );
  $("page-tab-secure").setAttribute("aria-selected", String(isSecure));
  $("page-tab-logins").setAttribute("aria-selected", String(isLogins));
  $("page-panel-body").hidden = !isPage;
  $("notes-panel-body").hidden = notesState.panel !== "notes";
  $("secure-panel-body").hidden = !isSecure;
  $("logins-panel-body").hidden = !isLogins;
  if (isPage) {
    const tab = activeNoteTab();
    if (tab) populatePanePageForm(tab);
  } else if (isLogins || isSecure) {
    renderPageCredentialPanels();
  }
}

function populatePanePageForm(tab) {
  if (!tab) return;
  $("pane-page-title").value = tab.title || "";
  $("pane-page-url").value = tab.url || "";
  populateWorkspaceSelect($("pane-page-workspace"), tab.workspaceId, {
    showCategoryCounts: true,
  });
  $("pane-page-workspace-wrap").hidden = state.workspaces.length < 2;
  $("pane-page-category").value = tab.category || "Inbox";
  $("pane-page-tags").value = Array.isArray(tab.tags)
    ? tab.tags.join(", ")
    : "";
  const pageSetting = normalizeOpenSetting(tab.openTarget);
  populateOpenSettingSelect($("pane-page-open-target"), pageSetting, {
    inheritLabel: "Inherit",
  });
  const wsTarget = normalizeOpenTarget(
    workspaceById(tab.workspaceId)?.openTarget,
  );
  const catOwn = getCategoryOpenSetting(
    workspaceById(tab.workspaceId),
    tab.category || "Inbox",
  );
  $("pane-page-open-target-wrap").hidden = !state.browsers.length &&
    pageSetting === null && !wsTarget && catOwn === null;
  $("pane-page-error").textContent = "";
}

export function loginProfileTargetState(tab) {
  const ws = workspaceById(tab.workspaceId);
  const resolved = resolvePageOpenTarget(tab, ws);
  const intended = resolved.target;
  const available = isOpenTargetAvailable(
    intended,
    state.browsers,
    state.browsersLoaded,
  );
  return { intended, available, resolved };
}

function resolveLoginOpenDestination(tab) {
  const { intended, available } = loginProfileTargetState(tab);
  if (available) return { ok: true, target: intended, reuse: !intended };
  if (notesState.profileOverride !== null) {
    const chosen = decodeOpenTarget(notesState.profileOverride);
    return { ok: true, target: chosen, reuse: false };
  }
  return { ok: false, target: null };
}

export async function focusOpenTab(
  url,
  { fallbackUrls = [], matchOrigin = false } = {},
) {
  if (!globalThis.chrome?.runtime?.sendMessage) return false;
  try {
    const cleanFallbacks = [];
    for (const extra of fallbackUrls) {
      if (typeof extra !== "string" || !/^https?:/i.test(extra)) continue;
      try {
        cleanFallbacks.push(new URL(extra).href);
      } catch {
        // Ignore invalid fallback URLs.
      }
    }
    const { focused } = await sendExtensionMessage(savedExtensionId(), {
      type: "TAB_LIBRARY_FOCUS_URL",
      url: new URL(url).href,
      ...(cleanFallbacks.length ? { fallbackUrls: cleanFallbacks } : {}),
      ...(matchOrigin ? { matchOrigin: true } : {}),
    });
    return focused === true;
  } catch (error) {
    console.warn("Could not switch to an open tab:", error.message);
  }
  return false;
}

export async function openLoginDestination(url) {
  const tab = activeNoteTab();
  if (!tab) return;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    $("logins-error").textContent =
      "Login destination must be a valid HTTPS URL.";
    return;
  }
  if (parsed.protocol !== "https:") {
    $("logins-error").textContent = "Refused: login pages must use https://.";
    return;
  }
  const dest = resolveLoginOpenDestination(tab);
  if (!dest.ok) {
    $("logins-error").textContent =
      "Choose an available browser profile above before opening this login page.";
    $("logins-override-select").focus();
    return;
  }
  $("logins-error").textContent = "";
  const fallbackUrls = tab.url && /^https?:/i.test(tab.url) &&
      tab.url !== parsed.href
    ? [tab.url]
    : [];
  if (
    dest.reuse &&
    await focusOpenTab(parsed.href, { fallbackUrls, matchOrigin: true })
  ) {
    toast("Switched to the open login page (no credentials released)");
    return;
  }
  const label = dest.target
    ? formatOpenTarget(dest.target, state.browsers)
    : "System default";
  try {
    await openUrlsViaServer([parsed.toString()], {
      target: dest.target,
      targetLabel: label,
      silent: true,
    });
    toast(`Opened login page in ${label} (no credentials released)`);
  } catch (error) {
    $("logins-error").textContent = error.message;
  }
}

/** Shows the page's address, as a link when the browser can open it. */
export function renderPaneUrl(url = "") {
  const link = $("notes-drawer-url");
  link.textContent = url;
  link.dataset.tip = url;
  if (host(url).openable) link.href = url;
  else link.removeAttribute("href");
}

let paneTransition = 0;

async function flushPageDrafts() {
  do {
    if (!await saveActiveNote()) {
      setDetailsPanel("notes");
      return false;
    }
    if (!await flushSecureSave()) {
      setDetailsPanel("secure");
      return false;
    }
  } while (
    notesState.pageId && $("notes-editor").value !== notesState.lastSavedText
  );
  return true;
}

export async function openPageDetails(
  tab,
  { panel = "notes", opener = null, focusOpensIn = false } = {},
) {
  if (!tab) return;
  closeContextMenus();
  closeSuggest();
  const transition = ++paneTransition;
  if (!$("notes-backdrop").hidden) {
    if (notesState.pageId === tab.libraryId) {
      setDetailsPanel(panel);
      return;
    }
    if (!await flushPageDrafts() || transition !== paneTransition) return;
    tab = state.data.tabs.find((page) => page.libraryId === tab.libraryId);
    if (!tab) return;
  }
  clearTimeout(notesState.autosaveTimer);
  notesState.autosaveTimer = null;
  notesState.generation += 1;
  notesState.pageId = tab.libraryId;
  notesState.workspaceId = tab.workspaceId;
  notesState.opener = opener || document.activeElement;
  notesState.lastSavedText = typeof tab.notesMarkdown === "string"
    ? tab.notesMarkdown
    : "";
  notesState.updatedAt = tab.noteUpdatedAt || null;
  notesState.sessionSnapshotRecorded = false;
  notesState.saving = false;
  notesState.editCount = 0;
  notesState.nudgeDismissed = false;
  notesState.conflict = false;
  notesState.latestServerVersion = null;
  notesState.latestServerNote = null;
  notesState.profileOverride = null;
  notesState.externalLinks = [];

  $("notes-drawer-title").textContent = tab.title || tab.url || "Page details";
  renderPaneUrl(tab.url);
  $("notes-error").textContent = "";
  $("logins-error").textContent = "";
  $("notes-conflict-banner").hidden = true;
  $("notes-editor").value = notesState.lastSavedText;

  // Prefill external login URL with page origin when HTTPS.
  try {
    const parsed = new URL(tab.url || "");
    $("ext-link-url").value = parsed.protocol === "https:" ? parsed.origin : "";
  } catch {
    $("ext-link-url").value = "";
  }
  $("ext-link-label").value = "";
  $("ext-link-uri").value = "";
  $("ext-link-preferred").checked = false;

  const pills = [];
  const ws = workspaceById(tab.workspaceId);
  if (ws && state.workspaces.length > 1) {
    const wsPill = el("span", "notes-meta-pill");
    wsPill.append(workspaceDot(ws), el("span", "", ws.name));
    pills.push(wsPill);
  }
  if (tab.category) {
    const catPill = el("span", "notes-meta-pill");
    catPill.append(dot(tab.category), el("span", "", tab.category));
    pills.push(catPill);
  }
  const savedAge = formatSavedAge(tab.savedAt);
  if (savedAge) {
    const savedPill = el("span", "notes-meta-pill notes-saved-pill");
    savedPill.append(
      iconSvg("history"),
      el("span", "", `Saved ${savedAge.short} · ${savedAge.date}`),
    );
    pills.push(savedPill);
  }
  $("notes-meta-pills").replaceChildren(...pills);

  $("notes-backdrop").hidden = false;
  updateNotesFooter({ dirty: false });
  setDetailsPanel(panel);
  renderPageCredentialPanels();
  const generation = notesState.generation;
  loadPageExternalLinks(tab.libraryId).then((links) => {
    if (notesState.generation !== generation) return;
    notesState.externalLinks = links;
    renderPageCredentialPanels();
  });
  if (panel === "page") {
    if (focusOpensIn && !$("pane-page-open-target-wrap").hidden) {
      $("pane-page-open-target").focus();
    } else {
      $("pane-page-title").focus();
    }
  } else if (panel === "notes") {
    setNotesMode(notesState.lastSavedText.trim() ? "read" : "edit");
    if (notesState.mode === "read") {
      $("notes-mode-edit").focus();
    }
  } else {
    $(panel === "secure" ? "page-tab-secure" : "page-tab-logins").focus();
  }
}

// Opens Logins first, then Notes, then Secure notes, based on what the page has.
export function defaultPagePanel(tab) {
  const counts = state.credStatus?.pageCounts?.[tab.libraryId];
  if (pageCredentialTotal(counts)) return "logins";
  if (hasNote(tab)) return "notes";
  return counts?.hasSensitiveNote ? "secure" : "logins";
}

export async function closeNotesDrawer() {
  if ($("notes-backdrop").hidden) return;
  const transition = ++paneTransition;
  if (!await flushPageDrafts() || transition !== paneTransition) return;
  clearSecureNote();
  const opener = notesState.opener;
  $("notes-backdrop").hidden = true;
  notesState.generation += 1;
  notesState.pageId = null;
  notesState.workspaceId = null;
  notesState.opener = null;
  render();
  if (
    opener && typeof opener.focus === "function" && document.contains(opener)
  ) {
    opener.focus();
  }
}

/** Wires this feature's controls; called once at startup. */
export function initPagePane() {
  $("notes-close-btn").addEventListener("click", () => closeNotesDrawer());

  // Opens like the page's title in the list: in its profile, reusing a tab.
  $("notes-drawer-url").addEventListener("click", (event) => {
    const tab = activeNoteTab();
    if (!tab || !event.currentTarget.href || !isPlainClick(event)) return;
    event.preventDefault();
    openSingleTab(tab);
  });

  $("notes-expand-btn").addEventListener("click", () => {
    setNotesWide(!notesState.wide);
  });

  $("notes-mode-read").addEventListener("click", () => setNotesMode("read"));

  $("notes-mode-edit").addEventListener("click", () => setNotesMode("edit"));

  $("notes-mode-split").addEventListener("click", () => setNotesMode("split"));

  $("notes-preview").addEventListener("dblclick", () => setNotesMode("edit"));

  $("notes-save-now").addEventListener("click", () => {
    saveActiveNote({ immediate: true });
  });

  $("notes-nudge-secure").addEventListener("click", () => activateSecureNote());

  $("notes-nudge-dismiss").addEventListener("click", () => {
    notesState.nudgeDismissed = true;
    $("notes-secret-nudge").hidden = true;
  });

  // In-App Vault dialogs event listeners
  $("vu-toggle-pw").addEventListener("click", () => {
    const show = $("vu-passphrase").type === "password";
    setAppPwVisible($("vu-passphrase"), $("vu-toggle-pw"), show, "passphrase");
  });

  $("vu-init-toggle-pw").addEventListener("click", () => {
    const show = $("vu-init-pass").type === "password";
    setAppPwVisible(
      $("vu-init-pass"),
      $("vu-init-toggle-pw"),
      show,
      "passphrase",
    );
  });

  $("vu-toggle-recovery").addEventListener("click", () => {
    vaultUiState.unlockMode = vaultUiState.unlockMode === "passphrase"
      ? "recovery"
      : "passphrase";
    $("vu-error").textContent = "";
    updateVaultUnlockMode();
    $(vaultUiState.unlockMode === "recovery" ? "vu-recovery" : "vu-passphrase")
      .focus();
  });

  $("vu-totp").addEventListener("input", () => {
    const input = $("vu-totp");
    const digits = input.value.replace(/\D/g, "").slice(0, 6);
    if (input.value !== digits) input.value = digits;
    updateVaultUnlockMode();
    if (digits.length === 6 && $("vu-passphrase").value) {
      $("vu-unlock-form").requestSubmit();
    }
  });
}
