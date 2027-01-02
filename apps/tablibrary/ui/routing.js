// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Maps dashboard URLs to views and keeps the address bar in sync.

import { REVIEW_CATEGORY as REVIEW } from "../query.js";
import { resolveInitialLibraries, syncWorkspaceSelection } from "./data.js";
import { report } from "./dom.js";
import { openHistoryDialog } from "./history.js";
import { loginsPath, useLoginsScreen, usePagesScreen } from "./logins-view.js";
import { openOrganizeDialog, openOrganizeRun, orgState } from "./organize.js";
import { render } from "./render.js";
import { applyRouteFilters, promoteQueryTokens } from "./search.js";
import { $, ALL_WORKSPACES, state } from "./state.js";

function decodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function parseRoute(
  pathname = location.pathname,
  search = location.search,
) {
  const emptyFilters = { categories: [], pinnedOnly: false, dupesOnly: false };
  if (/^\/history\/?$/.test(pathname)) {
    return {
      workspaceHandle: null,
      libraries: [],
      ...emptyFilters,
      view: "history",
      runId: null,
    };
  }
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const parts = clean.split("/").filter(Boolean);
  if (parts[0] === "logins") {
    return {
      workspaceHandle: null,
      libraries: [],
      ...emptyFilters,
      view: "logins",
      loginFilter: parts[1] || "all",
      runId: null,
    };
  }
  if (parts[0] === "organize" && parts.length <= 2) {
    return {
      workspaceHandle: null,
      libraries: [],
      ...emptyFilters,
      view: parts[1] ? "run" : "organize",
      runId: parts[1] ? decodeSegment(parts[1]) : null,
    };
  }
  if (parts[0] === "ws" && parts[1]) {
    let wsHandle = parts[1];
    try {
      wsHandle = decodeURIComponent(wsHandle);
    } catch {
      // Keep raw segment.
    }
    const params = new URLSearchParams(search);
    const libraries = wsHandle.toLowerCase() === "all"
      ? params.getAll("lib").filter(Boolean)
      : [wsHandle];
    if (parts.length === 2) {
      return {
        workspaceHandle: wsHandle,
        libraries,
        categories: params.getAll("cat").filter(Boolean),
        pinnedOnly: params.get("pinned") === "1",
        dupesOnly: params.get("dupes") === "1",
        view: "workspace",
        runId: null,
      };
    }
    if (parts.length === 3) {
      if (parts[2] === "pinned") {
        return {
          workspaceHandle: wsHandle,
          libraries,
          categories: [],
          pinnedOnly: true,
          dupesOnly: false,
          view: "workspace",
          runId: null,
        };
      }
      if (parts[2] === "review") {
        return {
          workspaceHandle: wsHandle,
          libraries,
          categories: [REVIEW],
          pinnedOnly: false,
          dupesOnly: false,
          view: "workspace",
          runId: null,
        };
      }
      if (parts[2] === "duplicates") {
        return {
          workspaceHandle: wsHandle,
          libraries,
          categories: [],
          pinnedOnly: false,
          dupesOnly: true,
          view: "workspace",
          runId: null,
        };
      }
      if (parts[2] === "organize") {
        return {
          workspaceHandle: wsHandle,
          libraries,
          ...emptyFilters,
          view: "organize",
          runId: null,
        };
      }
    }
    if (parts.length === 4 && parts[2] === "category") {
      let categoryName = parts[3];
      try {
        categoryName = decodeURIComponent(categoryName);
      } catch {
        // Keep raw segment.
      }
      return {
        workspaceHandle: wsHandle,
        libraries,
        categories: [categoryName],
        pinnedOnly: false,
        dupesOnly: false,
        view: "workspace",
        runId: null,
      };
    }
    if (parts.length === 4 && parts[2] === "plans") {
      return {
        workspaceHandle: wsHandle,
        libraries,
        ...emptyFilters,
        view: "run",
        runId: decodeSegment(parts[3]),
      };
    }
  }
  return {
    workspaceHandle: null,
    libraries: [],
    ...emptyFilters,
    view: "workspace",
    runId: null,
  };
}

function workspaceUrlPath(workspaceId) {
  return workspaceId === ALL_WORKSPACES
    ? "/ws/all"
    : `/ws/${encodeURIComponent(workspaceId)}`;
}

function hasCombinedOrMultiUiFilters() {
  const uiCount = state.categories.length +
    Number(state.pinnedOnly) +
    Number(state.dupesOnly);
  return uiCount > 1;
}

function currentUrlPath() {
  if ($("history-dialog")?.open) return "/history";
  const wsBase = state.selectedLibraries.length === 1
    ? workspaceUrlPath(state.selectedLibraries[0])
    : "/ws/all";
  if ($("organize-dialog")?.open) {
    return orgState.runId
      ? `/organize/${encodeURIComponent(orgState.runId)}`
      : `${wsBase}/organize`;
  }
  if (state.screen === "logins") return loginsPath();
  if (!hasCombinedOrMultiUiFilters()) {
    if (state.pinnedOnly) return `${wsBase}/pinned`;
    if (state.dupesOnly) return `${wsBase}/duplicates`;
    if (state.categories.length === 1) {
      const cat = state.categories[0];
      return cat === REVIEW
        ? `${wsBase}/review`
        : `${wsBase}/category/${encodeURIComponent(cat)}`;
    }
  }
  return wsBase;
}

export let handlingPopstate = false;

let deferStartupUrlSync = false;

export function setStartupUrlSyncDeferred(deferred) {
  deferStartupUrlSync = deferred;
}

export function syncUrl({ pushHistory = false } = {}) {
  if (deferStartupUrlSync || !state.workspaceId) return;
  const url = new URL(location.href);
  url.pathname = currentUrlPath();
  url.searchParams.delete("workspace");
  url.searchParams.delete("lib");
  url.searchParams.delete("cat");
  url.searchParams.delete("pinned");
  url.searchParams.delete("dupes");
  if (state.screen === "logins") url.searchParams.delete("q");
  else if (state.selectedLibraries.length >= 2) {
    for (const lib of state.selectedLibraries) {
      url.searchParams.append("lib", lib);
    }
  }
  if (hasCombinedOrMultiUiFilters()) {
    for (const cat of state.categories) url.searchParams.append("cat", cat);
    if (state.pinnedOnly) url.searchParams.set("pinned", "1");
    if (state.dupesOnly) url.searchParams.set("dupes", "1");
  }
  const nextHref = url.pathname + url.search + url.hash;
  const currentHref = location.pathname + location.search + location.hash;
  if (pushHistory && !handlingPopstate && currentHref !== nextHref) {
    history.pushState(null, "", nextHref);
  } else {
    history.replaceState(null, "", nextHref);
  }
}

/** Wires this feature's controls; called once at startup. */
export function initRouting() {
  globalThis.addEventListener("popstate", () => {
    if (!state.data) return;
    handlingPopstate = true;
    try {
      const route = parseRoute(location.pathname);
      if (route.view !== "history" && $("history-dialog").open) {
        $("history-dialog").close();
      }
      if (
        route.view !== "organize" &&
        route.view !== "run" &&
        $("organize-dialog").open
      ) {
        $("organize-dialog").close();
      }
      const logins = route.view === "logins";
      // The chosen libraries wait behind the Logins view.
      if (!logins) state.selectedLibraries = resolveInitialLibraries(route);
      const nextQuery = logins
        ? ""
        : new URLSearchParams(location.search).get("q") || "";
      if (logins) useLoginsScreen(route.loginFilter);
      else usePagesScreen();
      applyRouteFilters(route);
      state.filterTokens = [];
      $("q").value = state.query = nextQuery;
      state.selected = 0;
      syncWorkspaceSelection({ pushHistory: false });
      if (promoteQueryTokens().libAdded) {
        syncWorkspaceSelection({ pushHistory: false });
      }
      render();

      if (route.view === "history") {
        openHistoryDialog({ pushHistory: false }).catch(report);
      } else if (route.view === "organize") {
        openOrganizeDialog({ pushHistory: false }).catch(report);
      } else if (route.view === "run") {
        openOrganizeRun(route.runId, { pushHistory: false }).catch(report);
      }
    } finally {
      handlingPopstate = false;
    }
  });
}
