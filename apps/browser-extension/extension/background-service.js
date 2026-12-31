// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { DEFAULT_PORT } from "./config.js";
import { createVaultBridge } from "./vault-bridge.js";

const DEFAULT_TITLE = "TabLibrary";

const STORAGE_PORT_KEY = "tabLibraryPort";

export const MAX_OPEN_TABS = 50;

// Matches the dashboard's site icon limit: about 16 KB of image bytes.
const MAX_SITE_ICON_CHARS = 22_000;

const MAX_ICON_REQUEST_URLS = 500;

const FAVICON_SIZE = 32;

// A page the browser has never visited, used to recognize its generic icon.
const UNKNOWN_SITE_URL = "https://tablibrary.invalid/";

const ICON_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/svg+xml",
]);

function parsePort(value) {
  const num = Number(value);
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : null;
}

function warnMonitorSync(error) {
  console.warn("Could not sync the login monitor:", error);
}

/** Origins the local TabLibrary dashboard is served from. */
function libraryOrigins(port) {
  return [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
}

function isAllowedSender(senderUrl, port) {
  let origin;
  try {
    origin = new URL(senderUrl);
  } catch {
    return false;
  }
  if (!libraryOrigins(port).includes(origin.origin)) return false;
  return (
    ["/", "/index.html"].includes(origin.pathname) ||
    /^\/history\/?$/.test(origin.pathname) ||
    /^\/organize(?:\/[^/]+)?\/?$/.test(origin.pathname) ||
    /^\/ws\/[^/]+(?:\/(?:pinned|review|duplicates|organize|category\/[^/]+|plans\/[^/]+)?)?\/?$/
      .test(
        origin.pathname,
      )
  );
}

function workspaceFromUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const match = parsed.pathname.match(/^\/ws\/([^/]+)(?:\/|$)/);
    if (match) return decodeURIComponent(match[1]);
    return parsed.searchParams.get("workspace") || null;
  } catch {
    return null;
  }
}

function libraryUrl(port, params = {}, workspace = null) {
  const basePath = workspace ? `/ws/${encodeURIComponent(workspace)}` : "/";
  const url = new URL(basePath, libraryOrigins(port)[0]);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && String(value) !== "") {
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

function isLibraryTab(tabUrl, port) {
  try {
    const parsed = new URL(tabUrl);
    return libraryOrigins(port).includes(parsed.origin);
  } catch {
    return false;
  }
}

const PAGE_PANES = new Set(["logins", "notes", "secure", "page"]);

function iconHost(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.hostname.toLowerCase().replace(/^www\./, "") || null;
  } catch {
    return null;
  }
}

async function toDataUri(response) {
  const type = (response.headers.get("content-type") || "image/png")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!ICON_TYPES.has(type)) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length) return null;
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return `data:${type};base64,${btoa(binary)}`;
}

const FOCUS_TRACKING_PARAMS = new Set([
  "fbclid",
  "gclid",
  "mc_cid",
  "mc_eid",
  "ref",
  "ref_src",
]);

function parseFocusUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !iconHost(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl);
    const origin = parsed.origin.toLowerCase();
    let pathname = parsed.pathname || "/";
    if (pathname.length > 1) {
      pathname = pathname.replace(/\/+$/, "") || "/";
    }
    const kept = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      const lower = k.toLowerCase();
      if (lower.startsWith("utm_") || FOCUS_TRACKING_PARAMS.has(lower)) {
        continue;
      }
      kept.push([k, v]);
    }
    kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const qs = kept
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");
    return {
      href: parsed.href,
      origin,
      pathname,
      canonical: `${origin}${pathname}${qs ? `?${qs}` : ""}`,
    };
  } catch {
    return null;
  }
}

/**
 * Registers the extension's message, command, and tab listeners against the
 * given browser APIs. Production passes the real `chrome` and `fetch`; tests
 * pass fakes.
 */
export function startBackground({
  chrome,
  fetch,
  vault = createVaultBridge({ chrome }),
}) {
  async function getConfiguredPort() {
    try {
      const stored = await chrome.storage?.local?.get(STORAGE_PORT_KEY);
      return parsePort(stored?.[STORAGE_PORT_KEY]) ?? DEFAULT_PORT;
    } catch {
      return DEFAULT_PORT;
    }
  }

  async function setConfiguredPort(port) {
    if (port === null || port === undefined || port === "") {
      await chrome.storage?.local?.remove?.(STORAGE_PORT_KEY);
      return DEFAULT_PORT;
    }
    const parsed = parsePort(port);
    if (!parsed) {
      throw new Error("Port must be an integer between 1 and 65535.");
    }
    if (parsed === DEFAULT_PORT) {
      await chrome.storage?.local?.remove?.(STORAGE_PORT_KEY);
    } else {
      await chrome.storage?.local?.set?.({ [STORAGE_PORT_KEY]: parsed });
    }
    return parsed;
  }

  async function focusOrOpenLibrary(port, params = {}) {
    const tabs = await chrome.tabs.query({});
    const currentWin = await chrome.windows?.getLastFocused?.().catch(() =>
      null
    );
    const matching = tabs.filter((tab) =>
      isLibraryTab(tab.url || tab.pendingUrl, port)
    );
    const existing =
      matching.find((tab) => currentWin && tab.windowId === currentWin.id) ||
      matching[0];

    const hasParams = Object.values(params).some(
      (v) => v !== undefined && v !== null && String(v) !== "",
    );

    if (existing) {
      let targetUrl;
      if (hasParams) {
        const merged = { ...params };
        const existingWs = workspaceFromUrl(
          existing.url || existing.pendingUrl,
        );
        const targetWs = merged.workspace || existingWs || null;
        delete merged.workspace;
        targetUrl = libraryUrl(port, merged, targetWs);
      }
      const updateProps = targetUrl
        ? { url: targetUrl, active: true }
        : { active: true };
      const updated = await chrome.tabs.update(existing.id, updateProps);
      if (existing.windowId !== undefined && chrome.windows?.update) {
        await chrome.windows.update(existing.windowId, { focused: true });
      }
      return updated || existing;
    }

    const targetWs = params.workspace || null;
    const cleanParams = { ...params };
    delete cleanParams.workspace;
    return await chrome.tabs.create({
      url: libraryUrl(port, cleanParams, targetWs),
    });
  }

  /**
   * Opens TabLibrary's save form for the active tab. A saved page opens for
   * editing, or in its page pane on the `pane` tab when one is given.
   */
  async function saveCurrentTab(
    port,
    { workspace = null, pane = null } = {},
  ) {
    const [active] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    const rawUrl = active?.url || active?.pendingUrl || "";
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error("The active tab does not have a saveable URL.");
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new Error("Only HTTP(S) pages can be saved from the active tab.");
    }
    return await focusOrOpenLibrary(port, {
      add: "1",
      url: rawUrl,
      title: active?.title || "",
      ...(typeof workspace === "string" && workspace ? { workspace } : {}),
      ...(PAGE_PANES.has(pane) ? { pane } : {}),
    });
  }

  function faviconUrl(pageUrl) {
    const url = new URL(chrome.runtime.getURL("/_favicon/"));
    url.searchParams.set("pageUrl", pageUrl);
    url.searchParams.set("size", String(FAVICON_SIZE));
    return url.toString();
  }

  /** Reads a site's icon from the browser's own favicon cache; never the network. */
  async function cachedIcon(pageUrl) {
    try {
      const response = await fetch(faviconUrl(pageUrl));
      if (!response.ok) return null;
      return await toDataUri(response);
    } catch (error) {
      console.warn(`Could not read the cached icon for ${pageUrl}:`, error);
      return null;
    }
  }

  /** One cached icon per hostname, skipping the browser's generic globe. */
  async function collectSiteIcons(tabs) {
    const pageByHost = new Map();
    for (const tab of tabs) {
      const url = tab.url ?? tab.pendingUrl;
      const host = iconHost(url);
      if (host && !pageByHost.has(host)) pageByHost.set(host, url);
    }
    if (!pageByHost.size) return {};
    const generic = await cachedIcon(UNKNOWN_SITE_URL);
    const icons = {};
    await Promise.all(
      [...pageByHost].map(async ([host, pageUrl]) => {
        const icon = await cachedIcon(pageUrl);
        if (icon && icon !== generic && icon.length <= MAX_SITE_ICON_CHARS) {
          icons[host] = icon;
        }
      }),
    );
    return icons;
  }

  /** The http(s) URLs of every open tab, for the dashboard's open-now dots. */
  async function openTabUrls() {
    const tabs = await chrome.tabs.query({});
    const urls = new Set();
    for (const tab of tabs) {
      const url = tab.url ?? tab.pendingUrl;
      if (iconHost(url)) urls.add(url);
    }
    return [...urls];
  }

  /**
   * Activates an already-open http(s) tab matching this URL (exact, canonical,
   * same origin + path, or optional same-origin login redirect) and raises its
   * window.
   */
  async function focusTabByUrl(
    rawUrl,
    { fallbackUrls = [], matchOrigin = false } = {},
  ) {
    const primary = parseFocusUrl(rawUrl);
    if (!primary) {
      return { ok: false, error: "Expected an open http(s) page URL." };
    }
    const candidates = [primary];
    if (Array.isArray(fallbackUrls)) {
      for (const extra of fallbackUrls) {
        const parsed = parseFocusUrl(extra);
        if (parsed && !candidates.some((c) => c.href === parsed.href)) {
          candidates.push(parsed);
        }
      }
    }
    const tabs = await chrome.tabs.query({});
    const parsedTabs = [];
    for (const t of tabs) {
      const raw = t.url ?? t.pendingUrl;
      const parsed = parseFocusUrl(raw);
      if (parsed) parsedTabs.push({ tab: t, raw, parsed });
    }
    const findMatch = (predicate) => {
      for (const candidate of candidates) {
        const hit = parsedTabs.find((entry) => predicate(entry, candidate));
        if (hit) return hit.tab;
      }
      return null;
    };
    const tab =
      findMatch((entry, c) =>
        entry.raw === c.href || entry.parsed.href === c.href
      ) ||
      findMatch((entry, c) => entry.parsed.canonical === c.canonical) ||
      findMatch(
        (entry, c) =>
          entry.parsed.origin === c.origin &&
          entry.parsed.pathname === c.pathname,
      ) ||
      (matchOrigin === true
        ? findMatch((entry, c) => entry.parsed.origin === c.origin)
        : null);
    if (!tab) return { ok: true, focused: false };
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return { ok: true, focused: true };
  }

  async function collectTabs({ withIcons = false } = {}) {
    const [tabs, groups] = await Promise.all([
      chrome.tabs.query({}),
      chrome.tabGroups.query({}),
    ]);
    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      groups,
      ...(withIcons ? { siteIcons: await collectSiteIcons(tabs) } : {}),
      tabs: tabs.map((tab) => ({
        id: tab.id,
        windowId: tab.windowId,
        index: tab.index,
        title: tab.title ?? null,
        url: tab.url ?? tab.pendingUrl ?? null,
        groupId: tab.groupId,
        pinned: tab.pinned,
        incognito: tab.incognito,
        category: null,
        tags: [],
      })),
    };
  }

  async function exportTabsToJson() {
    try {
      await chrome.action.setBadgeText({ text: "" });
      await chrome.action.setTitle({ title: DEFAULT_TITLE });

      const output = await collectTabs();

      await chrome.downloads.download({
        url: "data:application/json;charset=utf-8," +
          encodeURIComponent(JSON.stringify(output, null, 2)),
        filename: "chrome-tabs.json",
        saveAs: true,
      });
      return { ok: true, count: output.tabs.length };
    } catch (error) {
      console.error("Could not export Chrome tabs:", error);
      await chrome.action.setBadgeText({ text: "ERR" });
      await chrome.action.setTitle({
        title: "Export failed; inspect the extension's service worker console",
      });
      throw error;
    }
  }

  /** Opens the popup, or marks the toolbar icon where the browser cannot. */
  async function openPopupToFill() {
    try {
      await chrome.action.openPopup();
    } catch {
      const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      await chrome.action.setBadgeText({ tabId: tab?.id, text: "!" });
      await chrome.action.setTitle({
        tabId: tab?.id,
        title: "Open TabLibrary to fill a login",
      });
    }
  }

  async function openTabSet(message) {
    if (!Array.isArray(message?.urls)) {
      return { ok: false, error: "Expected a list of URLs to open." };
    }
    if (message.active !== undefined && typeof message.active !== "boolean") {
      return { ok: false, error: "active must be a boolean." };
    }
    if (message.urls.length > MAX_OPEN_TABS) {
      return {
        ok: false,
        error: `Cannot open more than ${MAX_OPEN_TABS} pages at once.`,
      };
    }
    const seen = new Set();
    const urls = [];
    for (const raw of message.urls) {
      if (typeof raw !== "string") continue;
      try {
        const parsed = new URL(raw.trim());
        if (!["http:", "https:"].includes(parsed.protocol)) continue;
        const normalized = parsed.toString();
        if (!seen.has(normalized)) {
          seen.add(normalized);
          urls.push(normalized);
        }
      } catch {
        // Skip unparseable URL
      }
    }
    if (!urls.length) {
      return { ok: false, error: "No openable HTTP(S) pages to open." };
    }

    let windowId;
    let tabIds = [];
    if (message.newWindow !== false && chrome.windows?.create) {
      const win = await chrome.windows.create({
        url: urls,
        focused: message.active !== false,
      });
      windowId = win?.id;
      if (Array.isArray(win?.tabs) && win.tabs.length) {
        tabIds = win.tabs.map((t) => t.id).filter((id) => id !== undefined);
      } else if (windowId !== undefined && chrome.tabs?.query) {
        const winTabs = await chrome.tabs.query({ windowId });
        tabIds = winTabs.map((t) => t.id).filter((id) => id !== undefined);
      }
      if (windowId !== undefined) {
        for (let i = tabIds.length; i < urls.length; i++) {
          const tab = await chrome.tabs.create({
            windowId,
            url: urls[i],
            active: message.active !== false && i === 0,
          });
          if (tab?.id !== undefined) tabIds.push(tab.id);
        }
      }
    } else {
      for (let i = 0; i < urls.length; i++) {
        const tab = await chrome.tabs.create({
          url: urls[i],
          active: message.active !== false && i === 0,
        });
        if (tab?.id !== undefined) tabIds.push(tab.id);
        if (windowId === undefined && tab?.windowId !== undefined) {
          windowId = tab.windowId;
        }
      }
    }

    let groupId = null;
    let grouped = false;
    let warning = null;
    if (message.group !== false && tabIds.length && chrome.tabs?.group) {
      try {
        const groupOptions = windowId !== undefined
          ? { tabIds, createProperties: { windowId } }
          : { tabIds };
        groupId = await chrome.tabs.group(groupOptions);
        if (
          typeof message.title === "string" && message.title.trim() &&
          chrome.tabGroups?.update
        ) {
          await chrome.tabGroups.update(groupId, {
            title: message.title.trim().slice(0, 80),
          });
        }
        grouped = true;
      } catch (error) {
        console.warn("Could not group opened tabs:", error);
        groupId = null;
        grouped = false;
        warning = error?.message || "Tab grouping failed.";
      }
    }

    return {
      ok: true,
      opened: urls.length,
      groupId,
      grouped,
      ...(warning ? { warning } : {}),
    };
  }

  chrome.runtime.onMessageExternal.addListener(
    (message, sender, sendResponse) => {
      (async () => {
        const port = await getConfiguredPort();
        if (!isAllowedSender(sender?.url, port)) {
          console.warn("Rejected an external TabLibrary request.");
          return {
            ok: false,
            error: `Only the local TabLibrary on port ${port} is permitted.`,
          };
        }
        if (message?.type === "TAB_LIBRARY_SNAPSHOT") {
          try {
            return {
              ok: true,
              snapshot: await collectTabs({ withIcons: true }),
            };
          } catch (error) {
            console.error("Could not collect Chrome tabs:", error);
            return {
              ok: false,
              error: "Unable to read Chrome tabs. Check the extension console.",
            };
          }
        }
        if (message?.type === "TAB_LIBRARY_SITE_ICONS") {
          const pageUrls = Array.isArray(message.pageUrls)
            ? message.pageUrls
              .filter((url) => typeof url === "string" && iconHost(url))
              .slice(0, MAX_ICON_REQUEST_URLS)
            : [];
          return {
            ok: true,
            siteIcons: await collectSiteIcons(pageUrls.map((url) => ({ url }))),
          };
        }
        if (message?.type === "TAB_LIBRARY_OPEN_URLS") {
          try {
            return { ok: true, urls: await openTabUrls() };
          } catch (error) {
            console.error("Could not list open tabs:", error);
            return {
              ok: false,
              error: "Unable to read open tabs. Check the extension console.",
            };
          }
        }
        if (message?.type === "TAB_LIBRARY_FOCUS_URL") {
          try {
            return await focusTabByUrl(message.url, {
              fallbackUrls: message.fallbackUrls,
              matchOrigin: message.matchOrigin === true,
            });
          } catch (error) {
            console.error("Could not focus the open tab:", error);
            return {
              ok: false,
              error:
                "Unable to switch to the open tab. Check the extension console.",
            };
          }
        }
        if (message?.type === "TAB_LIBRARY_OPEN_SET") {
          try {
            return await openTabSet(message);
          } catch (error) {
            console.error("Could not open pages in Chrome:", error);
            return {
              ok: false,
              error:
                "Unable to open pages in Chrome. Check the extension console.",
            };
          }
        }
        return { ok: false, error: "Unsupported request." };
      })().then(
        sendResponse,
        (error) =>
          sendResponse({
            ok: false,
            error: error?.message || "Unexpected extension error.",
          }),
      );
      return true;
    },
  );

  chrome.runtime.onMessage?.addListener((message, sender, sendResponse) => {
    if (sender?.id && chrome.runtime?.id && sender.id !== chrome.runtime.id) {
      return false;
    }
    if (message?.type?.startsWith("VAULT_")) {
      vault.handleVaultMessage(message, sender).then(
        sendResponse,
        (error) => sendResponse({ ok: false, error: error.message }),
      );
      return true;
    }
    if (!message?.type?.startsWith("POPUP_")) return false;
    (async () => {
      const port = await getConfiguredPort();
      switch (message.type) {
        case "POPUP_OPEN_LIBRARY":
          await focusOrOpenLibrary(port);
          return { ok: true, port };
        case "POPUP_IMPORT_OPEN":
          await focusOrOpenLibrary(port, {
            import: "chrome",
            ext: chrome.runtime.id,
          });
          return { ok: true, port };
        case "POPUP_SAVE_CURRENT":
          await saveCurrentTab(port, {
            workspace: message.workspace,
            pane: message.pane,
          });
          return { ok: true, port };
        case "POPUP_EXPORT_JSON":
          return await exportTabsToJson();
        case "POPUP_GET_PORT":
          return { ok: true, port, defaultPort: DEFAULT_PORT };
        case "POPUP_SET_PORT":
          return {
            ok: true,
            port: await setConfiguredPort(message.port),
            defaultPort: DEFAULT_PORT,
          };
        default:
          return { ok: false, error: "Unknown command." };
      }
    })().then(
      sendResponse,
      (error) => sendResponse({ ok: false, error: error.message }),
    );
    return true;
  });

  chrome.runtime?.onInstalled?.addListener(() => {
    vault.ensureAutoMonitorSynced().catch(warnMonitorSync);
  });

  chrome.runtime?.onStartup?.addListener(() => {
    vault.ensureAutoMonitorSynced().catch(warnMonitorSync);
  });

  vault.ensureAutoMonitorSynced().catch(warnMonitorSync);

  chrome.tabs?.onUpdated?.addListener((tabId, changeInfo, tab) => {
    vault.handleTabUpdatedForVault(tabId, changeInfo, tab).catch((error) =>
      console.warn("Could not check this tab for a login form:", error)
    );
  });

  chrome.tabs?.onRemoved?.addListener((tabId) => {
    vault.handleTabRemovedForVault(tabId);
  });

  chrome.commands?.onCommand?.addListener(async (command) => {
    try {
      const port = await getConfiguredPort();
      if (command === "open-library") {
        await focusOrOpenLibrary(port);
      } else if (command === "save-current-tab") {
        await saveCurrentTab(port);
      } else if (command === "fill-login") {
        if (!(await vault.fillOnlyMatch())) await openPopupToFill();
      }
    } catch (error) {
      console.error(`Command ${command} failed:`, error);
    }
  });
}
