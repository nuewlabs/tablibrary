// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Loading vault state, the page's logins and secure notes, and vault setup.

import { VAULT_OPTIONAL_PERMISSIONS } from "../vault-bridge.js";
import {
  detectPageLoginContext,
  renderCaptureBanner,
  resolveCaptureAgainstVault,
} from "./capture.js";
import { openLoginForm } from "./login-form.js";
import {
  describeLoginRow,
  fillTip,
  hostOf,
  pageEntries,
  secureNoteSubtitle,
  vaultLockButton,
  vaultStage,
  vaultStateLabel,
} from "./model.js";
import {
  applyPendingBinds,
  pageTitle,
  renderNotes,
  renderPageCard,
} from "./page.js";
import { openSecureView } from "./secure-note.js";
import { $, state, vaultReady, vaultUnlocked } from "./state.js";
import { renderLocked, startUnlock } from "./unlock.js";
import {
  clearStatus,
  copySecret,
  copyText,
  icon,
  iconButton,
  onClick,
  send,
  showStatus,
  showView,
} from "./ui.js";

async function listEntries() {
  const res = await send({ type: "VAULT_LIST_ALL" });
  return Array.isArray(res.entries) ? res.entries : [];
}

export async function reloadEntries() {
  state.vault.entries = await listEntries();
  renderVault();
}

/** Reloads vault status, the saved page, and entries, then redraws the popup. */
export async function refresh() {
  let status = null;
  try {
    status = await send({ type: "VAULT_STATUS" });
  } catch (error) {
    console.warn("Could not read the Local Vault status:", error);
  }
  state.vault.status = status;
  state.vault.stage = vaultStage(status);
  $("automonitor-toggle").checked = Boolean(status?.autoMonitorEnabled);
  $("settings-vault-state").textContent = vaultStateLabel(state.vault.stage);

  const lookUpPage = vaultReady() && state.tab.isWebPage;
  state.page = { context: null, known: false };
  if (lookUpPage) {
    try {
      const res = await send({
        type: "VAULT_PAGE_CONTEXT",
        pageUrl: state.tab.url,
      });
      state.page = { context: res.page || null, known: true };
    } catch (error) {
      console.warn("Could not look up this page in TabLibrary:", error);
    }
  }

  state.vault.entries = [];
  state.capture.detection = null;
  state.capture.pending = null;
  state.capture.updateTarget = null;
  if (lookUpPage) await detectPageLoginContext();
  if (vaultUnlocked()) {
    state.vault.entries = await listEntries();
    if (await applyPendingBinds()) state.vault.entries = await listEntries();
    await resolveCaptureAgainstVault();
  }

  renderPageCard();
  renderNotes();
  renderVault();
}

// ---------- Rows ----------

async function fillLogin(entry, { trust = false } = {}) {
  clearStatus();
  const origin = state.tab.httpsOrigin;
  try {
    if (trust) {
      await send({
        type: "VAULT_APPROVE_ORIGIN",
        entryId: entry.id,
        originUrl: origin,
      });
    }
    const outcome = await send({
      type: "VAULT_FILL_ACTIVE_TAB",
      entryId: entry.id,
      expectedOrigin: origin,
    });
    const parts = [
      outcome.filledUsername ? "username" : "",
      outcome.filledPassword ? "password" : "",
    ].filter(Boolean).join(" and ");
    if (trust) await reloadEntries();
    showStatus(parts ? `Filled ${parts}.` : "Nothing to fill.", { ok: true });
  } catch (error) {
    showStatus(error.message);
  }
}

async function copyEntrySecret(entry, field, label) {
  clearStatus();
  try {
    if (field !== "username") {
      await copySecret({ entryId: entry.id, field }, label);
      return;
    }
    const res = await send({
      type: "VAULT_GET_ENTRY_SECRET",
      entryId: entry.id,
    });
    const value = res.entry?.[field];
    if (!value) {
      showStatus(`No ${label} saved.`);
      return;
    }
    await copyText(value, label);
  } catch (error) {
    showStatus(error.message);
  }
}

function element(tag, className, text = "") {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

function actionButton(className, text, handler) {
  const btn = element("button", className, text);
  btn.type = "button";
  btn.addEventListener("click", handler);
  return btn;
}

function buildLoginRow(match, tip) {
  const { entry } = match;
  const row = describeLoginRow(match, {
    tabUrl: state.tab.url,
    pageTitle: pageTitle(),
    httpsOrigin: state.tab.httpsOrigin,
    detection: state.capture.detection,
  });
  const main = element("div", "row-main");
  main.append(element("span", "row-title", row.title));
  if (row.sso) main.append(element("span", "pill", "SSO"));
  const meta = element("div", "row-meta");
  meta.append(main);
  if (row.subtitle) meta.append(element("div", "row-sub", row.subtitle));

  const acts = element("div", "row-acts");
  if (row.action === "fill") {
    const fill = actionButton(
      "btn primary sm",
      "Fill",
      () => fillLogin(entry),
    );
    fill.title = tip;
    acts.append(fill);
  } else if (row.action === "trust") {
    const trust = actionButton(
      "btn sm",
      "Trust & Fill",
      () => fillLogin(entry, { trust: true }),
    );
    trust.title = `Allow on ${hostOf(state.tab.httpsOrigin)}`;
    acts.append(trust);
  }
  if (row.copyUsername) {
    acts.append(
      iconButton(
        "copy",
        "Copy username",
        () => copyEntrySecret(entry, "username", "username"),
      ),
    );
  }
  if (row.copyPassword) {
    acts.append(
      iconButton(
        "key",
        "Copy password",
        () => copyEntrySecret(entry, "password", "password"),
      ),
    );
  }
  if (row.copyTotp) {
    acts.append(
      iconButton(
        "timer",
        "Copy one-time code",
        () => copyEntrySecret(entry, "totp", "one-time code"),
      ),
    );
  }
  acts.append(iconButton("edit", "Edit login", () => openLoginForm(entry)));
  const node = element("div", "row");
  node.append(meta, acts);
  return node;
}

function buildSecureRow(entry) {
  const av = element("div", "av is-note");
  av.append(icon("lock"));
  const main = element("div", "row-main");
  main.append(element("span", "row-title", entry.label));
  const meta = element("div", "row-meta");
  meta.append(main, element("div", "row-sub", secureNoteSubtitle(entry)));
  const acts = element("div", "row-acts");
  acts.append(
    iconButton("eye", "Show secure note", () => openSecureView(entry)),
    iconButton(
      "copy",
      "Copy secure note",
      () => copyEntrySecret(entry, "secureNote", "secure note"),
    ),
  );
  const node = element("div", "row");
  node.append(av, meta, acts);
  return node;
}

// ---------- Sections ----------

function renderUnlockedSections() {
  const { logins, notes } = pageEntries(state.vault.entries, {
    pageId: state.page.context?.libraryId,
    tabUrl: state.tab.url,
  });
  const httpsPage = Boolean(state.tab.httpsOrigin);
  const tip = fillTip(logins, state.fillShortcut);
  $("logins-list").replaceChildren(
    ...logins.map((match) => buildLoginRow(match, tip)),
  );
  $("logins-empty").hidden = logins.length > 0 || !httpsPage;
  $("logins-empty-host").textContent = hostOf(state.tab.url);
  $("login-add").hidden = !httpsPage || logins.length === 0;
  $("logins-http-hint").hidden = httpsPage;
  $("secure-list").replaceChildren(...notes.map(buildSecureRow));
  $("secure-empty").hidden = notes.length > 0;
}

function renderLockButton() {
  const btn = $("lock-btn");
  const view = vaultLockButton(state.vault.stage);
  btn.hidden = !view;
  if (!view) return;
  btn.title = view.label;
  btn.setAttribute("aria-label", view.label);
  btn.classList.toggle("is-unlocked", view.unlocked);
  btn.replaceChildren(icon(view.icon));
}

function showSetup(box) {
  $("setup-sec").hidden = false;
  for (const id of ["setup-enable", "setup-host", "pair-form"]) {
    $(id).hidden = id !== box;
  }
}

/** Shows the vault section for the current stage: setup, unlock, or entries. */
export function renderVault() {
  for (const id of ["logins-sec", "secure-sec", "locked-sec", "setup-sec"]) {
    $(id).hidden = true;
  }
  renderLockButton();
  renderCaptureBanner();
  if (!state.tab.isWebPage) return;
  switch (state.vault.stage) {
    case "unavailable":
      return;
    case "permissions":
      return showSetup("setup-enable");
    case "host":
    case "create":
      $("setup-host-msg").textContent = state.vault.stage === "host"
        ? "Install the Local Vault host, then retry."
        : "Create your Local Vault, then retry.";
      return showSetup("setup-host");
    case "pair":
      return showSetup("pair-form");
    case "locked":
      $("locked-sec").hidden = false;
      renderLocked();
      return;
    default:
      $("logins-sec").hidden = false;
      $("secure-sec").hidden = false;
      renderUnlockedSections();
  }
}

export function initVault() {
  onClick("login-add", () => openLoginForm());
  onClick("logins-empty", () => openLoginForm());
  onClick("secure-empty", () => openSecureView());
  onClick("lock-btn", async () => {
    if (!vaultUnlocked()) {
      startUnlock();
      return;
    }
    clearStatus();
    try {
      await send({ type: "VAULT_LOCK" });
      state.unlock.preferPassphrase = false;
      state.unlock.usingRecoveryKey = false;
      showView("main");
      await refresh();
    } catch (error) {
      showStatus(error.message);
    }
  });

  onClick("enable-btn", async () => {
    clearStatus();
    try {
      const granted = await chrome.permissions.request({
        permissions: VAULT_OPTIONAL_PERMISSIONS,
      });
      if (!granted) {
        showStatus("Permission was not granted.");
        return;
      }
      await refresh();
    } catch (error) {
      showStatus(error.message);
    }
  });
  onClick("retry-btn", () => {
    clearStatus();
    refresh().catch((error) => showStatus(error.message));
  });
  for (const btn of document.querySelectorAll("[data-copy-cmd]")) {
    btn.addEventListener("click", () => {
      copyText(btn.dataset.copyCmd || "", "command").catch((e) =>
        showStatus(e.message)
      );
    });
  }
  $("pair-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    clearStatus();
    try {
      await send({
        type: "VAULT_PAIR",
        label: $("pair-label").value.trim() || "Browser profile",
      });
      await refresh();
    } catch (error) {
      showStatus(error.message);
    }
  });
}
