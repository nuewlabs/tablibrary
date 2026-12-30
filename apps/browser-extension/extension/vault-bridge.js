// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import {
  classifyEntryForUrl,
  detectLoginFormInDocument,
  fillCredentialsInDocument,
  findMatchingLoginForCapture,
  normalizeHttpsOrigin,
  registrableDomain,
  submitLoginFormInDocument,
} from "./autofill.js";

const NATIVE_HOST_NAME = "com.nuewlabs.tablibrary.vault";
export const VAULT_OPTIONAL_PERMISSIONS = ["nativeMessaging", "scripting"];
export const VAULT_AUTO_MONITOR_ORIGINS = ["https://*/*"];
const CONTENT_MONITOR_SCRIPT_ID = "tablibrary-login-monitor";
export const STORAGE_PAIRING_KEY = "tabLibraryVaultPairing";
const PENDING_CAPTURE_TTL_MS = 120_000;
const KEEPALIVE_INTERVAL_MS = 20_000;
const AGENT_SIGN_IN_MARKER = /#tablibrary-sign-in=([0-9a-f]{8,64})$/i;
const AGENT_SIGN_IN_TTL_MS = 120_000;
const AGENT_FORM_POLLS = 20;
const AGENT_FORM_POLL_MS = 500;
const AGENT_NEXT_STEP_MS = 1_500;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Creates the vault bridge for one extension instance: the native host
 * connection, pending broker requests, and pending login captures live inside
 * the returned bridge rather than in module state.
 */
export function createVaultBridge({ chrome, sleep = wait }) {
  let nativePort = null;
  const pendingQueue = [];
  let keepaliveTimer = null;
  // Strictly in-memory pending save prompts (auto-expiring, never written to disk).
  const pendingCapturesByTab = new Map();
  // Agent sign-in requests by tab, keyed from the URL marker the app opened.
  const agentSignInsByTab = new Map();
  // Finished request ids, so a reload of the marked URL does not restart one.
  const finishedAgentSignIns = new Set();

  function stopVaultKeepalive() {
    if (keepaliveTimer !== null) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  }

  function startVaultKeepalive() {
    stopVaultKeepalive();
    keepaliveTimer = setInterval(() => {
      if (!nativePort) {
        stopVaultKeepalive();
        return;
      }
      sendBrokerMessage({ op: "ping" }).then(
        (data) => {
          if (data?.locked) {
            stopVaultKeepalive();
            disconnectVaultPort();
          }
        },
        () => {
          stopVaultKeepalive();
        },
      );
    }, KEEPALIVE_INTERVAL_MS);
  }

  function rejectAllPending(message) {
    while (pendingQueue.length) {
      const { reject } = pendingQueue.shift();
      reject(new Error(message));
    }
  }

  function disconnectVaultPort() {
    stopVaultKeepalive();
    if (nativePort) {
      try {
        nativePort.disconnect();
      } catch {
        // Ignore already-closed port.
      }
      nativePort = null;
    }
    rejectAllPending("Native vault broker disconnected.");
  }

  function ensurePort() {
    if (nativePort) return nativePort;
    if (!chrome.runtime?.connectNative) {
      throw new Error(
        "Native messaging permission is not granted. Enable Local Vault first.",
      );
    }
    const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    port.onMessage.addListener((reply) => {
      if (nativePort !== port) return;
      const next = pendingQueue.shift();
      if (!next) return;
      if (reply?.ok) {
        next.resolve(reply.data);
      } else {
        next.reject(
          new Error(reply?.error || "Vault broker rejected request."),
        );
      }
    });
    port.onDisconnect.addListener(() => {
      if (nativePort !== port) return;
      const errMsg = chrome.runtime?.lastError?.message ||
        "Native vault host disconnected. Run `tablibrary vault install-host` if not installed.";
      nativePort = null;
      rejectAllPending(errMsg);
    });
    nativePort = port;
    return port;
  }

  function sendBrokerMessage(payload) {
    return new Promise((resolve, reject) => {
      let port;
      try {
        port = ensurePort();
      } catch (error) {
        reject(error);
        return;
      }
      pendingQueue.push({ resolve, reject });
      try {
        port.postMessage(payload);
      } catch (error) {
        pendingQueue.pop();
        reject(error);
      }
    });
  }

  async function getSavedPairing() {
    try {
      const stored = await chrome.storage?.local?.get(STORAGE_PAIRING_KEY);
      const pair = stored?.[STORAGE_PAIRING_KEY];
      if (
        pair && typeof pair.pairingId === "string" &&
        typeof pair.pairingToken === "string"
      ) {
        return pair;
      }
    } catch {
      // Ignore storage read errors.
    }
    return null;
  }

  async function savePairing(pairing) {
    await chrome.storage?.local?.set({
      [STORAGE_PAIRING_KEY]: {
        pairingId: pairing.pairingId,
        pairingToken: pairing.pairingToken,
        label: pairing.label || "Browser profile",
        browserProfile: pairing.browserProfile || "default",
      },
    });
  }

  async function clearPairing() {
    await chrome.storage?.local?.remove(STORAGE_PAIRING_KEY);
  }

  async function hasVaultPermissions() {
    if (!chrome.permissions?.contains) return false;
    try {
      return await chrome.permissions.contains({
        permissions: VAULT_OPTIONAL_PERMISSIONS,
      });
    } catch {
      return false;
    }
  }

  async function hasAutoMonitorPermission() {
    if (!chrome.permissions?.contains) return false;
    try {
      return await chrome.permissions.contains({
        permissions: ["scripting"],
        origins: VAULT_AUTO_MONITOR_ORIGINS,
      });
    } catch {
      return false;
    }
  }

  async function syncAutoMonitorScript(
    enabled,
    { injectOpenTabs = true } = {},
  ) {
    if (!chrome.scripting?.registerContentScripts) return false;
    const existing = await chrome.scripting.getRegisteredContentScripts?.({
      ids: [CONTENT_MONITOR_SCRIPT_ID],
    }).catch(() => []) || [];
    if (enabled) {
      if (!existing.length) {
        await chrome.scripting.registerContentScripts([{
          id: CONTENT_MONITOR_SCRIPT_ID,
          matches: VAULT_AUTO_MONITOR_ORIGINS,
          js: ["content-monitor.js"],
          runAt: "document_idle",
          persistAcrossSessions: true,
        }]);
      }
      if (
        injectOpenTabs && chrome.tabs?.query && chrome.scripting?.executeScript
      ) {
        try {
          const openTabs = await chrome.tabs.query({ url: "https://*/*" });
          for (const tab of openTabs) {
            if (!tab?.id) continue;
            await chrome.scripting.executeScript({
              target: { tabId: tab.id, frameIds: [0] },
              files: ["content-monitor.js"],
              // Some tabs refuse injection (store pages, discarded tabs); skip them.
            }).catch(() => {});
          }
        } catch {
          // Ignore restricted or unloaded tabs.
        }
      }
      return true;
    }
    if (existing.length) {
      await chrome.scripting.unregisterContentScripts({
        ids: [CONTENT_MONITOR_SCRIPT_ID],
      });
    }
    return false;
  }

  /**
   * Ensures `content-monitor.js` is registered and injected into open HTTPS tabs
   * whenever the user has already granted the optional auto-monitor host permission
   * (for example after an extension reload or browser restart).
   */
  async function ensureAutoMonitorSynced() {
    const granted = await hasAutoMonitorPermission();
    if (granted) {
      await syncAutoMonitorScript(true, { injectOpenTabs: true }).catch(
        () => {},
      );
    }
    return granted;
  }

  function getValidPendingCapture(tabId) {
    if (tabId === undefined || tabId === null) return null;
    const entry = pendingCapturesByTab.get(tabId);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      pendingCapturesByTab.delete(tabId);
      return null;
    }
    return entry;
  }

  function clearPendingCapture(tabId) {
    if (tabId !== undefined && tabId !== null) {
      pendingCapturesByTab.delete(tabId);
      chrome.action?.setBadgeText?.({ tabId, text: "" }).catch?.(() => {});
    }
  }

  function handleTabRemovedForVault(tabId) {
    if (tabId !== undefined && tabId !== null) {
      pendingCapturesByTab.delete(tabId);
      agentSignInsByTab.delete(tabId);
    }
  }

  async function injectInto(tabId, func, args) {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func,
      args,
    });
    return results?.[0]?.result || null;
  }

  /**
   * Notes an agent sign-in when the app opens a page carrying its marker.
   * The request stays with the tab through redirects until it finishes.
   */
  function trackAgentSignIn(tabId, url) {
    const match = AGENT_SIGN_IN_MARKER.exec(String(url || ""));
    if (!match) return;
    const requestId = match[1].toLowerCase();
    if (finishedAgentSignIns.has(requestId)) return;
    if (agentSignInsByTab.get(tabId)?.requestId === requestId) return;
    agentSignInsByTab.set(tabId, {
      requestId,
      expiresAt: Date.now() + AGENT_SIGN_IN_TTL_MS,
      awaitingPassword: false,
      running: false,
      rerun: false,
    });
  }

  async function driveAgentSignIn(tabId) {
    const job = agentSignInsByTab.get(tabId);
    if (!job) return;
    if (job.running) {
      job.rerun = true;
      return;
    }
    job.running = true;
    try {
      do {
        job.rerun = false;
        await agentSignInStep(tabId, job);
      } while (job.rerun && agentSignInsByTab.get(tabId) === job);
    } finally {
      job.running = false;
    }
  }

  /**
   * Waits for a sign-in form, asks the broker (which prompts the user on
   * the first fill), then fills and submits. A username-only step is
   * submitted and the loop waits for the password step that follows.
   */
  async function agentSignInStep(tabId, job) {
    const current = () =>
      agentSignInsByTab.get(tabId) === job && Date.now() <= job.expiresAt;
    if (!current()) {
      if (agentSignInsByTab.get(tabId) === job) agentSignInsByTab.delete(tabId);
      return;
    }
    let auth;
    try {
      auth = await pairedAuthFields();
    } catch {
      agentSignInsByTab.delete(tabId);
      return;
    }
    const finish = async (ok, reason = null) => {
      agentSignInsByTab.delete(tabId);
      finishedAgentSignIns.add(job.requestId);
      if (finishedAgentSignIns.size > 50) {
        finishedAgentSignIns.delete(finishedAgentSignIns.values().next().value);
      }
      await sendBrokerMessage({
        op: "agent_sign_in_result",
        ...auth,
        requestId: job.requestId,
        ok,
        reason,
      }).catch(() => {});
    };
    if (
      !chrome.scripting?.executeScript || !(await hasAutoMonitorPermission())
    ) {
      await finish(
        false,
        "Turn on Detect sign-ins in the TabLibrary extension to let agents sign in.",
      );
      return;
    }

    for (let poll = 0; poll < AGENT_FORM_POLLS; poll++) {
      if (!current()) return;
      const tab = await chrome.tabs?.get?.(tabId).catch(() => null);
      const pageUrl = String(tab?.url || "");
      const origin = normalizeHttpsOrigin(pageUrl);
      if (!origin) return;
      const form = await injectInto(tabId, detectLoginFormInDocument, [origin])
        .catch(() => null);
      const formReady = form?.ok && !form.ambiguous &&
        (job.awaitingPassword ? form.hasPasswordField : form.hasLoginForm);
      if (!formReady) {
        await sleep(AGENT_FORM_POLL_MS);
        continue;
      }

      let secret;
      try {
        secret = await sendBrokerMessage({
          op: "agent_sign_in",
          ...auth,
          requestId: job.requestId,
          pageUrl,
        });
      } catch (error) {
        await finish(false, error?.message || "The vault refused the sign-in.");
        return;
      }
      if (!secret?.ready) return;

      const filled = await injectInto(tabId, fillCredentialsInDocument, [
        secret.origin,
        secret.username || "",
        secret.password || "",
      ]).catch(() => null);
      if (!filled?.ok) {
        await finish(
          false,
          filled?.reason || "Could not fill the sign-in form.",
        );
        return;
      }
      const submitted = await injectInto(tabId, submitLoginFormInDocument, [
        secret.origin,
      ]).catch(() => null);
      if (!submitted?.ok) {
        await finish(
          false,
          submitted?.reason || "Could not submit the sign-in form.",
        );
        return;
      }
      if (filled.filledPassword) {
        await finish(true);
        return;
      }
      job.awaitingPassword = true;
      await sleep(AGENT_NEXT_STEP_MS);
    }
  }

  async function applyPendingCaptureBadge(tabId, pending) {
    await chrome.action?.setBadgeBackgroundColor?.({
      tabId,
      color: pending.isUpdate ? "#c27803" : "#12925f",
    });
    await chrome.action?.setBadgeText?.({
      tabId,
      text: pending.isUpdate ? "UPD" : "SAVE",
    });
  }

  /**
   * Keeps TabLibrary's badge accurate across page navigations (for example
   * `/login` -> `/dashboard` or `login.acme.com` -> `app.acme.com`):
   * - Re-applies unexpired `SAVE` / `UPD` badges after a same-site redirect
   *   (Chrome automatically wipes per-tab badges on navigation).
   * - Clears pending captures when navigating away to a different site.
   * - Updates the match count badge while the vault is unlocked on HTTPS pages.
   */
  async function handleTabUpdatedForVault(tabId, changeInfo, tab) {
    if (tabId === undefined || tabId === null) return;
    if (changeInfo?.status !== "complete" && !changeInfo?.url) return;
    const tabUrl = changeInfo?.url || tab?.url || "";
    trackAgentSignIn(tabId, tabUrl);
    if (changeInfo?.status === "complete" && agentSignInsByTab.has(tabId)) {
      await driveAgentSignIn(tabId).catch(() => {});
    }
    const liveOrigin = normalizeHttpsOrigin(tabUrl);
    const pending = getValidPendingCapture(tabId);

    if (pending) {
      const sameSite = Boolean(
        liveOrigin &&
          registrableDomain(liveOrigin) &&
          registrableDomain(liveOrigin) === registrableDomain(pending.origin),
      );
      if (sameSite) {
        // The tab may have closed since the capture; the badge is cosmetic.
        await applyPendingCaptureBadge(tabId, pending).catch(() => {});
        return;
      }
      if (tabUrl && !tabUrl.startsWith("about:")) {
        clearPendingCapture(tabId);
      }
    }

    if (!liveOrigin || !nativePort) return;
    try {
      const auth = await pairedAuthFields();
      const data = await sendBrokerMessage({
        op: "list_all_entries",
        ...auth,
      });
      const entries = Array.isArray(data?.entries) ? data.entries : [];
      const matchCount = entries.filter((e) =>
        Boolean(classifyEntryForUrl(e, tabUrl, []))
      ).length;
      if (matchCount > 0 && !getValidPendingCapture(tabId)) {
        await chrome.action?.setBadgeBackgroundColor?.({
          tabId,
          color: "#5b4fe0",
        });
        await chrome.action?.setBadgeText?.({
          tabId,
          text: String(matchCount),
        });
      }
    } catch {
      // Ignore when locked, unpaired, or host unavailable.
    }
  }

  async function pairedAuthFields() {
    const pairing = await getSavedPairing();
    if (!pairing) {
      throw new Error(
        "This browser profile is not paired with the local vault.",
      );
    }
    return {
      pairingId: pairing.pairingId,
      pairingToken: pairing.pairingToken,
    };
  }

  async function handleVaultMessage(message, sender = null) {
    switch (message.type) {
      case "VAULT_STATUS": {
        const permissionsGranted = await hasVaultPermissions();
        const autoMonitorEnabled = await hasAutoMonitorPermission();
        if (autoMonitorEnabled) {
          syncAutoMonitorScript(true, { injectOpenTabs: true }).catch((error) =>
            console.warn("Could not sync the login monitor:", error)
          );
        }
        const pairing = await getSavedPairing();
        if (!permissionsGranted) {
          return {
            ok: true,
            permissionsGranted: false,
            autoMonitorEnabled,
            paired: Boolean(pairing),
            pairingLabel: pairing?.label || null,
            hostConnected: false,
            broker: null,
          };
        }
        try {
          const broker = await sendBrokerMessage({ op: "status" });
          return {
            ok: true,
            permissionsGranted: true,
            autoMonitorEnabled,
            paired: Boolean(pairing),
            pairingLabel: pairing?.label || null,
            hostConnected: true,
            broker,
          };
        } catch (error) {
          return {
            ok: true,
            permissionsGranted: true,
            autoMonitorEnabled,
            paired: Boolean(pairing),
            pairingLabel: pairing?.label || null,
            hostConnected: false,
            hostError: error.message,
            broker: null,
          };
        }
      }

      case "VAULT_SET_AUTO_MONITOR": {
        const enabled = Boolean(message.enabled);
        await syncAutoMonitorScript(enabled);
        return { ok: true, autoMonitorEnabled: enabled };
      }

      case "VAULT_LOGIN_FORM_DETECTED": {
        const tabId = sender?.tab?.id;
        const origin = normalizeHttpsOrigin(message.originUrl);
        if (!tabId || !origin || !nativePort) return { ok: true };
        try {
          const auth = await pairedAuthFields();
          const data = await sendBrokerMessage({
            op: "list_entries_for_origin",
            ...auth,
            originUrl: origin,
          });
          const count = Array.isArray(data?.entries) ? data.entries.length : 0;
          if (count > 0 && !getValidPendingCapture(tabId)) {
            await chrome.action?.setBadgeBackgroundColor?.({
              tabId,
              color: "#5b4fe0",
            });
            await chrome.action?.setBadgeText?.({ tabId, text: String(count) });
          }
        } catch {
          // Ignore when locked or unpaired.
        }
        return { ok: true };
      }

      case "VAULT_CAPTURE_CANDIDATE": {
        const tabId = sender?.tab?.id ?? message.tabId;
        const origin = normalizeHttpsOrigin(
          message.originUrl || message.loginUrl,
        );
        const password = typeof message.password === "string"
          ? message.password
          : "";
        if (tabId === undefined || tabId === null || !origin || !password) {
          return { ok: false, error: "Invalid capture candidate." };
        }
        const username = String(message.username || "").trim().slice(0, 256);
        const isPasswordChange = Boolean(message.isPasswordChange);
        let isUpdate = false;
        if (nativePort) {
          try {
            const auth = await pairedAuthFields();
            const listRes = await sendBrokerMessage({
              op: "list_all_entries",
              ...auth,
            });
            const matched = findMatchingLoginForCapture(
              listRes?.entries || [],
              origin,
              username,
              isPasswordChange,
            );
            if (matched) {
              const secretRes = await sendBrokerMessage({
                op: "get_entry_secret",
                ...auth,
                entryId: matched.id,
              });
              if ((secretRes?.password || "") === password) {
                clearPendingCapture(tabId);
                return { ok: true, unchanged: true };
              }
              isUpdate = true;
            }
          } catch {
            // Locked, unpaired, or host unavailable: keep capture in RAM until user unlocks.
          }
        }
        const pendingObj = {
          origin,
          loginUrl: typeof message.loginUrl === "string"
            ? message.loginUrl
            : origin,
          title: String(message.title || origin).slice(0, 160),
          username,
          password,
          isPasswordChange,
          isUpdate,
          expiresAt: Date.now() + PENDING_CAPTURE_TTL_MS,
        };
        pendingCapturesByTab.set(tabId, pendingObj);
        await applyPendingCaptureBadge(tabId, pendingObj);
        return { ok: true, isUpdate };
      }

      case "VAULT_DETECT_ACTIVE_TAB": {
        const [activeTab] = await chrome.tabs.query({
          active: true,
          currentWindow: true,
        });
        const tabId = activeTab?.id;
        const liveOrigin = normalizeHttpsOrigin(
          activeTab?.url || activeTab?.pendingUrl || "",
        );
        const pending = getValidPendingCapture(tabId);
        let detected = null;
        if (tabId && liveOrigin && chrome.scripting?.executeScript) {
          try {
            const results = await chrome.scripting.executeScript({
              target: { tabId, frameIds: [0] },
              func: detectLoginFormInDocument,
              args: [liveOrigin],
            });
            detected = results?.[0]?.result || null;
          } catch {
            detected = null;
          }
        }
        return {
          ok: true,
          origin: liveOrigin,
          detected,
          pendingCapture: pending
            ? {
              origin: pending.origin,
              loginUrl: pending.loginUrl,
              title: pending.title,
              username: pending.username,
              password: pending.password,
              isPasswordChange: Boolean(pending.isPasswordChange),
            }
            : null,
        };
      }

      case "VAULT_DISMISS_PENDING_CAPTURE": {
        const [activeTab] = await chrome.tabs.query({
          active: true,
          currentWindow: true,
        });
        clearPendingCapture(activeTab?.id);
        return { ok: true };
      }

      case "VAULT_PAIR": {
        const label = String(message.label || "Browser profile").trim().slice(
          0,
          80,
        ) || "Browser profile";
        const browserProfile =
          String(message.browserProfile || "default").trim()
            .slice(0, 80) || "default";
        const paired = await sendBrokerMessage({
          op: "pair",
          label,
          extensionId: chrome.runtime?.id || "",
          browserProfile,
        });
        await savePairing(paired);
        return {
          ok: true,
          pairingId: paired.pairingId,
          label: paired.label,
        };
      }

      case "VAULT_UNPAIR_LOCAL": {
        disconnectVaultPort();
        await clearPairing();
        return { ok: true };
      }

      case "VAULT_UNLOCK": {
        const auth = await pairedAuthFields();
        const req = { op: "unlock", ...auth };
        if (message.quickUnlock === true) {
          req.quickUnlock = true;
        } else if (
          typeof message.recoveryKey === "string" && message.recoveryKey.trim()
        ) {
          req.recoveryKey = message.recoveryKey.trim();
        } else {
          req.passphrase = String(message.passphrase || "");
          if (typeof message.totpCode === "string" && message.totpCode.trim()) {
            req.totpCode = message.totpCode.trim();
          } else if (message.userPresence === true) {
            req.userPresence = true;
          }
        }
        const data = await sendBrokerMessage(req);
        startVaultKeepalive();
        return { ok: true, data };
      }

      case "VAULT_LOCK": {
        stopVaultKeepalive();
        try {
          if (nativePort) {
            await sendBrokerMessage({ op: "lock" });
          }
        } finally {
          disconnectVaultPort();
        }
        return { ok: true, locked: true };
      }

      case "VAULT_LIST_FOR_ORIGIN": {
        const auth = await pairedAuthFields();
        const origin = normalizeHttpsOrigin(message.originUrl);
        if (!origin) {
          return {
            ok: true,
            origin: null,
            entries: [],
            blockedReason: "Only https:// pages can match vault logins.",
          };
        }
        const data = await sendBrokerMessage({
          op: "list_entries_for_origin",
          ...auth,
          originUrl: origin,
        });
        return { ok: true, ...data };
      }

      case "VAULT_LIST_ALL": {
        const auth = await pairedAuthFields();
        const data = await sendBrokerMessage({
          op: "list_all_entries",
          ...auth,
        });
        return { ok: true, ...data };
      }

      case "VAULT_LIST_SAVED_PAGES": {
        const auth = await pairedAuthFields();
        const data = await sendBrokerMessage({
          op: "list_saved_pages",
          ...auth,
        });
        return { ok: true, ...data };
      }

      case "VAULT_PAGE_CONTEXT": {
        const auth = await pairedAuthFields();
        const data = await sendBrokerMessage({
          op: "page_context",
          ...auth,
          pageUrl: String(message.pageUrl || ""),
        });
        return { ok: true, page: data?.page || null };
      }

      case "VAULT_UPDATE_PAGE_NOTE": {
        const auth = await pairedAuthFields();
        const data = await sendBrokerMessage({
          op: "update_page_note",
          ...auth,
          pageId: message.pageId,
          pageUrl: message.pageUrl,
          expectedNotesMarkdown: message.expectedNotesMarkdown,
          notesMarkdown: message.notesMarkdown,
        });
        return { ok: true, ...data };
      }

      case "VAULT_GET_ENTRY_SECRET": {
        const auth = await pairedAuthFields();
        const data = await sendBrokerMessage({
          op: "get_entry_secret",
          ...auth,
          entryId: String(message.entryId || ""),
        });
        return { ok: true, entry: data };
      }

      case "VAULT_COPY_SECRET": {
        const auth = await pairedAuthFields();
        const request = typeof message.text === "string"
          ? { text: message.text }
          : {
            entryId: String(message.entryId || ""),
            field: String(message.field || ""),
          };
        const data = await sendBrokerMessage({
          op: "copy_secret",
          ...auth,
          ...request,
        });
        return { ok: true, ...data };
      }

      case "VAULT_DELETE_ENTRY": {
        const auth = await pairedAuthFields();
        const data = await sendBrokerMessage({
          op: "delete_entry",
          ...auth,
          entryId: String(message.entryId || ""),
        });
        return { ok: true, ...data };
      }

      case "VAULT_BIND_PAGE": {
        const auth = await pairedAuthFields();
        const data = await sendBrokerMessage({
          op: "bind_page",
          ...auth,
          pageId: String(message.pageId || ""),
          entryId: String(message.entryId || ""),
          preferred: Boolean(message.preferred),
        });
        return { ok: true, binding: data };
      }

      case "VAULT_GENERATE": {
        const auth = await pairedAuthFields();
        const data = await sendBrokerMessage({
          op: "generate",
          ...auth,
          ...(message.policy ? { policy: message.policy } : {}),
        });
        return { ok: true, generated: data };
      }

      case "VAULT_UPSERT_ENTRY": {
        const auth = await pairedAuthFields();
        const data = await sendBrokerMessage({
          op: "upsert_entry",
          ...auth,
          entry: message.entry,
          ...(message.bindPageId
            ? {
              bindPageId: message.bindPageId,
              preferred: message.preferred === true,
            }
            : {}),
        });
        return { ok: true, entry: data };
      }

      case "VAULT_APPROVE_ORIGIN": {
        const auth = await pairedAuthFields();
        const origin = normalizeHttpsOrigin(message.originUrl);
        if (!origin) {
          throw new Error("Only exact https:// origins can be approved.");
        }
        const data = await sendBrokerMessage({
          op: "approve_origin",
          ...auth,
          entryId: String(message.entryId || ""),
          originUrl: origin,
        });
        return { ok: true, entry: data };
      }

      case "VAULT_FILL_ACTIVE_TAB": {
        const auth = await pairedAuthFields();
        const [activeTab] = await chrome.tabs.query({
          active: true,
          currentWindow: true,
        });
        if (!activeTab?.id) {
          throw new Error("No active browser tab to fill.");
        }
        const liveUrl = activeTab.url || activeTab.pendingUrl || "";
        const liveOrigin = normalizeHttpsOrigin(liveUrl);
        if (!liveOrigin) {
          throw new Error("Refused: active tab is not an https:// page.");
        }
        if (
          message.expectedOrigin &&
          normalizeHttpsOrigin(message.expectedOrigin) !== liveOrigin
        ) {
          throw new Error(
            "Navigation detected: active tab origin changed before fill.",
          );
        }

        const secret = await sendBrokerMessage({
          op: "get_fill_secret",
          ...auth,
          entryId: String(message.entryId || ""),
          originUrl: liveOrigin,
          pageUrl: liveUrl,
        });

        // Re-check active tab right before script injection to guard against races.
        const [rechecked] = await chrome.tabs.query({
          active: true,
          currentWindow: true,
        });
        const recheckedOrigin = normalizeHttpsOrigin(
          rechecked?.url || rechecked?.pendingUrl || "",
        );
        if (
          !rechecked || rechecked.id !== activeTab.id ||
          recheckedOrigin !== liveOrigin
        ) {
          throw new Error(
            "Fill cancelled: active tab changed before injection.",
          );
        }

        if (!chrome.scripting?.executeScript) {
          throw new Error("Scripting permission is required to fill forms.");
        }
        const results = await chrome.scripting.executeScript({
          target: { tabId: activeTab.id, frameIds: [0] },
          func: fillCredentialsInDocument,
          args: [liveOrigin, secret.username || "", secret.password || ""],
        });
        const outcome = results?.[0]?.result || {
          ok: false,
          filledUsername: false,
          filledPassword: false,
          reason: "Could not access page document.",
        };
        if (!outcome.ok) {
          throw new Error(outcome.reason || "Could not fill login form.");
        }
        return {
          ok: true,
          filledUsername: Boolean(outcome.filledUsername),
          filledPassword: Boolean(outcome.filledPassword),
        };
      }

      default:
        return { ok: false, error: "Unsupported vault command." };
    }
  }

  /**
   * Fills the active tab when exactly one login is approved for its address,
   * and reports whether it did. A locked vault, several matches, or a page
   * without a login form is left for the popup, where the person decides.
   */
  async function fillOnlyMatch() {
    try {
      const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      const url = tab?.url || tab?.pendingUrl || "";
      const origin = normalizeHttpsOrigin(url);
      if (!origin) return false;
      const data = await sendBrokerMessage({
        op: "list_all_entries",
        ...(await pairedAuthFields()),
      });
      const matches = (data?.entries || []).filter((entry) =>
        classifyEntryForUrl(entry, url)?.tier === "exact"
      );
      if (matches.length !== 1) return false;
      const outcome = await handleVaultMessage({
        type: "VAULT_FILL_ACTIVE_TAB",
        entryId: matches[0].id,
        expectedOrigin: origin,
      });
      return outcome.filledUsername || outcome.filledPassword;
    } catch (error) {
      console.warn("The fill shortcut could not fill this page:", error);
      return false;
    }
  }

  return {
    disconnectVaultPort,
    ensureAutoMonitorSynced,
    fillOnlyMatch,
    handleTabRemovedForVault,
    handleTabUpdatedForVault,
    handleVaultMessage,
  };
}
