// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Loading and saving the library, site icons, and open-tab status.

import { canonicalUrlKey } from "../organizer.js";
import { sharedCategories } from "../shared-categories.js";
import { el, openableHost, toast } from "./dom.js";
import { restoreSnapshot } from "./history.js";
import { updateSelection } from "./import.js";
import { usePagesScreen } from "./logins-view.js";
import {
  loadBrowsers,
  savedExtensionId,
  sendExtensionMessage,
} from "./opening.js";
import { updateReviewApply } from "./organize-review.js";
import { loadOrganizeRuns } from "./organize-runs.js";
import { loadCredentialStatus } from "./page-pane.js";
import { closeSuggest, focusSearch } from "./palette.js";
import { render } from "./render.js";
import { parseRoute, syncUrl } from "./routing.js";
import {
  applyRouteFilters,
  effectiveQuery,
  findLibraryByToken,
} from "./search.js";
import { $, ALL_WORKSPACES, state } from "./state.js";
import { updateDeleteWorkspaceButton } from "./workspace-dialogs.js";
import {
  activeWorkspaces,
  currentWorkspace,
  workspaceById,
} from "./workspaces.js";

// Library storage: the server owns the data; every change is a full,
// version-checked save so edits made elsewhere surface as conflicts.
export function resolveInitialLibraries(route = parseRoute(location.pathname)) {
  if (route.libraries?.length) {
    const resolved = [];
    for (const raw of route.libraries) {
      const ws = findLibraryByToken(raw);
      if (ws && !resolved.includes(ws.id)) resolved.push(ws.id);
    }
    return resolved;
  }
  if (route.workspaceHandle?.toLowerCase() === "all") {
    return [];
  }
  const param = new URLSearchParams(location.search).get("workspace");
  if (param) {
    if (param === "all") return [];
    const byParam = state.workspaces.find((ws) =>
      ws.id === param || ws.name.toLowerCase() === param.toLowerCase()
    );
    if (byParam) return [byParam.id];
  }
  return [];
}

export function syncWorkspaceSelection({ pushHistory = false } = {}) {
  state.selectedLibraries = state.selectedLibraries.filter((id) =>
    Boolean(workspaceById(id))
  );
  state.workspaceId = state.selectedLibraries.length === 1
    ? state.selectedLibraries[0]
    : ALL_WORKSPACES;

  const activeIds = new Set(activeWorkspaces().map((ws) => ws.id));
  const libSet = new Set(state.selectedLibraries);
  state.tabs = libSet.size
    ? state.allTabs.filter((tab) => libSet.has(tab.workspaceId))
    : state.allTabs.filter((tab) => activeIds.has(tab.workspaceId));

  const ws = currentWorkspace();
  syncUrl({ pushHistory });

  document.title = state.screen === "logins"
    ? "Logins · TabLibrary"
    : ws
    ? `${ws.name} · TabLibrary`
    : state.selectedLibraries.length > 1
    ? `${state.selectedLibraries.length} libraries · TabLibrary`
    : "TabLibrary";

  $("category-options").replaceChildren(
    ...[
      ...new Set([
        ...state.tabs.map((tab) => tab.category),
        ...sharedCategories(state.data).map((item) => item.name),
      ]),
    ].sort().map(
      (name) => {
        const option = el("option");
        option.value = name;
        return option;
      },
    ),
  );
}

export function syncQueryParam() {
  const url = new URL(location.href);
  const full = effectiveQuery().trim();
  // Browser history keeps addresses, and a login search may be a username.
  if (full && state.screen !== "logins") url.searchParams.set("q", full);
  else url.searchParams.delete("q");
  history.replaceState(null, "", url.pathname + url.search + url.hash);
}

export function switchWorkspace(
  id,
  { keepQuery = false, pushHistory = true } = {},
) {
  usePagesScreen();
  state.selectedLibraries = id === ALL_WORKSPACES ? [] : [id];
  state.categories = [];
  state.pinnedOnly = false;
  state.dupesOnly = false;
  if (!keepQuery) {
    $("q").value = state.query = "";
    state.filterTokens = [];
    syncQueryParam();
  }
  state.selected = 0;
  syncWorkspaceSelection({ pushHistory });
  render();
  $("main").scrollTop = 0;
  focusSearch();
}

function setData(result) {
  const isInitial = !state.data;
  state.data = result.data;
  state.version = result.version;
  if (result.token) state.token = result.token;
  const { workspaces = [], tabs = [] } = result.data;
  state.workspaces = workspaces;
  state.allTabs = tabs;
  if (isInitial) {
    const route = parseRoute(location.pathname);
    state.selectedLibraries = resolveInitialLibraries(route);
    applyRouteFilters(route);
  }
  syncWorkspaceSelection();
}

export function setBusy(busy) {
  state.busy = busy;
  for (
    const button of document.querySelectorAll(
      "[data-mutation], dialog button[type=submit]",
    )
  ) {
    button.disabled = busy;
  }
  updateDeleteWorkspaceButton();
  if ($("import-dialog").open) updateSelection();
  if ($("organize-dialog").open) updateReviewApply();
}

async function checkHealth() {
  try {
    const response = await fetch("/api/health");
    const info = await response.json();
    return Boolean(response.ok && info.ok);
  } catch {
    return false;
  }
}

export async function apiRequest(
  path,
  {
    method = "GET",
    body,
    auth = false,
    fallbackError = "Request failed.",
    conflictMessage = null,
  } = {},
) {
  const headers = {};
  if (auth) headers["X-Library-Token"] = state.token;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(path, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    let message;
    if (auth && response.status === 403 && await checkHealth()) {
      message = "The local service restarted. Click Reload to reconnect.";
    } else if (conflictMessage && response.status === 409) {
      message = conflictMessage;
    } else {
      message = (result && result.error) ||
        `${fallbackError} (HTTP ${response.status})`;
    }
    const err = new Error(message);
    err.status = response.status;
    err.body = result;
    throw err;
  }
  return result;
}

export function applySavedLibrary(result, message, { undoable = false } = {}) {
  setData(result);
  $("error-banner").hidden = true;
  render();
  if (undoable && result.snapshotId) {
    toast(message, {
      label: "Undo",
      onClick: () => restoreSnapshot(result.snapshotId),
    });
  } else {
    toast(message);
  }
}

export async function load() {
  if (state.busy) throw new Error("Wait for the current save to finish.");
  const result = await apiRequest("/api/library", {
    fallbackError: "Unable to load library",
  });
  setData(result);
  $("error-banner").hidden = true;
  render();
  loadOrganizeRuns().catch((err) => console.error(err));
  loadBrowsers().catch((err) => console.error(err));
  loadCredentialStatus().catch((err) => console.error(err));
  loadSiteIcons()
    .then(backfillSiteIcons)
    .catch((err) => console.error("Site icons failed to load:", err));
  refreshOpenTabs();
}

async function loadSiteIcons() {
  const result = await apiRequest("/api/icons", {
    fallbackError: "Unable to load site icons.",
  });
  state.siteIcons = result.icons || {};
  render();
}

// Mirrors the server's site icon rules so one bad icon never rejects a batch.
const SITE_ICON_HOST = /^[a-z0-9.-]{1,253}$/;

const SITE_ICON_DATA =
  /^data:image\/(?:png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,[A-Za-z0-9+/=]+$/;

const MAX_SITE_ICON_CHARS = 22_000;

const SITE_ICON_BATCH = 500;

export async function saveSiteIcons(icons) {
  const entries = Object.entries(icons || {}).filter(([hostName, data]) =>
    SITE_ICON_HOST.test(hostName) && typeof data === "string" &&
    data.length <= MAX_SITE_ICON_CHARS && SITE_ICON_DATA.test(data) &&
    state.siteIcons[hostName] !== data
  );
  for (let i = 0; i < entries.length; i += SITE_ICON_BATCH) {
    const batch = Object.fromEntries(entries.slice(i, i + SITE_ICON_BATCH));
    await apiRequest("/api/icons", {
      method: "PUT",
      auth: true,
      body: { icons: batch },
      fallbackError: "Unable to save site icons.",
    });
    Object.assign(state.siteIcons, batch);
  }
  return entries.length;
}

const MAX_ICON_REQUEST_URLS = 500;

/**
 * Asks the browser extension for the locally cached icons of saved sites that
 * have none yet, so existing pages get icons without being imported again.
 */
async function backfillSiteIcons() {
  if (!globalThis.chrome?.runtime?.sendMessage) return;
  const pageUrlByHost = new Map();
  for (const tab of state.allTabs) {
    const hostName = openableHost(tab);
    if (
      hostName && !state.siteIcons[hostName] && !pageUrlByHost.has(hostName)
    ) {
      pageUrlByHost.set(hostName, tab.url);
    }
  }
  if (!pageUrlByHost.size) return;
  let siteIcons;
  try {
    ({ siteIcons } = await sendExtensionMessage(savedExtensionId(), {
      type: "TAB_LIBRARY_SITE_ICONS",
      pageUrls: [...pageUrlByHost.values()].slice(0, MAX_ICON_REQUEST_URLS),
    }));
  } catch (error) {
    console.warn(
      "Site icons could not be read from the browser:",
      error.message,
    );
    return;
  }
  if (await saveSiteIcons(siteIcons)) render();
}

function sameKeys(a, b) {
  return a.size === b.size && [...a].every((key) => b.has(key));
}

/** Asks the browser extension which saved pages are open in a tab. */
async function refreshOpenTabs() {
  if (!globalThis.chrome?.runtime?.sendMessage) return;
  let urls;
  try {
    ({ urls } = await sendExtensionMessage(savedExtensionId(), {
      type: "TAB_LIBRARY_OPEN_URLS",
    }));
  } catch (error) {
    console.warn("Open-tab dots are unavailable:", error.message);
    urls = [];
  }
  const next = new Set((urls || []).map(canonicalUrlKey));
  if (sameKeys(next, state.openUrlKeys)) return;
  state.openUrlKeys = next;
  render();
}

export async function save(
  next,
  message,
  { snapshotLabel = null, undoable = false } = {},
) {
  if (state.busy) throw new Error("A save is already in progress.");
  setBusy(true);
  try {
    const payload = { data: next, version: state.version };
    if (snapshotLabel) payload.snapshotLabel = snapshotLabel;
    else payload.skipSnapshot = true;
    const result = await apiRequest("/api/library", {
      method: "PUT",
      auth: true,
      body: payload,
      fallbackError: "Unable to save your changes.",
      conflictMessage:
        "The library changed somewhere else. Reload to get the latest version, then try again.",
    });
    applySavedLibrary(result, message, { undoable });
    return result;
  } finally {
    setBusy(false);
  }
}

export function showDialog(id) {
  closeSuggest();
  $(id).showModal();
}

// Runs a dialog submit: shows errors inside the dialog, closes on success.
export function handleForm(formId, dialogId, errorId, action) {
  $(formId).addEventListener("submit", async (event) => {
    event.preventDefault();
    $(errorId).textContent = "";
    try {
      await action(event);
      $(dialogId).close();
    } catch (error) {
      console.error(error);
      $(errorId).textContent = error.message;
    }
  });
}

/** Wires this feature's controls; called once at startup. */
export function initData() {
  globalThis.addEventListener("focus", () => refreshOpenTabs());

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshOpenTabs();
  });
}
