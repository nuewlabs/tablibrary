// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import {
  fillCredentialsInDocument,
  normalizeHttpsOrigin,
} from "./autofill.js";

export const NATIVE_HOST_NAME = "com.nuewlabs.tablibrary.vault";
export const VAULT_OPTIONAL_PERMISSIONS = [
  "nativeMessaging",
  "activeTab",
  "scripting",
];
export const STORAGE_PAIRING_KEY = "tabLibraryVaultPairing";

let nativePort = null;
const pendingQueue = [];

function rejectAllPending(message) {
  while (pendingQueue.length) {
    const { reject } = pendingQueue.shift();
    reject(new Error(message));
  }
}

export function disconnectVaultPort() {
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
      next.reject(new Error(reply?.error || "Vault broker rejected request."));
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

export function sendBrokerMessage(payload) {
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

export async function getSavedPairing() {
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

export async function savePairing(pairing) {
  await chrome.storage?.local?.set({
    [STORAGE_PAIRING_KEY]: {
      pairingId: pairing.pairingId,
      pairingToken: pairing.pairingToken,
      label: pairing.label || "Browser profile",
      browserProfile: pairing.browserProfile || "default",
    },
  });
}

export async function clearPairing() {
  await chrome.storage?.local?.remove(STORAGE_PAIRING_KEY);
}

export async function hasVaultPermissions() {
  if (!chrome.permissions?.contains) return false;
  try {
    return await chrome.permissions.contains({
      permissions: VAULT_OPTIONAL_PERMISSIONS,
    });
  } catch {
    return false;
  }
}

async function pairedAuthFields() {
  const pairing = await getSavedPairing();
  if (!pairing) {
    throw new Error("This browser profile is not paired with the local vault.");
  }
  return {
    pairingId: pairing.pairingId,
    pairingToken: pairing.pairingToken,
  };
}

export async function handleVaultMessage(message) {
  switch (message.type) {
    case "VAULT_STATUS": {
      const permissionsGranted = await hasVaultPermissions();
      const pairing = await getSavedPairing();
      if (!permissionsGranted) {
        return {
          ok: true,
          permissionsGranted: false,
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
          paired: Boolean(pairing),
          pairingLabel: pairing?.label || null,
          hostConnected: true,
          broker,
        };
      } catch (error) {
        return {
          ok: true,
          permissionsGranted: true,
          paired: Boolean(pairing),
          pairingLabel: pairing?.label || null,
          hostConnected: false,
          hostError: error.message,
          broker: null,
        };
      }
    }

    case "VAULT_PAIR": {
      const label = String(message.label || "Browser profile").trim().slice(
        0,
        80,
      ) || "Browser profile";
      const browserProfile = String(message.browserProfile || "default").trim()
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
      if (typeof message.recoveryKey === "string" && message.recoveryKey.trim()) {
        req.recoveryKey = message.recoveryKey.trim();
      } else {
        req.passphrase = String(message.passphrase || "");
        if (typeof message.totpCode === "string" && message.totpCode.trim()) {
          req.totpCode = message.totpCode.trim();
        }
      }
      const data = await sendBrokerMessage(req);
      return { ok: true, data };
    }

    case "VAULT_LOCK": {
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
      const liveOrigin = normalizeHttpsOrigin(
        activeTab.url || activeTab.pendingUrl || "",
      );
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
      });

      // Re-check active tab right before script injection to guard against races.
      const [rechecked] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      const recheckedOrigin = normalizeHttpsOrigin(
        rechecked?.url || rechecked?.pendingUrl || "",
      );
      if (!rechecked || rechecked.id !== activeTab.id || recheckedOrigin !== liveOrigin) {
        throw new Error("Fill cancelled: active tab changed before injection.");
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
