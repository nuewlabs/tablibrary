// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Shared dashboard state, constants, and saved view preferences.

export function $(id) {
  return document.getElementById(id);
}

export const PREVIEW_ROWS = 5;

export const ALL_WORKSPACES = "__all__";

export const NEW_WORKSPACE_OPTION = "__new__";

export const WORKSPACE_COLORS = [null, 252, 210, 158, 18, 330, 190, 45, 285];

export const WORKSPACE_HANDLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(
  navigator.platform || navigator.userAgent || "",
);

export const MOD_KEY = IS_MAC ? "⌘" : "Ctrl+";

export const IS_WINDOWS = /Win/i.test(
  navigator.platform || navigator.userAgent || "",
);

// The OS approval prompt the local service shows.
export const PRESENCE_NAME = IS_WINDOWS ? "Windows Hello" : "Touch ID";

export const PRESENCE_METHODS = IS_WINDOWS
  ? "Windows Hello"
  : "Touch ID or Apple Watch";

export const state = {
  data: null,
  version: null,
  token: null,
  busy: false,
  editing: null,
  resaving: false,
  removing: null,
  moving: null,
  importing: null,
  editingWorkspace: null,
  deletingWorkspace: null,
  wsColor: null,
  mergeWsColor: null,
  browsers: [],
  browsersLoaded: false,
  openInNewWindow: loadOpenNewWindowPref(),
  configuredProfiles: {},
  configPath: "",
  serviceExecutable: "",
  workspaces: [],
  workspaceId: null,
  allTabs: [],
  tabs: [],
  selectedLibraries: [],
  categories: [],
  pinnedOnly: false,
  dupesOnly: false,
  filterTokens: [],
  query: "",
  // What the main screen lists: "pages" or "logins".
  screen: "pages",
  suggestMode: "filters",
  suggestIndex: -1,
  selected: 0,
  rows: [],
  visibleTabs: [],
  renamingCategory: "",
  renamingWorkspaceId: null,
  reorderingWorkspaceId: null,
  reorderingPinned: [],
  reorderingCategories: [],
  reorderingPageWorkspaceId: null,
  reorderingPageCategory: "",
  reorderingPageIds: [],
  pageOrderPreviousViewMode: null,
  viewMode: "categories",
  categorySort: "custom",
  pageSort: "category",
  density: "comfortable",
  siteIcons: {},
  openUrlKeys: new Set(),
  collapsedHosts: new Set(),
  tagHits: new Set(),
  organizeRuns: [],
  aiClient: null,
};

const VIEW_PREFS_KEY = "tab-library-view-prefs";

const OPEN_NEW_WINDOW_KEY = "tablibrary-open-new-window";

const DENSITIES = ["comfortable", "compact"];

function loadOpenNewWindowPref() {
  try {
    const raw = localStorage.getItem(OPEN_NEW_WINDOW_KEY);
    return raw === null ? true : raw === "true";
  } catch {
    return true;
  }
}

export function saveOpenNewWindowPref(value) {
  state.openInNewWindow = Boolean(value);
  try {
    localStorage.setItem(OPEN_NEW_WINDOW_KEY, String(state.openInNewWindow));
  } catch {
    // Ignore storage failures in private windows.
  }
}

function loadViewPrefs() {
  try {
    const raw = localStorage.getItem(VIEW_PREFS_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed.viewMode === "categories" || parsed.viewMode === "pages") {
      state.viewMode = parsed.viewMode;
    }
    if (
      ["custom", "name-asc", "name-desc", "count-desc", "count-asc"].includes(
        parsed.categorySort,
      )
    ) {
      state.categorySort = parsed.categorySort;
    }
    if (
      ["category", "title-asc", "host-asc"].includes(parsed.pageSort)
    ) {
      state.pageSort = parsed.pageSort;
    }
    if (DENSITIES.includes(parsed.density)) state.density = parsed.density;
  } catch (error) {
    console.error(error);
  }
}

export function saveViewPrefs() {
  try {
    localStorage.setItem(
      VIEW_PREFS_KEY,
      JSON.stringify({
        viewMode: state.viewMode,
        categorySort: state.categorySort,
        pageSort: state.pageSort,
        density: state.density,
      }),
    );
  } catch (error) {
    console.error(error);
  }
}

/** Wires this feature's controls; called once at startup. */
export function initState() {
  loadViewPrefs();
}
