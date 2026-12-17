// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import {
  classifyEntryForUrl,
  findMatchingLoginForCapture,
  normalizeHttpsOrigin,
  normalizePathPrefix,
} from "./autofill.js";
import {
  VAULT_AUTO_MONITOR_ORIGINS,
  VAULT_OPTIONAL_PERMISSIONS,
} from "./vault-bridge.js";

const $ = (id) => document.getElementById(id);

/** The OS approval prompt the local vault host shows. */
const PRESENCE_NAME = /Win/i.test(
    navigator.platform || navigator.userAgent || "",
  )
  ? "Windows Hello"
  : "Touch ID";
$("quick-unlock-label").textContent = `Unlock with ${PRESENCE_NAME}`;
$("unlock-hint").textContent =
  `Leave the code empty to approve with ${PRESENCE_NAME}.`;

/** Entry IDs created on an unsaved page, bound to it once TabLibrary saves it. */
const PENDING_BINDS_KEY = "pendingPageBinds";

let activeTabUrl = "";
let activeTabTitle = "";
let activeHttpsOrigin = null;
let isWebPage = false;

let vaultStatus = null;
let vaultUnlocked = false;
let pageContext = null;
let pageContextKnown = false;
let allEntries = [];
let noteDraft = null;
let noteSaveInFlight = false;

let activeDetection = null;
let activeCapture = null;
let captureUpdateTarget = null;
let captureDraftId = null;
let loginDraftId = null;

let usingRecoveryKey = false;
let preferPassphrase = false;
let unlockInFlight = false;

let secureEntry = null;
let secureText = "";
let secureDraftId = null;
let saveInFlight = false;

// ---------- Small helpers ----------

function showStatus(message, { ok = false } = {}) {
  const node = $("status");
  node.textContent = message;
  node.classList.toggle("ok", ok);
  node.hidden = false;
}

function clearStatus() {
  $("status").hidden = true;
  $("status").textContent = "";
}

async function send(message) {
  const reply = await chrome.runtime.sendMessage(message);
  if (!reply?.ok) throw new Error(reply?.error || "Action failed.");
  return reply;
}

function icon(name) {
  const svg = $("icon-defs").content.querySelector(`[data-name="${name}"]`);
  return svg.cloneNode(true);
}

function fillIcons(root = document) {
  for (const node of root.querySelectorAll("[data-icon]")) {
    if (!node.querySelector("svg")) node.append(icon(node.dataset.icon));
  }
}

function iconButton(name, label, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "icon-btn";
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.append(icon(name));
  btn.addEventListener("click", onClick);
  return btn;
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function pageUrlKey(url) {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.href;
  } catch {
    return String(url || "");
  }
}

function pageTitle() {
  return pageContext?.title || activeTabTitle || hostOf(activeTabUrl) ||
    "This page";
}

function setPasswordVisible(input, toggle, visible) {
  input.type = visible ? "text" : "password";
  toggle.querySelector(".eye-open").hidden = visible;
  toggle.querySelector(".eye-off").hidden = !visible;
  const label = visible ? "Hide password" : "Show password";
  toggle.title = label;
  toggle.setAttribute("aria-label", label);
}

async function copySecretText(text, label) {
  await navigator.clipboard.writeText(text);
  showStatus(`Copied ${label}.`, { ok: true });
}

function armDelete(btn) {
  btn.dataset.armed = "";
  btn.textContent = "Delete";
}

/** Returns true on the second click so a single click never deletes. */
function confirmDelete(btn) {
  if (btn.dataset.armed === "1") return true;
  btn.dataset.armed = "1";
  btn.textContent = "Confirm delete";
  return false;
}

// ---------- Views ----------

function showView(view, { title = "", ctx = "" } = {}) {
  const isMain = view === "main";
  $("main-head").hidden = !isMain;
  $("sub-head").hidden = isMain;
  $("sub-title").textContent = title;
  $("sub-ctx").textContent = ctx;
  $("main-view").hidden = !isMain;
  $("notes-form").hidden = view !== "notes";
  $("login-form").hidden = view !== "login";
  $("secure-view").hidden = view !== "secure";
  $("settings-view").hidden = view !== "settings";
  if (view !== "notes") {
    noteDraft = null;
    $("notes-editor").value = "";
  }
  if (view !== "secure") {
    secureEntry = null;
    secureText = "";
    $("secure-read").textContent = "";
    $("secure-edit").value = "";
  }
  clearStatus();
}

// ---------- Pending page bindings ----------

async function readPendingBinds() {
  if (!chrome.storage?.session) return {};
  const stored = await chrome.storage.session.get(PENDING_BINDS_KEY);
  return stored?.[PENDING_BINDS_KEY] || {};
}

async function addPendingBind(entryId) {
  if (!chrome.storage?.session) {
    throw new Error("Browser storage for page links is unavailable.");
  }
  const pending = await readPendingBinds();
  const key = pageUrlKey(activeTabUrl);
  pending[key] = [...new Set([...(pending[key] || []), entryId])];
  await chrome.storage.session.set({ [PENDING_BINDS_KEY]: pending });
}

async function applyPendingBinds() {
  $("link-retry").hidden = true;
  if (!pageContext || !vaultUnlocked) return false;
  const pending = await readPendingBinds();
  const key = pageUrlKey(activeTabUrl);
  const ids = pending[key];
  if (!ids?.length) return false;
  let bound = false;
  const failed = [];
  for (const entryId of ids) {
    const entry = allEntries.find((e) => e.id === entryId);
    if (!entry || entry.linkedPageIds?.includes(pageContext.libraryId)) {
      continue;
    }
    try {
      await send({
        type: "VAULT_BIND_PAGE",
        pageId: pageContext.libraryId,
        entryId,
        preferred: true,
      });
      bound = true;
    } catch (error) {
      failed.push(entryId);
      showStatus(
        `Saved in Local Vault, but could not link to this page: ${error.message}`,
      );
      $("link-retry").hidden = false;
    }
  }
  const latest = await readPendingBinds();
  const remaining = [
    ...new Set([
      ...(latest[key] || []).filter((id) => !ids.includes(id)),
      ...failed,
    ]),
  ];
  if (remaining.length) latest[key] = remaining;
  else delete latest[key];
  await chrome.storage.session.set({ [PENDING_BINDS_KEY]: latest });
  return bound;
}

async function saveVaultEntry(entry, { linkToPage = false } = {}) {
  const bindPageId = linkToPage && pageContext?.libraryId;
  if (linkToPage && !bindPageId) await addPendingBind(entry.id);
  return await send({
    type: "VAULT_UPSERT_ENTRY",
    entry,
    ...(bindPageId ? { bindPageId, preferred: true } : {}),
  });
}

/** Opens the page in TabLibrary; `pane` picks the page pane tab for a saved page. */
async function savePageInLibrary({ pane = null } = {}) {
  await send({
    type: "POPUP_SAVE_CURRENT",
    ...(pageContext?.workspaceId ? { workspace: pageContext.workspaceId } : {}),
    ...(pane ? { pane } : {}),
  });
  globalThis.close();
}

// ---------- Page card and notes ----------

function renderPageCard() {
  const host = hostOf(activeTabUrl);
  $("page-title").textContent = isWebPage
    ? pageTitle()
    : (activeTabTitle || "This tab");
  let sub = host || activeTabUrl;
  if (isWebPage && pageContext) {
    sub = [host, pageContext.category].filter(Boolean).join(" · ");
  } else if (isWebPage && pageContextKnown) {
    sub = `${host} · Not saved`;
  }
  $("page-host").textContent = sub;

  const fav = $("page-fav");
  const letter = ($("page-title").textContent || "?").trim().charAt(0)
    .toUpperCase() || "?";
  fav.replaceChildren(letter);
  if (isWebPage) {
    const img = document.createElement("img");
    img.alt = "";
    img.src = chrome.runtime.getURL(
      `/_favicon/?pageUrl=${encodeURIComponent(activeTabUrl)}&size=32`,
    );
    img.addEventListener("load", () => fav.replaceChildren(img));
  }

  $("page-open").hidden = !(isWebPage && pageContext);
  $("page-save").hidden = !(isWebPage && !pageContext);
  $("other-notice").hidden = isWebPage;
}

function renderNotes() {
  $("notes-sec").hidden = !(isWebPage && pageContext);
  if (!pageContext) return;
  const notes = String(pageContext.notesMarkdown || "").trim();
  $("notes-text").textContent = notes;
  $("notes-text").hidden = !notes;
  $("notes-copy").hidden = !notes;
  $("notes-edit").hidden = !notes;
  $("notes-empty").hidden = Boolean(notes);
}

function openNotesEditor() {
  if (!pageContext) {
    showStatus("Save this page in TabLibrary before adding notes.");
    return;
  }
  const text = pageContext.notesMarkdown;
  showView("notes", {
    title: text.trim() ? "Edit note" : "New note",
    ctx: hostOf(activeTabUrl),
  });
  noteDraft = {
    pageId: pageContext.libraryId,
    pageUrl: pageContext.url,
    expectedNotesMarkdown: text,
  };
  $("notes-editor").value = text;
  $("notes-editor").focus();
}

async function saveNotes(event) {
  event.preventDefault();
  if (noteSaveInFlight) return;
  clearStatus();
  if (!noteDraft) {
    showStatus("Reopen the note editor before saving.");
    return;
  }
  const draft = noteDraft;
  const text = $("notes-editor").value;
  noteSaveInFlight = true;
  const controls = ["notes-editor", "notes-save", "notes-cancel", "sub-back"];
  for (const id of controls) $(id).disabled = true;
  try {
    const res = await send({
      type: "VAULT_UPDATE_PAGE_NOTE",
      ...draft,
      notesMarkdown: text,
    });
    if (
      res.pageId !== draft.pageId ||
      typeof res.notesMarkdown !== "string"
    ) throw new Error("The note save returned an invalid response.");
    pageContext.notesMarkdown = res.notesMarkdown;
    showView("main");
    renderNotes();
    showStatus("Note saved.", { ok: true });
  } catch (error) {
    showStatus(error.message);
  } finally {
    noteSaveInFlight = false;
    for (const id of controls) $(id).disabled = false;
  }
}

// ---------- Logins and secure note ----------

function isRedundantPageLabel(label, currentPageTitle, pageHost, loginHost) {
  const norm = String(label || "").trim().toLowerCase();
  if (!norm) return true;
  if (
    currentPageTitle &&
    norm === String(currentPageTitle).trim().toLowerCase()
  ) return true;
  if (pageHost && norm === pageHost.toLowerCase()) return true;
  if (loginHost && norm === loginHost.toLowerCase()) return true;
  return false;
}

function pageEntries() {
  const pageIds = pageContext ? [pageContext.libraryId] : [];
  const logins = [];
  const notes = [];
  for (const entry of allEntries) {
    const linked = pageIds.length &&
      (entry.linkedPageIds || []).includes(pageIds[0]);
    if (entry.kind === "sensitive-note") {
      if (linked) notes.push(entry);
      continue;
    }
    const match = classifyEntryForUrl(entry, activeTabUrl, pageIds);
    if (match) {
      logins.push({ entry, tier: match.tier, reason: match.reason });
    } else if (linked) {
      logins.push({ entry, tier: "related", reason: "Linked to this page" });
    }
  }
  logins.sort((a, b) =>
    (a.tier === "exact" ? 0 : 1) - (b.tier === "exact" ? 0 : 1)
  );
  notes.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return { logins, notes };
}

async function fillLogin(entry, { trust = false } = {}) {
  clearStatus();
  try {
    if (trust) {
      await send({
        type: "VAULT_APPROVE_ORIGIN",
        entryId: entry.id,
        originUrl: activeHttpsOrigin,
      });
    }
    const outcome = await send({
      type: "VAULT_FILL_ACTIVE_TAB",
      entryId: entry.id,
      expectedOrigin: activeHttpsOrigin,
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
    const res = await send({
      type: "VAULT_GET_ENTRY_SECRET",
      entryId: entry.id,
    });
    const value = res.entry?.[field];
    if (!value) {
      showStatus(`No ${label} saved.`);
      return;
    }
    await copySecretText(value, label);
  } catch (error) {
    showStatus(error.message);
  }
}

function buildLoginRow({ entry, tier, reason }) {
  const pageHost = hostOf(activeTabUrl);
  const loginHost = hostOf(entry.loginUrl || entry.approvedOrigins?.[0] || "");
  const username = String(entry.username || "").trim();
  const rawLabel = String(entry.label || "").trim();
  const customLabel = rawLabel && rawLabel !== username &&
      !isRedundantPageLabel(rawLabel, pageTitle(), pageHost, loginHost)
    ? rawLabel
    : "";
  const diffHost = loginHost &&
      loginHost.toLowerCase() !== pageHost.toLowerCase()
    ? loginHost
    : "";
  const primaryText = username || customLabel ||
    (entry.kind === "sso" ? "SSO login" : "Saved login");
  const subParts = [
    username ? customLabel : "",
    tier === "exact" ? diffHost : "",
    tier === "exact" ? (entry.matchPathPrefix || "") : reason,
  ].filter(Boolean);

  const row = document.createElement("div");
  row.className = "row";
  const meta = document.createElement("div");
  meta.className = "row-meta";
  const main = document.createElement("div");
  main.className = "row-main";
  const title = document.createElement("span");
  title.className = "row-title";
  title.textContent = primaryText;
  main.append(title);
  if (entry.kind === "sso") {
    const pill = document.createElement("span");
    pill.className = "pill";
    pill.textContent = "SSO";
    main.append(pill);
  }
  meta.append(main);
  if (subParts.length) {
    const sub = document.createElement("div");
    sub.className = "row-sub";
    sub.textContent = subParts.join(" · ");
    meta.append(sub);
  }

  const acts = document.createElement("div");
  acts.className = "row-acts";
  if (activeHttpsOrigin && tier === "exact") {
    const fill = document.createElement("button");
    fill.type = "button";
    fill.className = "btn primary sm";
    fill.textContent = "Fill";
    fill.addEventListener("click", () => fillLogin(entry));
    acts.append(fill);
  } else if (
    activeHttpsOrigin && activeDetection?.hasLoginForm &&
    !(entry.approvedOrigins || []).includes(activeHttpsOrigin)
  ) {
    const trust = document.createElement("button");
    trust.type = "button";
    trust.className = "btn sm";
    trust.textContent = "Trust & Fill";
    trust.title = `Allow on ${hostOf(activeHttpsOrigin)}`;
    trust.addEventListener("click", () => fillLogin(entry, { trust: true }));
    acts.append(trust);
  }
  if (entry.username) {
    acts.append(
      iconButton(
        "copy",
        "Copy username",
        () => copyEntrySecret(entry, "username", "username"),
      ),
    );
  }
  if (entry.kind === "login") {
    acts.append(
      iconButton(
        "key",
        "Copy password",
        () => copyEntrySecret(entry, "password", "password"),
      ),
    );
  }
  acts.append(iconButton("edit", "Edit login", () => openLoginForm(entry)));
  row.append(meta, acts);
  return row;
}

function buildSecureRow(entry) {
  const row = document.createElement("div");
  row.className = "row";
  const av = document.createElement("div");
  av.className = "av is-note";
  av.append(icon("lock"));
  const meta = document.createElement("div");
  meta.className = "row-meta";
  const main = document.createElement("div");
  main.className = "row-main";
  const title = document.createElement("span");
  title.className = "row-title";
  title.textContent = entry.label;
  main.append(title);
  const sub = document.createElement("div");
  sub.className = "row-sub";
  const edited = /^\d{4}-\d{2}-\d{2}/.test(String(entry.updatedAt || ""))
    ? ` · edited ${String(entry.updatedAt).slice(0, 10)}`
    : "";
  sub.textContent = `Encrypted${edited}`;
  meta.append(main, sub);
  const acts = document.createElement("div");
  acts.className = "row-acts";
  acts.append(
    iconButton("eye", "Show secure note", () => openSecureView(entry)),
    iconButton(
      "copy",
      "Copy secure note",
      () => copyEntrySecret(entry, "secureNote", "secure note"),
    ),
  );
  row.append(av, meta, acts);
  return row;
}

function renderUnlockedSections() {
  const { logins, notes } = pageEntries();
  $("logins-list").replaceChildren(...logins.map(buildLoginRow));
  $("logins-empty").hidden = logins.length > 0 || !activeHttpsOrigin;
  $("logins-empty-host").textContent = hostOf(activeTabUrl);
  $("login-add").hidden = !activeHttpsOrigin || logins.length === 0;
  $("logins-http-hint").hidden = Boolean(activeHttpsOrigin);
  $("secure-list").replaceChildren(...notes.map(buildSecureRow));
  $("secure-empty").hidden = notes.length > 0;
}

function lockedSummary() {
  if (activeCapture) return "Unlock to save the sign-in you just used.";
  const count = Number(pageContext?.loginCount || 0);
  const note = Boolean(pageContext?.hasSecureNote);
  const logins = count === 1 ? "1 login" : `${count} logins`;
  if (count && note) return `${logins} and a secure note on this page`;
  if (count) return `${logins} on this page`;
  if (note) return "A secure note on this page";
  return "Unlock to fill logins on this page";
}

function renderLocked() {
  const broker = vaultStatus.broker;
  $("locked-sum").textContent = lockedSummary();
  const quick = Boolean(
    broker.touchIdEnabled && broker.quickUnlockExpiresAt &&
      Number(broker.quickUnlockExpiresAt) * 1000 > Date.now() &&
      !preferPassphrase && !usingRecoveryKey,
  );
  $("quick-unlock-box").hidden = !quick;
  $("unlock-form").hidden = quick;
  $("unlock-pass").hidden = usingRecoveryKey;
  $("unlock-recovery").hidden = !usingRecoveryKey;
  $("unlock-totp").hidden = !broker.totpEnabled || usingRecoveryKey;
  $("unlock-hint").hidden = !(broker.totpEnabled && broker.touchIdEnabled) ||
    usingRecoveryKey;
  $("toggle-recovery").textContent = usingRecoveryKey
    ? "Use master passphrase"
    : "Use offline recovery key";
}

function renderVault() {
  for (const id of ["logins-sec", "secure-sec", "locked-sec", "setup-sec"]) {
    $(id).hidden = true;
  }
  $("lock-btn").hidden = !vaultUnlocked;
  renderCaptureBanner();
  if (!isWebPage || !vaultStatus) return;
  const broker = vaultStatus.broker;
  const setup = (id) => {
    $("setup-sec").hidden = false;
    for (const box of ["setup-enable", "setup-host", "pair-form"]) {
      $(box).hidden = box !== id;
    }
  };
  if (!vaultStatus.permissionsGranted) return setup("setup-enable");
  if (!vaultStatus.hostConnected || !broker?.initialized) {
    $("setup-host-msg").textContent = !vaultStatus.hostConnected
      ? "Install the Local Vault host, then retry."
      : "Create your Local Vault, then retry.";
    return setup("setup-host");
  }
  if (!vaultStatus.paired) return setup("pair-form");
  if (broker.locked) {
    $("locked-sec").hidden = false;
    renderLocked();
    return;
  }
  $("logins-sec").hidden = false;
  $("secure-sec").hidden = false;
  renderUnlockedSections();
}

// ---------- Sign-in capture ----------

async function detectPageLoginContext() {
  activeDetection = null;
  activeCapture = null;
  captureUpdateTarget = null;
  if (!activeHttpsOrigin) return;
  try {
    const res = await send({ type: "VAULT_DETECT_ACTIVE_TAB" });
    activeDetection = res.detected || null;
    if (res.pendingCapture?.password) {
      activeCapture = res.pendingCapture;
    } else if (activeDetection?.typedPassword) {
      activeCapture = {
        origin: activeHttpsOrigin,
        loginUrl: activeTabUrl || activeHttpsOrigin,
        title: activeTabTitle || activeHttpsOrigin,
        username: activeDetection.typedUsername || "",
        password: activeDetection.typedPassword,
        isPasswordChange: Boolean(activeDetection.isPasswordChange),
      };
    }
  } catch {
    activeDetection = null;
    activeCapture = null;
  }
}

async function resolveCaptureAgainstVault() {
  captureUpdateTarget = null;
  if (!activeCapture?.password) return;
  const candidate = findMatchingLoginForCapture(
    allEntries,
    activeCapture.origin,
    activeCapture.username,
    Boolean(activeCapture.isPasswordChange),
  );
  if (!candidate) return;
  try {
    const res = await send({
      type: "VAULT_GET_ENTRY_SECRET",
      entryId: candidate.id,
    });
    if ((res.entry?.password || "") === activeCapture.password) {
      await send({ type: "VAULT_DISMISS_PENDING_CAPTURE" }).catch(() => {});
      activeCapture = null;
      return;
    }
    captureUpdateTarget = res.entry || null;
  } catch {
    captureUpdateTarget = null;
  }
}

function renderCaptureBanner() {
  const banner = $("capture-banner");
  banner.hidden = !(vaultUnlocked && activeCapture);
  if (banner.hidden) return;
  const host = hostOf(activeCapture.origin) || activeCapture.origin;
  banner.classList.toggle("new", !captureUpdateTarget);
  if (captureUpdateTarget) {
    const who = captureUpdateTarget.username || activeCapture.username ||
      captureUpdateTarget.label;
    $("capture-title").textContent = `Update the password for ${who}?`;
    $("capture-sub").textContent = `A new password was used on ${host}.`;
    $("capture-save").textContent = "Update password";
  } else {
    $("capture-title").textContent = "Save this sign-in?";
    $("capture-sub").textContent = [activeCapture.username, host]
      .filter(Boolean).join(" · ");
    $("capture-save").textContent = "Save login";
  }
}

async function saveCapture() {
  if (!activeCapture || saveInFlight) return;
  saveInFlight = true;
  clearStatus();
  try {
    const origin = normalizeHttpsOrigin(activeCapture.origin);
    if (captureUpdateTarget) {
      const target = captureUpdateTarget;
      await send({
        type: "VAULT_UPSERT_ENTRY",
        entry: {
          id: target.id,
          kind: "login",
          label: target.label,
          username: activeCapture.username || target.username || null,
          password: activeCapture.password,
          loginUrl: target.loginUrl || activeCapture.loginUrl || origin,
          approvedOrigins: [
            ...new Set([...(target.approvedOrigins || []), origin]),
          ],
          matchPathPrefix: target.matchPathPrefix || null,
          tenantHint: target.tenantHint || null,
          secureNote: target.secureNote || null,
          createdAt: "",
          updatedAt: "",
        },
      });
    } else {
      await saveVaultEntry({
        id: captureDraftId ??= crypto.randomUUID(),
        kind: "login",
        label: activeCapture.title || hostOf(origin),
        username: activeCapture.username || null,
        password: activeCapture.password,
        loginUrl: activeCapture.loginUrl || origin,
        approvedOrigins: [origin],
        createdAt: "",
        updatedAt: "",
      }, { linkToPage: true });
    }
    const message = captureUpdateTarget ? "Password updated." : "Login saved.";
    await send({ type: "VAULT_DISMISS_PENDING_CAPTURE" }).catch(() => {});
    activeCapture = null;
    captureDraftId = null;
    captureUpdateTarget = null;
    await reloadEntries();
    showStatus(message, { ok: true });
  } catch (error) {
    showStatus(error.message);
  } finally {
    saveInFlight = false;
  }
}

// ---------- Data loading ----------

async function reloadEntries() {
  const res = await send({ type: "VAULT_LIST_ALL" });
  allEntries = Array.isArray(res.entries) ? res.entries : [];
  renderVault();
}

async function refresh() {
  try {
    vaultStatus = await send({ type: "VAULT_STATUS" });
  } catch {
    vaultStatus = null;
  }
  const broker = vaultStatus?.broker;
  const ready = Boolean(
    vaultStatus?.permissionsGranted && vaultStatus.hostConnected &&
      vaultStatus.paired && broker?.initialized,
  );
  vaultUnlocked = ready && !broker.locked;
  $("automonitor-toggle").checked = Boolean(vaultStatus?.autoMonitorEnabled);
  $("settings-vault-state").textContent = vaultUnlocked
    ? "Unlocked"
    : ready
    ? "Locked"
    : vaultStatus?.hostConnected && broker?.initialized
    ? "Not paired"
    : "Not set up";

  pageContext = null;
  pageContextKnown = false;
  if (ready && isWebPage) {
    try {
      const res = await send({
        type: "VAULT_PAGE_CONTEXT",
        pageUrl: activeTabUrl,
      });
      pageContext = res.page || null;
      pageContextKnown = true;
    } catch {
      pageContextKnown = false;
    }
  }

  allEntries = [];
  activeDetection = null;
  activeCapture = null;
  captureUpdateTarget = null;
  if (ready && isWebPage) await detectPageLoginContext();
  if (vaultUnlocked) {
    const res = await send({ type: "VAULT_LIST_ALL" });
    allEntries = Array.isArray(res.entries) ? res.entries : [];
    if (await applyPendingBinds()) {
      const again = await send({ type: "VAULT_LIST_ALL" });
      allEntries = Array.isArray(again.entries) ? again.entries : [];
    }
    await resolveCaptureAgainstVault();
  }

  renderPageCard();
  renderNotes();
  renderVault();
}

async function updateSaveAllCount() {
  try {
    const tabs = await chrome.tabs.query({});
    const count = tabs.filter((tab) => {
      try {
        return ["http:", "https:"].includes(
          new URL(tab.url || tab.pendingUrl || "").protocol,
        );
      } catch {
        return false;
      }
    }).length;
    $("save-all-label").textContent = count
      ? `Save pages (${count})`
      : "Save pages";
    $("save-all").disabled = count === 0;
  } catch {
    $("save-all-label").textContent = "Save pages";
  }
}

// ---------- Login form ----------

function setMoreOptionsOpen(open) {
  $("login-more").hidden = !open;
  $("login-more-toggle").setAttribute("aria-expanded", String(open));
}

function updateLoginKind() {
  $("login-pass-wrap").hidden = $("login-sso").checked;
}

/** The active page address without query or fragment, which often carry tracking. */
function signInPageUrl() {
  try {
    const parsed = new URL(activeTabUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return activeHttpsOrigin || "";
  }
}

function defaultLoginLabel(loginUrl) {
  const origin = normalizeHttpsOrigin(loginUrl);
  if (origin && origin === activeHttpsOrigin) return pageTitle().slice(0, 160);
  return hostOf(origin || "") || "Login";
}

async function openLoginForm(entry = null) {
  clearStatus();
  loginDraftId = null;
  $("login-id").value = "";
  $("login-user").value = "";
  $("login-pass").value = "";
  $("login-label").value = "";
  $("login-url").value = activeHttpsOrigin ? signInPageUrl() : "";
  $("login-path").value = "";
  $("login-sso").checked = false;
  $("login-gen-meta").hidden = true;
  setPasswordVisible($("login-pass"), $("login-pass-toggle"), false);
  armDelete($("login-delete"));
  $("login-delete").hidden = !entry;
  $("login-save-hint").hidden = Boolean(entry || pageContext);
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
  $("login-label").placeholder = defaultLoginLabel($("login-url").value);
  setMoreOptionsOpen(
    Boolean(entry && ($("login-sso").checked || $("login-path").value)),
  );
  updateLoginKind();
  showView("login", {
    title: entry ? "Edit login" : "New login",
    ctx: hostOf(activeTabUrl),
  });
  $("login-user").focus();
}

async function submitLoginForm(event) {
  event.preventDefault();
  if (saveInFlight) return;
  clearStatus();
  const rawLoginUrl = $("login-url").value.trim() || signInPageUrl();
  const loginOrigin = normalizeHttpsOrigin(rawLoginUrl);
  if (!loginOrigin) {
    setMoreOptionsOpen(true);
    showStatus("Sign-in page must be an https:// address.");
    $("login-url").focus();
    return;
  }
  const rawPath = $("login-path").value.trim();
  const matchPathPrefix = rawPath ? normalizePathPrefix(rawPath) : null;
  if (rawPath && !matchPathPrefix) {
    setMoreOptionsOpen(true);
    showStatus("Path must start with / and can't contain ?, #, or ..");
    $("login-path").focus();
    return;
  }
  const editId = $("login-id").value;
  const existing = editId ? allEntries.find((e) => e.id === editId) : null;
  const kind = $("login-sso").checked ? "sso" : "login";
  saveInFlight = true;
  try {
    await saveVaultEntry({
      id: editId || (loginDraftId ??= crypto.randomUUID()),
      kind,
      label: $("login-label").value.trim() || defaultLoginLabel(rawLoginUrl),
      username: $("login-user").value.trim() || null,
      password: kind === "sso" ? null : ($("login-pass").value || null),
      secureNote: null,
      loginUrl: rawLoginUrl,
      approvedOrigins: [
        ...new Set([...(existing?.approvedOrigins || []), loginOrigin]),
      ],
      matchPathPrefix,
      createdAt: "",
      updatedAt: "",
    }, { linkToPage: !editId });
    if (activeCapture) {
      await send({ type: "VAULT_DISMISS_PENDING_CAPTURE" }).catch(() => {});
      activeCapture = null;
      captureUpdateTarget = null;
    }
    if (!editId && !pageContext && isWebPage) {
      await savePageInLibrary();
      return;
    }
    showView("main");
    await reloadEntries();
    showStatus(editId ? "Login updated." : "Login saved.", { ok: true });
  } catch (error) {
    showStatus(error.message);
  } finally {
    saveInFlight = false;
  }
}

// ---------- Secure note ----------

function setSecureMode(mode) {
  const editing = mode === "edit";
  $("secure-mode-read").setAttribute("aria-pressed", String(!editing));
  $("secure-mode-edit").setAttribute("aria-pressed", String(editing));
  $("secure-read").hidden = editing;
  $("secure-read").textContent = secureText || "Empty note";
  $("secure-edit").hidden = !editing;
  if (editing) $("secure-edit").value = secureText;
  const unsavedPage = !secureEntry && !pageContext;
  $("secure-hint").textContent = unsavedPage
    ? "Saving also opens TabLibrary to save this page."
    : "Encrypted in your Local Vault";
  $("secure-hint").hidden = editing && !unsavedPage;
  armDelete($("secure-delete"));
  $("secure-delete").hidden = !(editing && secureEntry);
  $("secure-cancel").hidden = !editing;
  $("secure-save").hidden = !editing;
  if (editing) $("secure-edit").focus();
}

async function openSecureView(entry = null) {
  clearStatus();
  let text = "";
  if (entry) {
    try {
      const res = await send({
        type: "VAULT_GET_ENTRY_SECRET",
        entryId: entry.id,
      });
      text = res.entry?.secureNote || "";
    } catch (error) {
      showStatus(error.message);
      return;
    }
  }
  showView("secure", {
    title: entry ? "Secure note" : "New secure note",
    ctx: hostOf(activeTabUrl),
  });
  secureEntry = entry;
  secureDraftId = null;
  secureText = text;
  $("secure-toolbar").hidden = !entry;
  setSecureMode(entry ? "read" : "edit");
}

async function saveSecureNote() {
  if (saveInFlight) return;
  clearStatus();
  const text = $("secure-edit").value;
  if (!text.trim()) {
    showStatus("Write something to save.");
    $("secure-edit").focus();
    return;
  }
  const isNew = !secureEntry;
  saveInFlight = true;
  try {
    await saveVaultEntry({
      id: secureEntry?.id || (secureDraftId ??= crypto.randomUUID()),
      kind: "sensitive-note",
      label: secureEntry?.label ||
        `Secure note — ${pageTitle().slice(0, 120)}`,
      username: null,
      password: null,
      secureNote: text,
      loginUrl: null,
      approvedOrigins: [],
      matchPathPrefix: null,
      createdAt: "",
      updatedAt: "",
    }, { linkToPage: isNew });
    if (isNew) {
      if (!pageContext && isWebPage) {
        await savePageInLibrary();
        return;
      }
      showView("main");
      await reloadEntries();
      showStatus("Secure note saved.", { ok: true });
      return;
    }
    secureText = text;
    setSecureMode("read");
    await reloadEntries();
    showStatus("Secure note saved.", { ok: true });
  } catch (error) {
    showStatus(error.message);
  } finally {
    saveInFlight = false;
  }
}

// ---------- Event wiring ----------

function onClick(id, handler) {
  $(id).addEventListener("click", handler);
}

async function runAndClose(message) {
  try {
    await send(message);
    globalThis.close();
  } catch (error) {
    showStatus(error.message);
  }
}

onClick("btn-settings", () => showView("settings", { title: "Settings" }));
onClick("sub-back", () => showView("main"));
onClick("link-retry", async () => {
  clearStatus();
  try {
    if (await applyPendingBinds()) await reloadEntries();
    if ($("link-retry").hidden) {
      showStatus("Page links are up to date.", { ok: true });
    }
  } catch (error) {
    $("link-retry").hidden = false;
    showStatus(error.message);
  }
});
onClick(
  "page-save",
  () => savePageInLibrary().catch((e) => showStatus(e.message)),
);
onClick(
  "page-open",
  () => savePageInLibrary({ pane: "page" }).catch((e) => showStatus(e.message)),
);
onClick("notes-edit", openNotesEditor);
onClick("notes-empty", openNotesEditor);
onClick(
  "notes-open-app",
  () =>
    savePageInLibrary({ pane: "notes" }).catch((e) => showStatus(e.message)),
);
onClick("notes-copy", () => {
  navigator.clipboard.writeText(pageContext?.notesMarkdown || "").then(
    () => showStatus("Copied notes.", { ok: true }),
    (e) => showStatus(e.message),
  );
});
onClick("save-all", () => runAndClose({ type: "POPUP_IMPORT_OPEN" }));
onClick("open-library", () => runAndClose({ type: "POPUP_OPEN_LIBRARY" }));
onClick("export-json", () => runAndClose({ type: "POPUP_EXPORT_JSON" }));
$("notes-form").addEventListener("submit", saveNotes);
onClick("notes-cancel", () => showView("main"));

onClick("capture-save", saveCapture);
onClick("capture-dismiss", async () => {
  await send({ type: "VAULT_DISMISS_PENDING_CAPTURE" }).catch(() => {});
  activeCapture = null;
  captureUpdateTarget = null;
  renderCaptureBanner();
});

onClick("login-add", () => openLoginForm());
onClick("logins-empty", () => openLoginForm());
onClick("secure-empty", () => openSecureView());

onClick("lock-btn", async () => {
  clearStatus();
  try {
    await send({ type: "VAULT_LOCK" });
    preferPassphrase = false;
    usingRecoveryKey = false;
    showView("main");
    await refresh();
  } catch (error) {
    showStatus(error.message);
  }
});

// ---------- Unlock ----------

async function unlockWith(fields, { presence = false } = {}) {
  if (unlockInFlight) return;
  unlockInFlight = true;
  clearStatus();
  // The OS approval sheet can close the popup; the broker request keeps running in
  // the service worker, so reopening shows the vault unlocked.
  if (presence) showStatus(`Approve with ${PRESENCE_NAME}…`, { ok: true });
  try {
    await send({ type: "VAULT_UNLOCK", ...fields });
    $("unlock-pass").value = "";
    $("unlock-totp").value = "";
    $("unlock-recovery").value = "";
    clearStatus();
    await refresh();
  } catch (error) {
    showStatus(error.message);
  } finally {
    unlockInFlight = false;
  }
}

onClick(
  "quick-unlock-btn",
  () => unlockWith({ quickUnlock: true }, { presence: true }),
);
onClick("use-passphrase", () => {
  preferPassphrase = true;
  renderLocked();
  $("unlock-pass").focus();
});
onClick("toggle-recovery", () => {
  usingRecoveryKey = !usingRecoveryKey;
  renderLocked();
  $(usingRecoveryKey ? "unlock-recovery" : "unlock-pass").focus();
});
$("unlock-totp").addEventListener("input", () => {
  const input = $("unlock-totp");
  const digits = input.value.replace(/\D/g, "").slice(0, 6);
  if (input.value !== digits) input.value = digits;
  if (digits.length === 6 && $("unlock-pass").value) {
    $("unlock-form").requestSubmit();
  }
});
$("unlock-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (usingRecoveryKey) {
    if (!$("unlock-recovery").value.trim()) {
      $("unlock-recovery").focus();
      return;
    }
    unlockWith({ recoveryKey: $("unlock-recovery").value });
    return;
  }
  const passphrase = $("unlock-pass").value;
  if (!passphrase) {
    $("unlock-pass").focus();
    return;
  }
  const broker = vaultStatus?.broker || {};
  const code = $("unlock-totp").value.trim();
  if (broker.totpEnabled && !code) {
    if (broker.touchIdEnabled) {
      unlockWith({ passphrase, userPresence: true }, { presence: true });
    } else {
      $("unlock-totp").focus();
    }
    return;
  }
  if (broker.totpEnabled && !/^\d{6}$/.test(code)) {
    $("unlock-totp").focus();
    return;
  }
  unlockWith({ passphrase, totpCode: code });
});

// ---------- Vault setup ----------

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
    navigator.clipboard.writeText(btn.dataset.copyCmd || "").then(
      () => showStatus("Copied command.", { ok: true }),
      (e) => showStatus(e.message),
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

// ---------- Login form events ----------

$("login-form").addEventListener("submit", submitLoginForm);
onClick("login-cancel", () => showView("main"));
onClick("login-more-toggle", () => setMoreOptionsOpen($("login-more").hidden));
$("login-sso").addEventListener("change", updateLoginKind);
$("login-url").addEventListener("input", () => {
  $("login-label").placeholder = defaultLoginLabel($("login-url").value);
});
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
    showStatus("Login deleted.", { ok: true });
  } catch (error) {
    showStatus(error.message);
  }
});

// ---------- Secure note events ----------

onClick("secure-mode-read", () => setSecureMode("read"));
onClick("secure-mode-edit", () => setSecureMode("edit"));
onClick("secure-hide", () => showView("main"));
onClick("secure-copy", () => {
  copySecretText(secureText, "secure note").catch((e) => showStatus(e.message));
});
onClick("secure-cancel", () => {
  if (secureEntry) setSecureMode("read");
  else showView("main");
});
onClick("secure-save", saveSecureNote);
onClick("secure-delete", async () => {
  if (!secureEntry || !confirmDelete($("secure-delete"))) return;
  try {
    await send({ type: "VAULT_DELETE_ENTRY", entryId: secureEntry.id });
    showView("main");
    await reloadEntries();
    showStatus("Secure note deleted.", { ok: true });
  } catch (error) {
    showStatus(error.message);
  }
});

// ---------- Settings events ----------

$("automonitor-toggle").addEventListener("change", async (event) => {
  clearStatus();
  const wantEnabled = event.target.checked;
  try {
    if (wantEnabled) {
      const granted = await chrome.permissions.request({
        permissions: ["scripting"],
        origins: VAULT_AUTO_MONITOR_ORIGINS,
      });
      if (!granted) {
        event.target.checked = false;
        showStatus("Site access was not granted.");
        return;
      }
    }
    await send({ type: "VAULT_SET_AUTO_MONITOR", enabled: wantEnabled });
    if (!wantEnabled) {
      await chrome.permissions.remove?.({ origins: VAULT_AUTO_MONITOR_ORIGINS })
        .catch(() => {});
    }
  } catch (error) {
    event.target.checked = !wantEnabled;
    showStatus(error.message);
  }
});

function updatePortUi(port, defaultPort) {
  $("port-input").value = String(port);
  $("port-reset").hidden = port === defaultPort;
}

$("port-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  clearStatus();
  try {
    const res = await send({
      type: "POPUP_SET_PORT",
      port: Number($("port-input").value),
    });
    updatePortUi(res.port, res.defaultPort);
    showStatus(`Port set to ${res.port}.`, { ok: true });
  } catch (error) {
    showStatus(error.message);
  }
});
onClick("port-reset", async () => {
  clearStatus();
  try {
    const res = await send({ type: "POPUP_SET_PORT", port: null });
    updatePortUi(res.port, res.defaultPort);
  } catch (error) {
    showStatus(error.message);
  }
});

// ---------- Start ----------

async function init() {
  fillIcons();
  try {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    activeTabUrl = tab?.url || tab?.pendingUrl || "";
    activeTabTitle = tab?.title || "";
  } catch {
    activeTabUrl = "";
  }
  try {
    isWebPage = ["http:", "https:"].includes(new URL(activeTabUrl).protocol);
  } catch {
    isWebPage = false;
  }
  activeHttpsOrigin = normalizeHttpsOrigin(activeTabUrl);
  renderPageCard();
  updateSaveAllCount();
  send({ type: "POPUP_GET_PORT" }).then(
    (info) => updatePortUi(info.port, info.defaultPort),
    () => {},
  );
  await refresh();
}

init().catch((error) => showStatus(error.message));
