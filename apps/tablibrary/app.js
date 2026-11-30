// SPDX-FileCopyrightText: 2026 NuewLabs, Inc.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  buildUrlCounts,
  REVIEW_CATEGORY as REVIEW,
  formatOperatorValue,
  getOperatorContext,
  hostNameOf,
  isPinnedCategory,
  isPinnedTab,
  matchesStructuredFilters,
  parseStructuredQuery,
  PINNED_CATEGORY,
  scoreWords,
  splitQueryTokens,
  storedCategory,
} from "./query.js";
import {
  applyOrganizationPlan,
  buildBatches,
  buildOrganizationPrompt,
  canonicalUrlKey,
  detectExactDuplicates,
  filterTabsForPreset,
  findPageByUrl,
  GOAL_PRESETS,
  parseAndValidatePlan,
  presetById,
  sanitizePage,
  uniqueByCanonicalUrl,
} from "./organizer.js";
import {
  cleanTitle,
  formatSavedAge,
  groupByHost,
  PAGE_KINDS,
} from "./page-signals.js";

const $ = (id) => document.getElementById(id);
const PREVIEW_ROWS = 5;
const ALL_WORKSPACES = "__all__";
const NEW_WORKSPACE_OPTION = "__new__";
const WORKSPACE_COLORS = [null, 252, 210, 158, 18, 330, 190, 45, 285];
const WORKSPACE_HANDLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(
  navigator.platform || navigator.userAgent || "",
);
const MOD_KEY = IS_MAC ? "⌘" : "Ctrl+";
const state = {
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
  suggestMode: "filters",
  suggestIndex: -1,
  selected: 0,
  rows: [],
  visibleTabs: [],
  renamingCategory: "",
  renamingWorkspaceId: null,
  reorderingWorkspaceId: null,
  reorderingCategories: [],
  viewMode: "categories",
  categorySort: "custom",
  pageSort: "category",
  density: "comfortable",
  siteIcons: {},
  openUrlKeys: new Set(),
  collapsedHosts: new Set(),
  tagHits: new Set(),
  stagedPlans: [],
};

const VIEW_PREFS_KEY = "tab-library-view-prefs";
const DENSITIES = ["comfortable", "compact"];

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

function saveViewPrefs() {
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

loadViewPrefs();

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function host(url) {
  try {
    const parsed = new URL(url);
    return {
      name: parsed.hostname.replace(/^www\./, "") ||
        parsed.protocol.replace(":", ""),
      openable: ["http:", "https:"].includes(parsed.protocol),
    };
  } catch {
    return { name: "invalid URL", openable: false };
  }
}

function openableHost(tab) {
  const info = host(tab.url);
  return info.openable ? info.name : null;
}

function hue(text) {
  let value = 0;
  for (const char of text) value = (value * 31 + char.charCodeAt(0)) % 360;
  return value;
}

let toastTimer;
function toast(message, action = null) {
  const node = $("toast");
  const children = [el("span", "", message)];
  if (action) {
    const button = el("button", "toast-action", action.label);
    button.type = "button";
    button.addEventListener("click", () => {
      clearTimeout(toastTimer);
      node.hidden = true;
      Promise.resolve(action.onClick()).catch(report);
    });
    children.push(button);
  }
  node.replaceChildren(...children);
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.hidden = true, action ? 8000 : 2600);
}

function report(error) {
  console.error(error);
  $("error-message").textContent = error.message;
  $("error-banner").hidden = false;
}

let preCommandQuery = "";

function isCommandMode() {
  return state.suggestMode === "commands";
}

function workspaceNamesMap() {
  return new Map(state.workspaces.map((ws) => [ws.id, ws.name]));
}

function findLibraryByToken(raw) {
  const needle = String(raw || "").trim().toLowerCase();
  if (!needle) return null;
  return state.workspaces.find((ws) =>
    ws.id.toLowerCase() === needle ||
    ws.name.trim().toLowerCase() === needle
  ) || null;
}

function effectiveQuery() {
  const text = isCommandMode() ? preCommandQuery : state.query;
  return [...state.filterTokens.map((t) => t.raw), text]
    .filter(Boolean)
    .join(" ");
}

// Structured operators: `lib:`, `tag:`, `site:`, `cat:`, `is:`, `#tag`, and `-` negation.
function parseQuery(query = effectiveQuery()) {
  return parseStructuredQuery(query);
}

function workspaceTags(tabs) {
  const counts = new Map();
  for (const tab of tabs) {
    for (const tag of tab.tags || []) {
      const key = tag.toLowerCase();
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return counts;
}

function allTags() {
  return workspaceTags(state.tabs);
}

function tagTest(name, known) {
  return known.has(name)
    ? (tag) => tag === name
    : (tag) => tag.startsWith(name);
}

function allSites() {
  const counts = new Map();
  for (const tab of state.tabs) {
    const site = hostNameOf(tab.url || "");
    if (site) counts.set(site, (counts.get(site) || 0) + 1);
  }
  return counts;
}

function allCategoryCounts() {
  const counts = new Map();
  for (const tab of state.tabs) {
    const name = tab.category || REVIEW;
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return counts;
}

function operatorContext() {
  return getOperatorContext(state.query);
}

function sortSuggestions(entries, partial) {
  return entries
    .sort((a, b) =>
      Number(b.exactKey.startsWith(partial)) -
        Number(a.exactKey.startsWith(partial)) ||
      b.count - a.count ||
      a.label.localeCompare(b.label)
    )
    .slice(0, 12);
}

function operatorSuggestions(context = operatorContext()) {
  if (!context) return [];
  const parsed = parseQuery();
  const partial = context.partial;

  if (context.kind === "lib") {
    const counts = new Map();
    for (const tab of state.allTabs) {
      counts.set(tab.workspaceId, (counts.get(tab.workspaceId) || 0) + 1);
    }
    const chosen = new Set([
      ...state.selectedLibraries.map((id) => id.toLowerCase()),
      ...parsed.libraries.flat(),
      ...parsed.negLibraries.flat(),
    ]);
    return sortSuggestions(
      activeWorkspaces()
        .filter((ws) => {
          const idLower = ws.id.toLowerCase();
          const nameLower = ws.name.toLowerCase();
          return (nameLower.includes(partial) || idLower.includes(partial)) &&
            !chosen.has(idLower) && !chosen.has(nameLower);
        })
        .map((ws) => ({
          value: ws.name,
          label: ws.name,
          count: counts.get(ws.id) || 0,
          wsDot: ws,
          exactKey: ws.name.toLowerCase(),
        })),
      partial,
    );
  }

  if (context.kind === "tag") {
    const chosen = new Set([
      ...parsed.tags.flat(),
      ...parsed.negTags.flat(),
    ]);
    return sortSuggestions(
      [...allTags()]
        .filter(([name]) => name.includes(partial) && !chosen.has(name))
        .map(([name, count]) => ({
          value: name,
          label: `#${name}`,
          count,
          exactKey: name,
        })),
      partial,
    );
  }

  if (context.kind === "site") {
    const chosen = new Set([
      ...parsed.sites.flat(),
      ...parsed.negSites.flat(),
    ]);
    return sortSuggestions(
      [...allSites()]
        .filter(([hostName]) =>
          hostName.includes(partial) && !chosen.has(hostName)
        )
        .map(([hostName, count]) => ({
          value: hostName,
          label: hostName,
          count,
          exactKey: hostName,
        })),
      partial,
    );
  }

  if (context.kind === "cat") {
    const chosen = new Set([
      ...parsed.categories.flat(),
      ...parsed.negCategories.flat(),
    ]);
    return sortSuggestions(
      [...allCategoryCounts()]
        .filter(([name]) => {
          const lower = name.toLowerCase();
          return lower.includes(partial) && !chosen.has(lower);
        })
        .map(([name, count]) => ({
          value: name,
          label: name,
          count,
          dot: name,
          exactKey: name.toLowerCase(),
        })),
      partial,
    );
  }

  if (context.kind === "is") {
    const dupes = buildUrlCounts(state.tabs);
    const stateCounts = [
      ["pinned", state.tabs.filter(isPinnedTab).length],
      ["review", state.tabs.filter((t) => (t.category || REVIEW) === REVIEW).length],
      ["dupe", state.tabs.filter((t) => (dupes.get(t.url) || 0) > 1).length],
      [
        "stale",
        state.tabs.filter((t) =>
          (t.tags || []).some((tag) => String(tag).toLowerCase() === "stale")
        ).length,
      ],
    ];
    const chosen = new Set([
      ...parsed.states.flat(),
      ...parsed.negStates.flat(),
    ]);
    return stateCounts
      .filter(([flag, count]) =>
        count > 0 && flag.includes(partial) && !chosen.has(flag)
      )
      .map(([flag, count]) => ({
        value: flag,
        label: flag,
        count,
        exactKey: flag,
      }));
  }

  if (context.kind === "negate") {
    return ["-#", "-lib:", "-site:", "-cat:", "-is:"].map((prefix) => ({
      value: prefix,
      label: prefix,
      count: null,
      keepOpen: true,
      opChip: true,
      exactKey: prefix,
    }));
  }

  return [];
}

function completeOperator(context, option) {
  if (!context || !option) return;
  const input = $("q");
  const prefix = state.query.slice(0, context.replaceFrom);
  const insertion = option.keepOpen
    ? option.value
    : `${formatOperatorValue(option.value)} `;
  input.value = state.query = `${prefix}${insertion}`;
  state.selected = 0;
  let catAdded = false;
  let libAdded = false;
  if (!option.keepOpen) {
    ({ catAdded, libAdded } = promoteQueryTokens());
  }
  if (libAdded) {
    syncWorkspaceSelection({ pushHistory: true });
    loadStagedPlans().catch((err) => console.error(err));
  }
  input.setSelectionRange(input.value.length, input.value.length);
  syncQueryParam();
  render();
  if (catAdded && !libAdded) syncUrl({ pushHistory: true });
  openSuggest();
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function highlight(text, words) {
  const fragment = document.createDocumentFragment();
  if (!words.length) {
    fragment.append(text);
    return fragment;
  }
  const pattern = new RegExp(`(${words.map(escapeRegExp).join("|")})`, "gi");
  for (const [index, part] of text.split(pattern).entries()) {
    fragment.append(index % 2 ? el("mark", "", part) : part);
  }
  return fragment;
}

function hasSearchUiFilters() {
  return state.categories.length > 0 || state.pinnedOnly || state.dupesOnly ||
    state.filterTokens.length > 0;
}

function hasSearchFilters() {
  const text = isCommandMode() ? preCommandQuery : state.query;
  return Boolean(text.trim()) || hasSearchUiFilters();
}

function hasUiFilters() {
  return state.selectedLibraries.length > 0 || hasSearchUiFilters();
}

function hasAnyActiveSearch() {
  const text = isCommandMode() ? preCommandQuery : state.query;
  return Boolean(text.trim()) || hasUiFilters();
}

function addFilterToken(chip) {
  if (chip.kind === "lib" && !chip.negated && chip.isLibrary) {
    const matched = findLibraryByToken(chip.label);
    if (matched) {
      if (!state.selectedLibraries.includes(matched.id)) {
        state.selectedLibraries = [...state.selectedLibraries, matched.id];
        return { catAdded: false, libAdded: true };
      }
      return { catAdded: false, libAdded: false };
    }
  }
  if (chip.kind === "cat" && !chip.negated && chip.dot) {
    const targetLower = chip.dot.toLowerCase();
    const canonical = state.tabs.find((tab) =>
      tab.category.toLowerCase() === targetLower
    )?.category;
    if (canonical) {
      if (!state.categories.includes(canonical)) {
        state.categories = [...state.categories, canonical];
        return { catAdded: true, libAdded: false };
      }
      return { catAdded: false, libAdded: false };
    }
  }
  const key = chip.raw.toLowerCase();
  if (!state.filterTokens.some((t) => t.raw.toLowerCase() === key)) {
    state.filterTokens = [
      ...state.filterTokens,
      {
        raw: chip.raw,
        kind: chip.kind,
        negated: chip.negated,
        label: chip.label,
        dot: chip.dot,
      },
    ];
  }
  return { catAdded: false, libAdded: false };
}

function promoteQueryTokens({ preserveTrailingSpace = false } = {}) {
  const { chips, remainder } = splitQueryTokens(state.query);
  if (!chips.length) return { promoted: false, catAdded: false, libAdded: false };
  let catAdded = false;
  let libAdded = false;
  for (const chip of chips) {
    const res = addFilterToken(chip);
    if (res.catAdded) catAdded = true;
    if (res.libAdded) libAdded = true;
  }
  const nextText = preserveTrailingSpace && remainder ? `${remainder} ` : remainder;
  $("q").value = state.query = nextText;
  return { promoted: true, catAdded, libAdded };
}

function matchesUiFilters(tab, dupes) {
  if (state.pinnedOnly && !isPinnedTab(tab)) return false;
  if (state.dupesOnly && (dupes.get(tab.url) || 0) <= 1) return false;
  if (state.categories.length && !state.categories.includes(tab.category)) {
    return false;
  }
  return true;
}

function applyRouteFilters(route) {
  state.categories = [...(route.categories || [])];
  state.pinnedOnly = Boolean(route.pinnedOnly);
  state.dupesOnly = Boolean(route.dupesOnly);
}

function clearSearchFilters({ pushHistory = true } = {}) {
  const hadSearchUi = hasSearchUiFilters();
  $("q").value = state.query = "";
  state.categories = [];
  state.pinnedOnly = false;
  state.dupesOnly = false;
  state.filterTokens = [];
  state.selected = 0;
  syncQueryParam();
  render();
  if (hadSearchUi) {
    syncUrl({ pushHistory });
  }
}

function setSelectedLibraries(ids, { pushHistory = true } = {}) {
  state.selectedLibraries = ids;
  state.selected = 0;
  syncWorkspaceSelection({ pushHistory });
  loadStagedPlans().catch((err) => console.error(err));
  render();
}

function resetAllFilters({ pushHistory = true } = {}) {
  const hadLibs = state.selectedLibraries.length > 0;
  const hadUi = hasUiFilters();
  $("q").value = state.query = "";
  state.selectedLibraries = [];
  state.categories = [];
  state.pinnedOnly = false;
  state.dupesOnly = false;
  state.filterTokens = [];
  state.selected = 0;
  if (hadLibs) {
    syncWorkspaceSelection({ pushHistory });
    loadStagedPlans().catch((err) => console.error(err));
  }
  syncQueryParam();
  render();
  if (!hadLibs && (hadUi || location.pathname !== "/ws/all")) {
    syncUrl({ pushHistory });
  }
}

function alphabeticalCategories(tabs = state.tabs) {
  return [...new Set(tabs.map((tab) => tab.category))]
    .filter((name) => name !== REVIEW)
    .sort((a, b) => a.localeCompare(b));
}

function effectiveCategoryOrderList() {
  const single = singleEffectiveWorkspace();
  if (single) {
    return Array.isArray(single.categoryOrder) ? single.categoryOrder : [];
  }
  const sources = state.selectedLibraries.length
    ? state.selectedLibraries.map((id) => workspaceById(id)).filter(Boolean)
    : activeWorkspaces();
  const combined = [];
  const seen = new Set();
  for (const ws of sources) {
    if (!Array.isArray(ws.categoryOrder)) continue;
    for (const name of ws.categoryOrder) {
      if (typeof name === "string" && name && !seen.has(name)) {
        seen.add(name);
        combined.push(name);
      }
    }
  }
  return combined;
}

/** Pinned leads every category ordering, whatever the sort mode. */
function pinnedFirst(names) {
  const pinned = names.filter(isPinnedCategory);
  return pinned.length
    ? [...pinned, ...names.filter((name) => !isPinnedCategory(name))]
    : names;
}

function orderCategoryNames(
  names,
  countsByName = null,
  mode = state.categorySort,
  explicitOrder = null,
) {
  return pinnedFirst(
    sortCategoryNames([...new Set(names)], countsByName, mode, explicitOrder),
  );
}

function sortCategoryNames(unique, countsByName, mode, explicitOrder) {
  if (mode === "name-asc") {
    return unique.sort((a, b) => {
      if (a === REVIEW && b !== REVIEW) return 1;
      if (b === REVIEW && a !== REVIEW) return -1;
      return a.localeCompare(b);
    });
  }
  if (mode === "name-desc") {
    return unique.sort((a, b) => {
      if (a === REVIEW && b !== REVIEW) return 1;
      if (b === REVIEW && a !== REVIEW) return -1;
      return b.localeCompare(a);
    });
  }
  if (mode === "count-desc" || mode === "count-asc") {
    const counts = countsByName || new Map();
    const dir = mode === "count-desc" ? -1 : 1;
    return unique.sort((a, b) => {
      const diff = ((counts.get(a) ?? 0) - (counts.get(b) ?? 0)) * dir;
      return diff || a.localeCompare(b);
    });
  }

  const order = explicitOrder ?? effectiveCategoryOrderList();
  const rank = new Map();
  order.forEach((name, idx) => {
    if (typeof name === "string" && !rank.has(name)) rank.set(name, idx);
  });
  return unique.sort((a, b) => {
    const ra = rank.has(a) ? rank.get(a) : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(b) ? rank.get(b) : Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    if (a === REVIEW && b !== REVIEW) return 1;
    if (b === REVIEW && a !== REVIEW) return -1;
    return a.localeCompare(b);
  });
}

function categoriesFor(tabs = state.tabs) {
  const counts = new Map();
  for (const tab of tabs) {
    if (tab.category === REVIEW) continue;
    counts.set(tab.category, (counts.get(tab.category) ?? 0) + 1);
  }
  return orderCategoryNames([...counts.keys()], counts);
}

function categories() {
  return categoriesFor(state.tabs);
}

function activeWorkspaces() {
  return state.workspaces;
}

function workspaceById(id) {
  return state.workspaces.find((ws) => ws.id === id) || null;
}

function currentWorkspace() {
  return state.workspaceId === ALL_WORKSPACES
    ? null
    : workspaceById(state.workspaceId);
}

function defaultTargetWorkspaceId() {
  const current = currentWorkspace();
  if (current) return current.id;
  return state.workspaces[0]?.id ?? "default";
}

function workspaceHue(ws) {
  if (!ws) return 252;
  if (typeof ws.color === "number") return ws.color;
  const index = state.workspaces.findIndex((item) => item.id === ws.id);
  return index < 0 ? hue(ws.name) : PALETTE[index % PALETTE.length];
}

function workspaceDot(ws) {
  const node = el("span", "dot");
  node.style.setProperty("--h", String(workspaceHue(ws)));
  return node;
}

function slugifyWorkspaceId(name, existingIds) {
  let base = (
    name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") ||
    "workspace"
  )
    .slice(0, 58)
    .replace(/-+$/g, "") || "workspace";
  if (base === "all") base = "all-ws";
  if (!existingIds.has(base)) return base;
  let suffix = 2;
  while (existingIds.has(`${base}-${suffix}`)) suffix++;
  return `${base}-${suffix}`;
}

function parseRoute(pathname = location.pathname, search = location.search) {
  const emptyFilters = { categories: [], pinnedOnly: false, dupesOnly: false };
  if (/^\/history\/?$/.test(pathname)) {
    return {
      workspaceHandle: null,
      libraries: [],
      ...emptyFilters,
      view: "history",
      planId: null,
    };
  }
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const parts = clean.split("/").filter(Boolean);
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
        planId: null,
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
          planId: null,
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
          planId: null,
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
          planId: null,
        };
      }
      if (parts[2] === "organize") {
        return {
          workspaceHandle: wsHandle,
          libraries,
          ...emptyFilters,
          view: "organize",
          planId: null,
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
        planId: null,
      };
    }
    if (parts.length === 4 && parts[2] === "plans") {
      let planId = parts[3];
      try {
        planId = decodeURIComponent(planId);
      } catch {
        // Keep raw segment.
      }
      return {
        workspaceHandle: wsHandle,
        libraries,
        ...emptyFilters,
        view: "plan",
        planId,
      };
    }
  }
  return {
    workspaceHandle: null,
    libraries: [],
    ...emptyFilters,
    view: "workspace",
    planId: null,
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
    return orgState.stagedPlanId
      ? `${wsBase}/plans/${encodeURIComponent(orgState.stagedPlanId)}`
      : `${wsBase}/organize`;
  }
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

let handlingPopstate = false;
let deferStartupUrlSync = false;

function syncUrl({ pushHistory = false } = {}) {
  if (deferStartupUrlSync || !state.workspaceId) return;
  const url = new URL(location.href);
  url.pathname = currentUrlPath();
  url.searchParams.delete("workspace");
  url.searchParams.delete("lib");
  url.searchParams.delete("cat");
  url.searchParams.delete("pinned");
  url.searchParams.delete("dupes");
  if (state.selectedLibraries.length >= 2) {
    for (const lib of state.selectedLibraries) url.searchParams.append("lib", lib);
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

function renderSuggest(dupes, { preserveIndex = false } = {}) {
  const chip = (filter, label, n) => {
    const button = el("button", "chip-btn");
    button.type = "button";
    const isCat = filter.startsWith("cat:");
    const catName = isCat ? filter.slice(4) : filter === "review" ? REVIEW : "";
    if (catName) button.append(dot(catName));
    else button.append(el("span", `glyph ${filter}`));
    button.append(el("span", "label", label), el("span", "count", String(n)));
    const active = catName
      ? state.categories.includes(catName)
      : filter === "pinned"
      ? state.pinnedOnly
      : filter === "dupes"
      ? state.dupesOnly
      : false;
    button.setAttribute("aria-pressed", String(active));
    button.addEventListener("click", () => {
      if (catName) {
        state.categories = active
          ? state.categories.filter((c) => c !== catName)
          : [...state.categories, catName];
      } else if (filter === "pinned") {
        state.pinnedOnly = !state.pinnedOnly;
      } else if (filter === "dupes") {
        state.dupesOnly = !state.dupesOnly;
      }
      state.selected = 0;
      render();
      syncUrl({ pushHistory: true });
      renderSuggest(buildUrlCounts(state.tabs), { preserveIndex: true });
      $("main").scrollTop = 0;
      focusSearch();
    });
    return button;
  };
  const count = (filter) =>
    filter === "pinned"
      ? state.tabs.filter(isPinnedTab).length
      : filter === "review"
      ? state.tabs.filter((t) => t.category === REVIEW).length
      : filter === "dupes"
      ? state.tabs.filter((t) => dupes.get(t.url) > 1).length
      : state.tabs.filter((t) => t.category === filter.slice(4)).length;
  const group = (title, chips) => {
    if (!chips.length) return [];
    const list = el("div", "chips");
    list.append(...chips);
    return [el("h3", "", title), list];
  };
  const quick = [];
  if (count("pinned")) quick.push(chip("pinned", "Pinned", count("pinned")));
  if (count("review")) {
    quick.push(chip("review", "Needs review", count("review")));
  }
  if (count("dupes")) quick.push(chip("dupes", "Duplicates", count("dupes")));
  $("suggest").replaceChildren(
    ...group(
      "Categories",
      categories().map((name) =>
        chip(`cat:${name}`, name, count(`cat:${name}`))
      ),
    ),
    ...group("Quick filters", quick),
    ...filterHints(),
    renderPopupFooter(
      [
        [["↑", "↓"], "Navigate"],
        [["Enter"], "Select"],
        [["Esc"], "Close"],
      ],
      {
        modeLabel: "Commands",
        modeKey: `${MOD_KEY}>`,
        modeTitle: "Switch to commands",
        onModeClick: () => openCommandPalette(),
      },
    ),
  );
  setSuggestSelection(
    preserveIndex && state.suggestIndex >= 0 ? state.suggestIndex : -1,
    { scroll: false },
  );
}

function renderLibrarySuggest({ preserveIndex = false } = {}) {
  const activeLibs = activeWorkspaces();
  const libCounts = new Map();
  for (const tab of state.allTabs) {
    libCounts.set(tab.workspaceId, (libCounts.get(tab.workspaceId) || 0) + 1);
  }
  const list = el("div", "chips");
  const allBtn = el("button", "chip-btn");
  allBtn.type = "button";
  allBtn.title = "Show all libraries";
  const allActive = state.selectedLibraries.length === 0;
  allBtn.append(
    el("span", "label", "All libraries"),
    el("span", "count", String(
      activeLibs.reduce((sum, ws) => sum + (libCounts.get(ws.id) || 0), 0),
    )),
  );
  allBtn.setAttribute("aria-pressed", String(allActive));
  allBtn.addEventListener("click", () => {
    if (state.selectedLibraries.length) {
      setSelectedLibraries([]);
      $("main").scrollTop = 0;
    }
    renderLibrarySuggest({ preserveIndex: true });
  });
  list.append(allBtn);

  for (const ws of activeLibs) {
    const button = el("button", "chip-btn");
    button.type = "button";
    button.title = `Click to switch · ${MOD_KEY}click to select multiple`;
    const active = state.selectedLibraries.includes(ws.id);
    button.append(
      workspaceDot(ws),
      el("span", "label", ws.name),
      el("span", "count", String(libCounts.get(ws.id) || 0)),
    );
    button.setAttribute("aria-pressed", String(active));
    button.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey) {
        setSelectedLibraries(
          active
            ? state.selectedLibraries.filter((id) => id !== ws.id)
            : [...state.selectedLibraries, ws.id],
        );
        renderLibrarySuggest({ preserveIndex: true });
        $("main").scrollTop = 0;
        return;
      }
      if (
        !(state.selectedLibraries.length === 1 &&
          state.selectedLibraries[0] === ws.id)
      ) {
        setSelectedLibraries([ws.id]);
        $("main").scrollTop = 0;
      }
      renderLibrarySuggest({ preserveIndex: true });
    });
    list.append(button);
  }

  const nodes = [el("h3", "", "Libraries"), list];

  const singleWs = singleEffectiveWorkspace();
  const cmdList = el("div", "suggest-cmd-list");
  const makeLibCmd = (label, iconNode, onClick) => {
    const btn = el("button", "suggest-cmd");
    btn.type = "button";
    btn.dataset.mutation = "";
    btn.disabled = state.busy;
    btn.append(iconNode, el("span", "", label));
    btn.addEventListener("click", () => {
      closeSuggest();
      onClick();
    });
    return btn;
  };
  cmdList.append(
    makeLibCmd("New library…", iconSvg("plus"), () => openWorkspaceDialog()),
  );
  if (singleWs) {
    cmdList.append(
      makeLibCmd(`Edit “${singleWs.name}”…`, iconSvg("edit"), () =>
        openWorkspaceDialog(singleWs)
      ),
    );
  }
  if (state.workspaces.length >= 2) {
    cmdList.append(
      makeLibCmd("Merge libraries…", iconSvg("merge"), () =>
        openMergeWorkspacesDialog()
      ),
    );
  }
  if (singleWs && state.tabs.length) {
    cmdList.append(
      makeLibCmd(`Organize “${singleWs.name}” with AI…`, iconSvg("sparkle"), () =>
        openOrganizeDialog()
      ),
    );
  }

  const hint = el(
    "p",
    "suggest-hint",
    `Click to switch · ${MOD_KEY}click to select multiple · “All libraries” selects all`,
  );
  $("suggest").replaceChildren(...nodes, cmdList, hint);
  setSuggestSelection(
    preserveIndex && state.suggestIndex >= 0 ? state.suggestIndex : -1,
    { scroll: false },
  );
}

function filterHints() {
  if (!state.tabs.length) return [];
  const starters = [
    ["#", "filter by tag (also supports tag: / t:)"],
    ["site:", "filter by domain"],
    ["cat:", "filter by category"],
    ["is:", "pinned, review, dupe, stale"],
    ["-", "exclude a filter or term"],
  ];
  const list = el("div", "chips");
  for (const [prefix, title] of starters) {
    const button = el("button", "chip-btn op-chip");
    button.type = "button";
    button.title = title;
    button.append(el("span", "label", prefix));
    button.addEventListener("click", () => {
      const cur = state.query;
      const sep = cur && !/\s$/.test(cur) ? " " : "";
      $("q").value = state.query = `${cur}${sep}${prefix}`;
      state.selected = 0;
      syncQueryParam();
      render();
      focusSearch();
      openSuggest({ mode: "filters" });
    });
    list.append(button);
  }
  return [el("h3", "", "Search filters"), list];
}

function renderKeysStrip(items) {
  const strip = el("div", "suggest-keys");
  for (const [keys, label] of items) {
    const item = el("span", "suggest-key");
    const caps = el("span", "suggest-keycaps");
    for (const k of keys) caps.append(el("kbd", "", k));
    item.append(caps, el("span", "suggest-key-label", label));
    strip.append(item);
  }
  return strip;
}

function renderPopupFooter(keyItems, { modeLabel, modeKey, modeTitle, onModeClick }) {
  const footer = el("div", "suggest-footer");
  const modeBtn = el("button", "suggest-mode-btn");
  modeBtn.type = "button";
  if (modeTitle) modeBtn.title = modeTitle;
  modeBtn.append(el("span", "", modeLabel), el("kbd", "", modeKey));
  modeBtn.addEventListener("click", onModeClick);
  footer.append(renderKeysStrip(keyItems), modeBtn);
  return footer;
}

const OPERATOR_META = {
  lib: {
    title: "Libraries",
    negTitle: "Exclude libraries",
    hint: "Tab completes the first library · also works as ws: · prefix with - to exclude",
  },
  tag: {
    title: "Tags",
    negTitle: "Exclude tags",
    hint: "Tab completes the first tag · also works as #tag or t: · commas mean any · repeat to require all",
  },
  site: {
    title: "Sites",
    negTitle: "Exclude sites",
    hint: "Tab completes the first site · matches subdomains too · prefix with - to exclude",
  },
  cat: {
    title: "Categories",
    negTitle: "Exclude categories",
    hint: "Tab completes the first category · multi-word names auto-quote · commas mean any",
  },
  is: {
    title: "States",
    negTitle: "Exclude states",
    hint: "Tab completes the first state · pinned, review, dupe, or stale · prefix with - to exclude",
  },
  negate: {
    title: "Exclude with -",
    negTitle: "Exclude with -",
    hint: "Pick a filter prefix to exclude it, or keep typing -word to exclude text",
  },
};

function renderOperatorSuggest(context, options) {
  const list = el("div", "chips");
  for (const option of options) {
    const button = el("button", option.opChip ? "chip-btn op-chip" : "chip-btn");
    button.type = "button";
    if (option.wsDot) button.append(workspaceDot(option.wsDot));
    else if (option.dot) button.append(dot(option.dot));
    button.append(el("span", "label", option.label));
    if (option.count !== null) {
      button.append(el("span", "count", String(option.count)));
    }
    button.addEventListener("click", () => {
      completeOperator(context, option);
      focusSearch();
    });
    list.append(button);
  }
  const meta = OPERATOR_META[context.kind] || OPERATOR_META.tag;
  const heading = context.negated ? meta.negTitle : meta.title;
  const hint = el("p", "suggest-hint", meta.hint);
  $("suggest").replaceChildren(el("h3", "", heading), list, hint);
  setSuggestSelection(options.length ? 0 : -1, { scroll: false });
}

function singleEffectiveWorkspace() {
  return currentWorkspace() ||
    (activeWorkspaces().length === 1 ? activeWorkspaces()[0] : null);
}

function openFilterPalette() {
  if (isCommandMode()) {
    $("q").value = state.query = preCommandQuery;
    preCommandQuery = "";
    state.suggestMode = "filters";
    updateSearchPlaceholder();
    renderSearchChips();
  }
  state.suggestIndex = -1;
  focusSearch();
  openSuggest({ forceMenu: true, mode: "filters" });
}

function openCommandPalette() {
  if (!isCommandMode()) preCommandQuery = state.query;
  $("q").value = state.query = "";
  state.suggestMode = "commands";
  state.suggestIndex = 0;
  focusSearch();
  updateSearchPlaceholder();
  renderSearchChips();
  openSuggest({ mode: "commands" });
}

function getCommandMatches(raw = state.query) {
  const needle = raw.trim().toLowerCase();
  const editWs = singleEffectiveWorkspace();
  const shownTabs = state.visibleTabs.length ? state.visibleTabs : state.tabs;
  const cmds = [
    {
      group: "Pages",
      title: "Add page…",
      meta: "New page",
      icon: () => iconSvg("plus"),
      mutation: true,
      action: () => openEditor(),
    },
    {
      group: "Pages",
      title: "Save open pages…",
      meta: "Extension",
      icon: () => iconSvg("importTabs"),
      mutation: true,
      action: () => saveOpenPages(),
    },
    {
      group: "Pages",
      title: "Import JSON file…",
      meta: "Import",
      icon: () => iconSvg("importJson"),
      mutation: true,
      action: () => importJsonFile(),
    },
  ];
  if (shownTabs.some((t) => isPinnedTab(t) && host(t.url).openable)) {
    cmds.push({
      group: "Pages",
      title: "Open pinned pages",
      meta: "Browser",
      icon: () => iconSvg("openExternal"),
      action: () => openDisplayedPages({ pinnedOnly: true }),
    });
  }
  if (shownTabs.some((t) => host(t.url).openable)) {
    cmds.push({
      group: "Pages",
      title: "Open displayed pages",
      meta: "Browser",
      icon: () => iconSvg("openExternal"),
      action: () => openDisplayedPages({ pinnedOnly: false }),
    });
  }
  if (shownTabs.length) {
    cmds.push({
      group: "Pages",
      title: hasSearchFilters()
        ? "Export filtered JSON"
        : state.selectedLibraries.length === 1
        ? "Export library JSON"
        : "Export JSON",
      meta: "Download",
      icon: () => iconSvg("export"),
      action: () => exportDisplayedJson(),
    });
  }
  if (hasAnyActiveSearch()) {
    cmds.push({
      group: "Pages",
      title: "Clear search filters",
      meta: "Reset",
      icon: () => iconSvg("clear"),
      action: () => resetAllFilters(),
    });
  }

  if (editWs) {
    cmds.push({
      group: "Libraries",
      title: `Edit “${editWs.name}”…`,
      meta: `/ws/${editWs.id}`,
      icon: () => iconSvg("edit"),
      mutation: true,
      action: () => openWorkspaceDialog(editWs),
    });
  }
  if (editWs && new Set(state.tabs.map((tab) => tab.category)).size >= 2) {
    cmds.push({
      group: "Libraries",
      title: "Order categories…",
      meta: "Layout",
      icon: () => iconSvg("order"),
      mutation: true,
      action: () => openReorderCategoriesDialog(editWs.id),
    });
  }
  if (editWs && state.tabs.length) {
    cmds.push({
      group: "Libraries",
      title: `Organize “${editWs.name}” with AI…`,
      meta: "Dedupe & tag",
      icon: () => iconSvg("sparkle"),
      mutation: true,
      action: () => openOrganizeDialog(),
    });
  }
  cmds.push({
    group: "Libraries",
    title: "New library…",
    meta: "Create",
    icon: () => iconSvg("plus"),
    mutation: true,
    action: () => openWorkspaceDialog(),
  });
  const activeLibs = activeWorkspaces();
  if (activeLibs.length >= 2) {
    cmds.push({
      group: "Libraries",
      title: "Merge libraries…",
      meta: "Combine",
      icon: () => iconSvg("merge"),
      mutation: true,
      action: () => openMergeWorkspacesDialog(),
    });
    if (state.selectedLibraries.length) {
      cmds.push({
        group: "Libraries",
        title: "Show all libraries",
        meta: "/ws/all",
        icon: () => iconSvg("layers"),
        action: () => switchWorkspace(ALL_WORKSPACES),
      });
    }
    for (const ws of activeLibs) {
      if (
        state.selectedLibraries.length === 1 &&
        state.selectedLibraries[0] === ws.id
      ) {
        continue;
      }
      cmds.push({
        group: "Libraries",
        title: `Switch to ${ws.name}`,
        meta: `/ws/${ws.id}`,
        icon: () => workspaceDot(ws),
        action: () => switchWorkspace(ws.id),
      });
    }
  }

  cmds.push(
    {
      group: "Tools",
      title: "Snapshots & history…",
      meta: "Restore & backup",
      icon: () => iconSvg("history"),
      action: () => openHistoryDialog().catch(report),
    },
    {
      group: "Tools",
      title: "Manage browser profiles…",
      meta: "Chrome & Edge",
      icon: () => iconSvg("openExternal"),
      action: () => openBrowserProfilesDialog(),
    },
    {
      group: "Tools",
      title: "Chrome connection…",
      meta: "Extension",
      icon: () => iconSvg("link"),
      action: () => openConnection(),
    },
  );

  return cmds.filter((c) =>
    !needle ||
    c.title.toLowerCase().includes(needle) ||
    (c.meta && c.meta.toLowerCase().includes(needle)) ||
    c.group.toLowerCase().includes(needle)
  );
}

function runCommand(cmd) {
  if (!cmd || (cmd.mutation && state.busy)) return;
  closeSuggest();
  cmd.action();
}

function suggestNavItems() {
  const suggest = $("suggest");
  if (!suggest || suggest.hidden) return [];
  const selector = isCommandMode()
    ? ".cmd-item:not(:disabled)"
    : ".chip-btn:not(:disabled), .suggest-cmd:not(:disabled)";
  return [...suggest.querySelectorAll(selector)];
}

function setSuggestSelection(index, { scroll = true } = {}) {
  const items = suggestNavItems();
  const next = items.length
    ? Math.max(-1, Math.min(index, items.length - 1))
    : -1;
  state.suggestIndex = next;
  for (
    const node of $("suggest").querySelectorAll(
      ".cmd-item, .chip-btn, .suggest-cmd",
    )
  ) {
    node.classList.remove("suggest-active");
  }
  if (next >= 0 && items[next]) {
    items[next].classList.add("suggest-active");
    if (scroll) items[next].scrollIntoView({ block: "nearest" });
  }
}

function moveSuggestSelection(direction) {
  const items = suggestNavItems();
  if (!items.length) return;
  const idx = state.suggestIndex;
  let nextIndex = 0;
  if (direction === "next") {
    nextIndex = idx < 0 ? 0 : (idx + 1) % items.length;
  } else if (direction === "prev") {
    nextIndex = idx < 0 ? items.length - 1 : (idx - 1 + items.length) % items.length;
  } else if (idx < 0) {
    nextIndex = direction === "down" ? 0 : items.length - 1;
  } else {
    const rects = items.map((node) => node.getBoundingClientRect());
    const tops = rects.map((r) => r.top);
    const singleRow = Math.max(...tops) - Math.min(...tops) <= 8;
    if (singleRow) {
      nextIndex = direction === "down"
        ? (idx + 1) % items.length
        : (idx - 1 + items.length) % items.length;
    } else {
      const cur = rects[idx];
      const cx = (cur.left + cur.right) / 2;
      const isDown = direction === "down";
      const candidates = [];
      for (let i = 0; i < rects.length; i++) {
        if (isDown ? rects[i].top >= cur.bottom - 4 : rects[i].bottom <= cur.top + 4) {
          candidates.push(i);
        }
      }
      if (!candidates.length) {
        nextIndex = isDown ? 0 : items.length - 1;
      } else {
        const edgeTop = isDown
          ? Math.min(...candidates.map((i) => rects[i].top))
          : Math.max(...candidates.map((i) => rects[i].top));
        const row = candidates.filter((i) => Math.abs(rects[i].top - edgeTop) <= 8);
        nextIndex = row.reduce((best, i) => {
          const dist = Math.abs((rects[i].left + rects[i].right) / 2 - cx);
          const bestDist = Math.abs(
            (rects[best].left + rects[best].right) / 2 - cx,
          );
          return dist < bestDist ? i : best;
        }, row[0]);
      }
    }
  }
  setSuggestSelection(nextIndex, { scroll: true });
}

function activateSuggestSelection() {
  const items = suggestNavItems();
  if (state.suggestIndex < 0 || state.suggestIndex >= items.length) return false;
  items[state.suggestIndex].click();
  return true;
}

function renderCommandSuggest(commands) {
  const needle = state.query.trim();
  const nodes = [];
  const startIndex = !commands.length
    ? -1
    : Math.max(0, Math.min(Math.max(0, state.suggestIndex), commands.length - 1));
  if (!commands.length) {
    nodes.push(
      el(
        "p",
        "cmd-empty",
        needle ? `No commands match “${needle}”` : "No commands available",
      ),
    );
  } else {
    const groups = new Map();
    for (const groupName of ["Pages", "Libraries", "Tools"]) {
      groups.set(groupName, []);
    }
    for (const cmd of commands) {
      if (!groups.has(cmd.group)) groups.set(cmd.group, []);
      groups.get(cmd.group).push(cmd);
    }
    for (const [groupName, items] of groups) {
      if (!items.length) continue;
      nodes.push(el("h3", "", groupName));
      const list = el("div", "cmd-list");
      for (const cmd of items) {
        const button = el("button", "cmd-item");
        button.type = "button";
        button.disabled = Boolean(cmd.mutation && state.busy);
        const glyph = el("span", "cmd-glyph");
        glyph.setAttribute("aria-hidden", "true");
        glyph.append(cmd.icon());
        button.append(glyph, el("span", "cmd-title", cmd.title));
        if (cmd.meta) button.append(el("span", "cmd-meta", cmd.meta));
        button.addEventListener("click", () => runCommand(cmd));
        list.append(button);
      }
      nodes.push(list);
    }
  }
  const footer = renderPopupFooter(
    [
      [["↑", "↓"], "Select"],
      [["Enter"], "Run"],
      [["Esc"], "Close"],
    ],
    {
      modeLabel: "Filters",
      modeKey: `${MOD_KEY}/`,
      modeTitle: "Switch to filters",
      onModeClick: () => openFilterPalette(),
    },
  );
  $("suggest").replaceChildren(...nodes, footer);
  setSuggestSelection(startIndex, { scroll: false });
}

let quietFocus = false;
function focusSearch() {
  quietFocus = true;
  $("q").focus();
  quietFocus = false;
}

function openSuggest({ forceMenu = false, mode = "filters" } = {}) {
  closeContextMenus();
  hideIconTip();
  if (mode === "libraries") {
    state.suggestMode = "libraries";
    $("lib-filter").setAttribute("aria-expanded", "true");
    $("suggest").hidden = false;
    renderLibrarySuggest();
    return;
  }
  if (!forceMenu && mode === "commands") {
    state.suggestMode = "commands";
    $("lib-filter").setAttribute("aria-expanded", "false");
    $("suggest").hidden = false;
    renderCommandSuggest(getCommandMatches(state.query));
    return;
  }
  state.suggestMode = "filters";
  $("lib-filter").setAttribute("aria-expanded", "false");
  const context = forceMenu ? null : operatorContext();
  const options = context ? operatorSuggestions(context) : [];
  if (state.query.trim() && !options.length && !forceMenu) return closeSuggest();
  $("suggest").hidden = false;
  if (options.length) renderOperatorSuggest(context, options);
  else renderSuggest(buildUrlCounts(state.tabs));
}

function closeSuggest() {
  const wasCommands = isCommandMode();
  $("suggest").hidden = true;
  $("lib-filter").setAttribute("aria-expanded", "false");
  state.suggestMode = "filters";
  state.suggestIndex = -1;
  if (wasCommands) {
    $("q").value = state.query = preCommandQuery;
    preCommandQuery = "";
    updateSearchPlaceholder();
    renderSearchChips();
  }
}

function activeScopeSummary() {
  const parts = [];
  if (state.categories.length) parts.push(state.categories.join(" or "));
  if (state.pinnedOnly) parts.push("Pinned");
  if (state.dupesOnly) parts.push("Duplicates");
  return parts.join(" + ");
}

function makeRemovableChip(
  label,
  { dotName = null, glyph = null, neg = false, keepFocus = true, onRemove },
) {
  const btn = el("button", neg ? "filter-chip neg" : "filter-chip");
  btn.type = "button";
  btn.tabIndex = -1;
  btn.title = `Remove filter: ${label}`;
  btn.setAttribute("aria-label", `Remove filter ${label}`);
  if (dotName) btn.append(dot(dotName));
  else if (glyph) btn.append(el("span", `glyph ${glyph}`));
  btn.append(el("span", "label", label), el("span", "chip-x", "×"));
  btn.addEventListener("mousedown", (event) => event.preventDefault());
  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    onRemove();
    if (keepFocus) focusSearch();
    if (!$("suggest").hidden) openSuggest({ mode: state.suggestMode });
  });
  return btn;
}

function renderSearchChips() {
  const searchActive = hasSearchFilters();
  $("clear-search").hidden = !searchActive;
  $("search-kbd").hidden = searchActive;

  const libContainer = $("lib-chips");
  const libNodes = [];
  for (const libId of state.selectedLibraries) {
    const ws = workspaceById(libId);
    if (!ws) continue;
    const chipBtn = makeRemovableChip(ws.name, {
      dotName: null,
      keepFocus: false,
      onRemove: () => {
        setSelectedLibraries(
          state.selectedLibraries.filter((id) => id !== libId),
        );
      },
    });
    chipBtn.tabIndex = 0;
    chipBtn.classList.add("lib-chip");
    chipBtn.prepend(workspaceDot(ws));
    libNodes.push(chipBtn);
  }
  if (!libNodes.length) {
    const allChip = el("button", "filter-chip lib-chip lib-all", "All libraries");
    allChip.type = "button";
    allChip.title = "Choose libraries";
    allChip.addEventListener("mousedown", (event) => event.preventDefault());
    allChip.addEventListener("click", (event) => {
      event.stopPropagation();
      if (!$("suggest").hidden && state.suggestMode === "libraries") {
        closeSuggest();
      } else {
        openSuggest({ mode: "libraries" });
      }
    });
    libNodes.push(allChip);
  }
  libContainer.replaceChildren(...libNodes);

  const field = $("search-field");
  for (const old of field.querySelectorAll(".filter-chip")) old.remove();
  const input = $("q");

  for (const cat of state.categories) {
    field.insertBefore(
      makeRemovableChip(cat === REVIEW ? "Needs review" : cat, {
        dotName: cat,
        onRemove: () => {
          state.categories = state.categories.filter((c) => c !== cat);
          state.selected = 0;
          render();
          syncUrl({ pushHistory: true });
        },
      }),
      input,
    );
  }
  if (state.pinnedOnly) {
    field.insertBefore(
      makeRemovableChip("Pinned", {
        glyph: "pinned",
        onRemove: () => {
          state.pinnedOnly = false;
          state.selected = 0;
          render();
          syncUrl({ pushHistory: true });
        },
      }),
      input,
    );
  }
  if (state.dupesOnly) {
    field.insertBefore(
      makeRemovableChip("Duplicates", {
        glyph: "dupes",
        onRemove: () => {
          state.dupesOnly = false;
          state.selected = 0;
          render();
          syncUrl({ pushHistory: true });
        },
      }),
      input,
    );
  }
  for (const token of state.filterTokens) {
    field.insertBefore(
      makeRemovableChip(token.label, {
        dotName: token.dot,
        neg: token.negated,
        onRemove: () => {
          state.filterTokens = state.filterTokens.filter((t) =>
            t.raw !== token.raw
          );
          state.selected = 0;
          syncQueryParam();
          render();
        },
      }),
      input,
    );
  }
}

const PALETTE = [
  252,
  210,
  158,
  18,
  330,
  190,
  45,
  285,
  125,
  0,
  228,
  95,
  305,
  172,
];

function catHue(name) {
  if (name === REVIEW) return 32;
  const index = alphabeticalCategories().indexOf(name);
  return index < 0 ? hue(name) : PALETTE[index % PALETTE.length];
}

function dot(name) {
  const node = el("span", "dot");
  node.style.setProperty("--h", String(catHue(name)));
  return node;
}

const STALE_TAG = "stale";
const KIND_ICON_PATHS = {
  pr: [
    "M4 5.5v5",
    "M4 2.5a1.5 1.5 0 1 1 0 3a1.5 1.5 0 1 1 0-3",
    "M4 10.5a1.5 1.5 0 1 1 0 3a1.5 1.5 0 1 1 0-3",
    "M12 10.5a1.5 1.5 0 1 1 0 3a1.5 1.5 0 1 1 0-3",
    "M12 10.5V6.5a2 2 0 0 0-2-2H8",
    "M9.5 3 8 4.5 9.5 6",
  ],
  issue: [
    "M8 2.5a5.5 5.5 0 1 1 0 11a5.5 5.5 0 1 1 0-11",
    "M8 7a1 1 0 1 1 0 2a1 1 0 1 1 0-2",
  ],
  ticket: ["M2.5 4h11v2a2 2 0 0 0 0 4v2h-11v-2a2 2 0 0 0 0-4Z", "M9.5 4v8"],
  doc: ["M4 1.5h5l3 3v10H4Z", "M9 1.5v3h3", "M6 8h4", "M6 10.5h4"],
  sheet: ["M2.5 3h11v10h-11Z", "M2.5 6.5h11", "M2.5 10h11", "M6.5 3v10"],
  dashboard: ["M2.5 13.5h11", "M4.5 11V8", "M8 11V4.5", "M11.5 11V6.5"],
  search: ["M7 2.5a4.5 4.5 0 1 1 0 9a4.5 4.5 0 1 1 0-9", "M10.5 10.5l3 3"],
  pdf: ["M4 1.5h5l3 3v10H4Z", "M9 1.5v3h3", "M6 11h4"],
  video: ["M2.5 3.5h11v9h-11Z", "M6.5 6v4l3.5-2Z"],
};

function kindIcon(kind) {
  const svg = svgIcon(KIND_ICON_PATHS[kind]);
  svg.setAttribute("class", "kind-svg");
  return svg;
}

function letterTile(hostName) {
  const tile = el("span", "avatar", hostName.charAt(0).toUpperCase());
  tile.style.setProperty("--h", String(hue(hostName)));
  return tile;
}

/** The site icon when one is stored, else the colored letter tile. */
function siteTile(hostName) {
  const icon = state.siteIcons[hostName];
  if (!icon) return letterTile(hostName);
  const tile = el("span", "avatar site");
  const img = el("img");
  img.src = icon;
  img.alt = "";
  img.width = 18;
  img.height = 18;
  img.addEventListener("error", () => {
    tile.replaceWith(letterTile(hostName));
  }, { once: true });
  tile.append(img);
  return tile;
}

function pageLead(info, kind, { nested = false } = {}) {
  const lead = el("span", nested ? "lead nested" : "lead");
  if (nested) {
    if (kind) {
      lead.append(kindIcon(kind));
      lead.title = PAGE_KINDS[kind];
    }
    return lead;
  }
  lead.append(siteTile(info.name));
  if (kind) {
    const badge = el("span", "kind-badge");
    badge.setAttribute("role", "img");
    badge.setAttribute("aria-label", PAGE_KINDS[kind]);
    badge.title = PAGE_KINDS[kind];
    badge.append(kindIcon(kind));
    lead.append(badge);
  }
  return lead;
}

function savedAgeLabel(savedAt) {
  const age = formatSavedAge(savedAt);
  const label = el("span", "age", age ? age.short : "—");
  label.title = age
    ? `Saved ${age.date}`
    : "Saved before saved dates were recorded";
  return label;
}

function domainGroupHeader(hostName, count, collapsed, onToggle) {
  const li = el("li", "domain-group");
  li.setAttribute("role", "presentation");
  const name = el("span", "domain-name", hostName);
  const countLabel = el("span", "domain-count", `${count} pages`);
  const toggle = el("button", collapsed ? "domain-toggle collapsed" : "domain-toggle");
  toggle.type = "button";
  toggle.tabIndex = -1;
  toggle.setAttribute("aria-expanded", String(!collapsed));
  toggle.setAttribute(
    "aria-label",
    `${collapsed ? "Expand" : "Collapse"} ${hostName}`,
  );
  toggle.append(svgIcon(["M4 6l4 4 4-4"]));
  toggle.addEventListener("click", (event) => {
    event.stopPropagation();
    onToggle();
  });
  li.append(siteTile(hostName), name, countLabel, toggle);
  return li;
}

function row(
  tab,
  words,
  index,
  {
    showCategoryPill = false,
    onCategoryClick = null,
    showWorkspacePill = false,
    alignHost = false,
    nested = false,
    dupes = null,
  } = {},
) {
  const info = host(tab.url);
  const li = el("li", nested ? "row nested" : "row");
  li.id = `row-${index}`;
  li.setAttribute("role", "option");
  li.dataset.index = String(index);
  const fullTitle = tab.title || tab.url || "Untitled";
  const { title: shortTitle, token, kind } = cleanTitle(tab.title, tab.url);
  const lead = pageLead(info, kind, { nested });
  const body = el("div", "body");
  const titleLine = el("div", "title-line");
  const title = el(info.openable ? "a" : "button", "title");
  title.append(highlight(shortTitle || fullTitle, words));
  title.title = fullTitle;
  const defaultTarget = normalizeOpenTarget(
    workspaceById(tab.workspaceId)?.openTarget,
  );
  if (info.openable) {
    title.href = tab.url;
    title.target = "_blank";
    title.rel = "noopener noreferrer";
    title.addEventListener("click", (event) => {
      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey &&
        event.button === 0 &&
        normalizeOpenTarget(workspaceById(tab.workspaceId)?.openTarget)
      ) {
        event.preventDefault();
        openSingleTab(tab);
      }
    });
  } else {
    title.title = "Chrome can't open this from a web page; click to copy";
    title.addEventListener("click", () => copy(tab.url));
  }
  title.tabIndex = -1;
  if (state.openUrlKeys.has(canonicalUrlKey(tab.url))) {
    const openDot = el("span", "open-dot");
    openDot.setAttribute("role", "img");
    openDot.setAttribute("aria-label", "Open in a browser tab");
    openDot.title = "Open in a browser tab";
    titleLine.append(openDot);
  }
  titleLine.append(title);
  if (token) titleLine.append(el("span", "id-token", token));
  const meta = el("div", "meta");
  if (!nested) {
    const hostEl = el("span", alignHost ? "host fixed" : "host");
    hostEl.append(highlight(info.name, words));
    hostEl.title = info.name;
    meta.append(hostEl);
  }
  if (showCategoryPill && tab.category) {
    const catPill = el("button", "cat-pill");
    catPill.type = "button";
    catPill.title = `Filter to “${tab.category}”`;
    catPill.append(dot(tab.category), el("span", "", tab.category));
    catPill.addEventListener("click", (event) => {
      event.stopPropagation();
      if (onCategoryClick) onCategoryClick(tab.category);
    });
    meta.append(catPill);
  }
  if (showWorkspacePill) {
    const ws = workspaceById(tab.workspaceId);
    if (ws) {
      const pill = el("span", "ws-pill");
      pill.append(workspaceDot(ws), el("span", "", ws.name));
      meta.append(pill);
    }
  }
  const savedCount = dupes?.get(tab.url) || 0;
  if (savedCount > 1) {
    const dupe = el("span", "flag dupe", `×${savedCount}`);
    dupe.title = `Saved ${savedCount} times`;
    meta.append(dupe);
  }
  const tags = tab.tags || [];
  const isStale = tags.some((tag) => tag.toLowerCase() === STALE_TAG);
  if (isStale) meta.append(el("span", "flag stale", STALE_TAG));
  if (words.length || state.tagHits.size) {
    for (const tag of tags) {
      if (isStale && tag.toLowerCase() === STALE_TAG) continue;
      const hit = state.tagHits.has(tag.toLowerCase());
      const chip = el("span", hit ? "tag hit" : "tag", `#${tag}`);
      chip.style.setProperty("--h", String(hue(tag.toLowerCase())));
      meta.append(chip);
    }
  }
  meta.append(savedAgeLabel(tab.savedAt));
  body.append(titleLine, meta);
  const actions = el("span", "actions");
  const rowActions = el("span", "row-actions");
  const rowItems = [
    ...(info.openable
      ? [
        {
          label: defaultTarget
            ? `Open in ${formatOpenTarget(defaultTarget)}`
            : "Open in browser",
          glyph: "↗",
          action: () => openSingleTab(tab),
        },
        ...(state.browsers.length
          ? [{
            label: "Open in…",
            menuLabel: "Open in…",
            glyph: iconSvg("openExternal"),
            action: (anchorBtn) => {
              if (!anchorBtn) {
                openUrlsInBrowser(tab.title || tab.url, [tab], {
                  forceDialog: true,
                });
                return;
              }
              openContextMenu(
                anchorBtn,
                buildOpenInMenuItems([tab.url], defaultTarget),
                { align: "right" },
              );
            },
            menuAction: () =>
              openUrlsInBrowser(tab.title || tab.url, [tab], {
                forceDialog: true,
              }),
          }]
          : []),
      ]
      : []),
    { label: "Copy URL", glyph: "⧉", action: () => copy(tab.url) },
    {
      label: "Edit page",
      menuLabel: "Edit page…",
      glyph: "✎",
      action: () => openEditor(tab),
    },
    {
      label: "Remove page",
      glyph: "✕",
      danger: true,
      sepBefore: true,
      action: () => openRemove(tab),
    },
  ];
  for (const item of rowItems) {
    rowActions.append(
      makeIconAction(item.label, item.glyph, item.action, {
        danger: Boolean(item.danger),
      }),
    );
  }
  const menuBtn = el("button", "ctx-btn row-menu-btn", "⋯");
  menuBtn.type = "button";
  menuBtn.tabIndex = -1;
  menuBtn.title = "Page actions";
  menuBtn.setAttribute("aria-haspopup", "menu");
  menuBtn.setAttribute("aria-expanded", "false");
  menuBtn.setAttribute(
    "aria-label",
    `Actions for ${tab.title || tab.url || "page"}`,
  );
  menuBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    const items = [];
    for (const item of rowItems) {
      if (item.sepBefore && items.length) items.push("sep");
      items.push({
        label: item.menuLabel || item.label,
        glyph: item.glyph,
        danger: Boolean(item.danger),
        action: item.menuAction || item.action,
      });
    }
    openContextMenu(menuBtn, items);
  });
  actions.append(rowActions, menuBtn);
  li.append(lead, body, actions);
  li.addEventListener("mousemove", () => {
    if (state.selected !== index) select(index, false);
  });
  return li;
}

async function copy(url) {
  try {
    await navigator.clipboard.writeText(url);
    toast("URL copied");
  } catch (error) {
    console.error(error);
    toast("Could not copy the URL");
  }
}

const CATEGORY_SORT_OPTIONS = [
  ["custom", "Custom order"],
  ["name-asc", "Name (A–Z)"],
  ["name-desc", "Name (Z–A)"],
  ["count-desc", "Most pages"],
  ["count-asc", "Fewest pages"],
];

const PAGE_SORT_OPTIONS = [
  ["category", "Category order"],
  ["title-asc", "Title (A–Z)"],
  ["host-asc", "Domain (A–Z)"],
];

function renderViewControls() {
  const controls = $("view-controls");
  if (!state.tabs.length) {
    controls.hidden = true;
    return;
  }
  controls.hidden = false;
  $("order-menu-btn").dataset.tip = "Ordering";
  $("order-menu-btn").setAttribute("aria-label", "Ordering");
}

function buildOrderMenuItems() {
  const isPages = state.viewMode === "pages";
  const options = isPages ? PAGE_SORT_OPTIONS : CATEGORY_SORT_OPTIONS;
  const activeKey = isPages ? state.pageSort : state.categorySort;
  const items = [
    { heading: "View" },
    {
      label: "Categories",
      glyph: !isPages ? "✓" : "\u00a0",
      active: !isPages,
      action: () => {
        if (state.viewMode === "categories") return;
        state.viewMode = "categories";
        saveViewPrefs();
        render();
      },
    },
    {
      label: "Pages",
      glyph: isPages ? "✓" : "\u00a0",
      active: isPages,
      action: () => {
        if (state.viewMode === "pages") return;
        state.viewMode = "pages";
        saveViewPrefs();
        render();
      },
    },
    "sep",
    { heading: isPages ? "Sort pages" : "Order categories" },
    ...options.map(([value, label]) => {
      const active = value === activeKey;
      return {
        label,
        glyph: active ? "✓" : "\u00a0",
        active,
        action: () => {
          if (isPages) state.pageSort = value;
          else state.categorySort = value;
          saveViewPrefs();
          render();
        },
      };
    }),
  ];
  items.push(
    "sep",
    { heading: "Rows" },
    ...[["comfortable", "Comfortable"], ["compact", "Compact"]].map(
      ([value, label]) => ({
        label,
        glyph: state.density === value ? "✓" : "\u00a0",
        active: state.density === value,
        action: () => {
          if (state.density === value) return;
          state.density = value;
          saveViewPrefs();
          render();
        },
      }),
    ),
  );
  const singleWs = singleEffectiveWorkspace();
  const catCount = new Set(state.tabs.map((tab) => tab.category)).size;
  if (singleWs && catCount >= 2) {
    items.push("sep", {
      label: "Customize category order…",
      glyph: iconSvg("order"),
      disabled: state.busy,
      action: () => openReorderCategoriesDialog(singleWs.id),
    });
  }
  return items;
}

$("order-menu-btn").addEventListener("click", (event) => {
  event.stopPropagation();
  openContextMenu($("order-menu-btn"), buildOrderMenuItems(), {
    align: "left",
  });
});

let lastMasonryCols = 0;
let lastCategoryCardCount = 0;

function masonryColumnCount(categoryCount) {
  if (categoryCount <= 1) return 1;
  const mainEl = $("main");
  const avail = Math.min(
    2360,
    Math.max(320, (mainEl?.clientWidth || globalThis.innerWidth) - 48),
  );
  const cols = Math.max(1, Math.min(5, Math.floor((avail + 18) / 398)));
  return Math.min(cols, categoryCount);
}

if (typeof ResizeObserver !== "undefined" && $("main")) {
  new ResizeObserver(() => {
    if (
      !state.data ||
      state.viewMode !== "categories" ||
      lastCategoryCardCount <= 1
    ) {
      return;
    }
    if (masonryColumnCount(lastCategoryCardCount) !== lastMasonryCols) {
      render();
    }
  }).observe($("main"));
}

function render() {
  // Categories disappear once their last page is moved or removed.
  const remainingCats = state.categories.filter((cat) =>
    state.tabs.some((tab) => tab.category === cat)
  );
  if (remainingCats.length !== state.categories.length) {
    state.categories = remainingCats;
    syncUrl({ pushHistory: false });
  }
  const query = parseQuery();
  const words = query.words;
  const known = allTags();
  const tests = query.tags.flat().map((name) => tagTest(name, known));
  const hitTags = [...known.keys()].filter((tag) =>
    tests.some((test) => test(tag))
  );
  if (query.states.flat().includes("stale") && known.has("stale")) {
    hitTags.push("stale");
  }
  state.tagHits = new Set(hitTags);
  const dupes = buildUrlCounts(state.tabs);
  const workspaceNames = workspaceNamesMap();
  const scored = state.tabs
    .map((tab, order) => ({
      tab,
      order,
      score: matchesStructuredFilters(tab, query, {
          knownTags: known,
          dupes,
          workspaceNames,
        })
        ? scoreWords(tab, words)
        : 0,
    }))
    .filter((entry) => entry.score > 0);
  const visible = scored.filter((entry) =>
    matchesUiFilters(entry.tab, dupes)
  );
  if (words.length) {
    visible.sort((a, b) => b.score - a.score || a.order - b.order);
  }

  closeContextMenus();
  hideIconTip();
  const uiActive = hasSearchUiFilters();
  const searching = Boolean(words.length || query.hasStructured);
  const filtering = searching ||
    state.categories.length > 0 ||
    state.pinnedOnly ||
    state.dupesOnly;
  const useFlatPages = state.viewMode === "pages" && visible.length > 0;
  const resultsEl = $("results");
  resultsEl.classList.toggle("is-flat-list", useFlatPages);
  resultsEl.classList.toggle("is-compact", state.density === "compact");
  renderViewControls();

  const showWorkspacePill =
    new Set(visible.map((entry) => entry.tab.workspaceId)).size > 1;
  const nodes = [];
  state.rows = [];
  const add = (list, tab, rowOpts) => {
    list.append(row(tab, words, state.rows.length, { dupes, ...rowOpts }));
    state.rows.push(tab);
  };
  const show = (name) => {
    state.categories = [name];
    state.pinnedOnly = false;
    state.dupesOnly = false;
    state.selected = 0;
    render();
    syncUrl({ pushHistory: true });
    $("main").scrollTop = 0;
  };
  const makeCardActions = (header, menuItems, ariaLabel) => {
    const actions = el("div", "card-actions");
    const hoverItems = menuItems.filter((item) => item !== "sep");
    if (hoverItems.length) {
      const hoverAnchor = el("div", "card-hover-anchor");
      const hoverBar = el("div", "card-hover-actions");
      for (const item of hoverItems) {
        hoverBar.append(makeIconAction(item.label, item.glyph, item.action));
      }
      hoverAnchor.append(hoverBar);
      actions.append(hoverAnchor);
    }
    if (menuItems.length) {
      const menuBtn = el("button", "ctx-btn card-menu-btn", "⋯");
      menuBtn.type = "button";
      menuBtn.tabIndex = -1;
      menuBtn.title = "Category actions";
      menuBtn.setAttribute("aria-haspopup", "menu");
      menuBtn.setAttribute("aria-expanded", "false");
      menuBtn.setAttribute("aria-label", ariaLabel);
      menuBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        openContextMenu(menuBtn, menuItems, { align: "right" });
      });
      actions.append(menuBtn);
    }
    if (actions.childNodes.length) header.append(actions);
  };

  const singleWs = singleEffectiveWorkspace();
  const canReorder = Boolean(
    singleWs && new Set(state.tabs.map((tab) => tab.category)).size >= 2,
  );
  const byCategory = Map.groupBy(visible, (entry) => entry.tab.category);
  const categoryCounts = new Map(
    [...byCategory.entries()].map(([name, list]) => [name, list.length]),
  );
  const categoryOrder = words.length
    ? [...byCategory.keys()].sort((a, b) => {
      const scoreA = byCategory.get(a)[0]?.score || 0;
      const scoreB = byCategory.get(b)[0]?.score || 0;
      return scoreB - scoreA || a.localeCompare(b);
    })
    : orderCategoryNames([...byCategory.keys()], categoryCounts);

  if (useFlatPages) {
    resultsEl.classList.remove("is-masonry");
    resultsEl.style.removeProperty("--masonry-cols");
    lastMasonryCols = 1;
    lastCategoryCardCount = 0;

    const flatEntries = [...visible];
    if (!words.length) {
      const catRank = new Map(categoryOrder.map((name, idx) => [name, idx]));
      flatEntries.sort((a, b) => {
        if (state.pageSort === "title-asc") {
          return (a.tab.title || a.tab.url).localeCompare(
            b.tab.title || b.tab.url,
          ) || a.order - b.order;
        }
        if (state.pageSort === "host-asc") {
          return host(a.tab.url).name.localeCompare(host(b.tab.url).name) ||
            (a.tab.title || a.tab.url).localeCompare(b.tab.title || b.tab.url) ||
            a.order - b.order;
        }
        const ra = catRank.get(a.tab.category) ?? Number.MAX_SAFE_INTEGER;
        const rb = catRank.get(b.tab.category) ?? Number.MAX_SAFE_INTEGER;
        return ra - rb || a.order - b.order;
      });
    }

    state.visibleTabs = flatEntries.map((entry) => entry.tab);
    const section = el("li", "card wide");
    section.setAttribute("role", "presentation");
    const singleCat = state.categories.length === 1 &&
        !state.pinnedOnly &&
        !state.dupesOnly
      ? state.categories[0]
      : null;
    const headerTitle = singleCat || activeScopeSummary() || "All pages";
    const header = el("div", "card-head");
    if (singleCat) {
      header.append(dot(singleCat), el("h2", "", singleCat));
    } else {
      const glyphWrap = el("span", "ctx-glyph");
      glyphWrap.append(iconSvg("layers"));
      header.append(glyphWrap, el("h2", "", headerTitle));
    }
    header.append(el("span", "count", String(flatEntries.length)));
    const list = el("ul", "rows");
    list.setAttribute("role", "group");
    list.setAttribute("aria-label", headerTitle);
    const showCatPill = state.categories.length !== 1;
    for (const entry of flatEntries) {
      add(list, entry.tab, {
        showCategoryPill: showCatPill,
        onCategoryClick: show,
        showWorkspacePill,
        alignHost: true,
      });
    }
    section.append(header, list);
    nodes.push(section);
  } else {
    const buildCategorySection = (spec, orderedVisible) => {
      const { name, entries, shown, hasFooter } = spec;
      for (const entry of entries) orderedVisible.push(entry.tab);

      const section = el("li", "card");
      section.setAttribute("role", "presentation");
      const list = el("ul", "rows");
      list.setAttribute("role", "group");
      list.setAttribute("aria-label", name);
      const header = el("div", "card-head");
      const canFilterCat = !(state.categories.length === 1 &&
        state.categories[0] === name);
      if (canFilterCat) {
        const titleBtn = el("button", "card-title-btn");
        titleBtn.type = "button";
        titleBtn.title = `Show all in “${name}”`;
        titleBtn.append(dot(name), el("h2", "", name));
        titleBtn.addEventListener("click", () => show(name));
        header.append(titleBtn);
      } else {
        header.append(dot(name), el("h2", "", name));
      }
      header.append(el("span", "count", String(entries.length)));

      for (const item of groupByHost(shown, (entry) => openableHost(entry.tab))) {
        if (!item.host) {
          add(list, item.entries[0].tab, { showWorkspacePill });
          continue;
        }
        const groupKey = `${name}\u0000${item.host}`;
        const collapsed = state.collapsedHosts.has(groupKey);
        list.append(
          domainGroupHeader(item.host, item.entries.length, collapsed, () => {
            if (collapsed) state.collapsedHosts.delete(groupKey);
            else state.collapsedHosts.add(groupKey);
            render();
          }),
        );
        if (collapsed) continue;
        for (const entry of item.entries) {
          add(list, entry.tab, { showWorkspacePill, nested: true });
        }
      }

      const openableTabs = entries.map((e) => e.tab).filter((t) =>
        host(t.url).openable
      );
      const wsIds = [...new Set(entries.map((e) => e.tab.workspaceId))];
      const catWsId = singleWs?.id || (wsIds.length === 1 ? wsIds[0] : null);
      const catMenuItems = [];
      if (openableTabs.length) {
        catMenuItems.push({
          label: `Open all in browser (${openableTabs.length})`,
          glyph: "↗",
          action: () => openUrlsInBrowser(name, openableTabs),
        });
      }
      if (canFilterCat) {
        if (catMenuItems.length) catMenuItems.push("sep");
        catMenuItems.push({
          label: "Filter to category",
          glyph: iconSvg("filter"),
          action: () => show(name),
        });
      }
      if (catWsId) {
        if (catMenuItems.length && !canFilterCat) catMenuItems.push("sep");
        catMenuItems.push({
          label: "Edit category",
          glyph: "✎",
          action: () => openEditCategoryDialog(name, catWsId),
        });
      }
      if (canReorder && singleWs) {
        catMenuItems.push({
          label: "Order categories…",
          glyph: iconSvg("order"),
          action: () => openReorderCategoriesDialog(singleWs.id),
        });
      }
      makeCardActions(header, catMenuItems, `Actions for ${name}`);

      section.append(header, list);
      if (hasFooter) {
        const footer = el("div", "card-footer");
        const moreBtn = el("button", "card-more-btn");
        moreBtn.type = "button";
        moreBtn.append(
          el("span", "", `Show all ${entries.length} pages`),
          el("span", "", `+${entries.length - PREVIEW_ROWS} more →`),
        );
        moreBtn.addEventListener("click", () => show(name));
        footer.append(moreBtn);
        section.append(footer);
      }
      return section;
    };

    const cardSpecs = categoryOrder.map((name) => {
      const rawEntries = byCategory.get(name);
      const entries = words.length
        ? rawEntries
        : [...rawEntries].sort((a, b) => a.order - b.order);
      const shown = filtering ? entries : entries.slice(0, PREVIEW_ROWS);
      const hasFooter = !filtering && entries.length > PREVIEW_ROWS;
      const rowHeight = state.density === "compact" ? 41 : 65;
      const groupCount = groupByHost(shown, (entry) => openableHost(entry.tab))
        .filter((item) => item.host).length;
      const estHeight = 64 + shown.length * rowHeight + groupCount * 52 +
        (hasFooter ? 47 : 0) + 18;
      return { name, entries, shown, hasFooter, estHeight };
    });

    const colCount = masonryColumnCount(cardSpecs.length);
    lastCategoryCardCount = cardSpecs.length;
    lastMasonryCols = colCount;

    const orderedVisible = [];
    if (colCount <= 1) {
      resultsEl.classList.remove("is-masonry");
      resultsEl.style.removeProperty("--masonry-cols");
      for (const spec of cardSpecs) {
        nodes.push(buildCategorySection(spec, orderedVisible));
      }
    } else {
      resultsEl.classList.add("is-masonry");
      resultsEl.style.setProperty("--masonry-cols", String(colCount));
      const colBuckets = Array.from({ length: colCount }, () => []);
      const heights = Array(colCount).fill(0);
      for (const spec of cardSpecs) {
        let targetIdx = 0;
        for (let i = 1; i < colCount; i += 1) {
          if (heights[i] < heights[targetIdx]) targetIdx = i;
        }
        colBuckets[targetIdx].push(spec);
        heights[targetIdx] += spec.estHeight;
      }
      for (const bucket of colBuckets) {
        const colLi = el("li", "masonry-col-slot");
        colLi.setAttribute("role", "presentation");
        const colList = el("ul", "masonry-col");
        colList.setAttribute("role", "presentation");
        for (const spec of bucket) {
          colList.append(buildCategorySection(spec, orderedVisible));
        }
        colLi.append(colList);
        nodes.push(colLi);
      }
    }
    state.visibleTabs = orderedVisible;
  }

  if (!state.tabs.length && !searching && !uiActive) {
    nodes.push(renderEmptyState());
  }
  $("results").replaceChildren(...nodes);
  state.selected = Math.min(state.selected, Math.max(0, state.rows.length - 1));
  select(state.selected, false);

  const n = visible.length;
  const tagScope = query.tags.length
    ? ` tagged ${query.tags.map((group) => group.join(" or ")).join(" and ")}`
    : "";
  const uiSummary = activeScopeSummary();
  const scope = `${tagScope}${uiSummary ? ` in ${uiSummary}` : ""}`;
  renderStatusActions();
  const activeText = effectiveQuery().trim();
  $("status").textContent = searching
    ? n
      ? `${n} ${
        n === 1 ? "match" : "matches"
      }${scope} · Enter opens the highlighted page`
      : `Nothing matches${activeText ? ` “${activeText}”` : ""}${scope}. Press Esc to clear.`
    : `${n} ${n === 1 ? "page" : "pages"}${scope}`;
  renderCrossWorkspace(words, query);
  renderSearchChips();
  updateSearchPlaceholder();
}

function updateSearchPlaceholder() {
  $("q").placeholder = isCommandMode()
    ? "Type a command…"
    : hasSearchUiFilters()
    ? "Add filter or search…"
    : state.selectedLibraries.length === 1 || activeWorkspaces().length <= 1
    ? `Search ${state.tabs.length} pages…`
    : `Search ${state.tabs.length} pages across libraries…`;
}

function renderEmptyState() {
  const ws = currentWorkspace();
  const item = el("li", "card wide empty-state");
  item.setAttribute("role", "presentation");
  const emblem = el("div", "empty-emblem");
  emblem.setAttribute("aria-hidden", "true");
  emblem.style.setProperty("--h", String(ws ? workspaceHue(ws) : 252));
  emblem.append(iconSvg("libraryEmpty"));
  const title = ws
    ? `“${ws.name}” has no pages yet`
    : state.selectedLibraries.length > 1
    ? "No pages in selected libraries yet"
    : "No pages in active libraries yet";
  const subtitle =
    "Save your open pages, import a JSON file, or add a page to get started.";
  const actions = el("div", "empty-actions");
  for (
    const [label, iconName, primary, handler] of [
      ["Save open pages…", "importTabs", true, () => saveOpenPages()],
      ["Add a page…", "plus", false, () => openEditor()],
      ["Import JSON file…", "importJson", false, () => importJsonFile()],
    ]
  ) {
    const button = el("button", primary ? "button primary" : "button");
    button.type = "button";
    button.dataset.mutation = "";
    button.disabled = state.busy;
    button.append(iconSvg(iconName), el("span", "", label));
    button.addEventListener("click", handler);
    actions.append(button);
  }
  item.append(emblem, el("h2", "", title), el("p", "", subtitle), actions);
  return item;
}

function renderCrossWorkspace(words, query) {
  const banner = $("cross-workspace");
  if (
    state.selectedLibraries.length !== 1 ||
    (!words.length && !query.hasStructured)
  ) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  const activeLibId = state.selectedLibraries[0];
  const workspaceNames = workspaceNamesMap();
  const hits = [];
  for (const ws of activeWorkspaces()) {
    if (ws.id === activeLibId) continue;
    const wsTabs = state.allTabs.filter((tab) => tab.workspaceId === ws.id);
    const known = workspaceTags(wsTabs);
    const dupes = buildUrlCounts(wsTabs);
    const count = wsTabs.filter((tab) =>
      matchesStructuredFilters(tab, query, {
        knownTags: known,
        dupes,
        workspaceNames,
      }) &&
      scoreWords(tab, words) > 0
    ).length;
    if (count) hits.push({ ws, count });
  }
  if (!hits.length) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  const chips = el("div", "chips");
  for (const { ws, count } of hits) {
    const button = el("button", "chip-btn");
    button.type = "button";
    button.append(
      workspaceDot(ws),
      el("span", "label", ws.name),
      el("span", "count", String(count)),
    );
    button.addEventListener("click", () =>
      switchWorkspace(ws.id, { keepQuery: true })
    );
    chips.append(button);
  }
  const allBtn = el("button", "link-btn", "Show all libraries");
  allBtn.type = "button";
  allBtn.addEventListener("click", () =>
    switchWorkspace(ALL_WORKSPACES, { keepQuery: true })
  );
  banner.replaceChildren(
    el("span", "", "Also in other libraries:"),
    chips,
    allBtn,
  );
  banner.hidden = false;
}

function select(index, scroll = true) {
  const rows = $("results").querySelectorAll(".row");
  if (!rows.length) {
    $("q").removeAttribute("aria-activedescendant");
    return;
  }
  state.selected = Math.max(0, Math.min(index, rows.length - 1));
  for (const node of rows) {
    node.setAttribute(
      "aria-selected",
      String(Number(node.dataset.index) === state.selected),
    );
  }
  const current = rows[state.selected];
  $("q").setAttribute("aria-activedescendant", current.id);
  if (scroll) current.scrollIntoView({ block: "nearest" });
}

function openSelected() {
  const tab = state.rows[state.selected];
  if (!tab) return;
  if (host(tab.url).openable) {
    openSingleTab(tab);
  } else copy(tab.url);
}

let tipAnchor = null;

function hideIconTip() {
  const tip = $("icon-tip");
  if (!tip) return;
  tip.hidden = true;
  tipAnchor = null;
}

function showIconTip(anchor) {
  const label = anchor?.dataset?.tip;
  const tip = $("icon-tip");
  if (!tip || !label) return;
  tipAnchor = anchor;
  tip.textContent = label;
  tip.hidden = false;
  const anchorRect = anchor.getBoundingClientRect();
  const tipRect = tip.getBoundingClientRect();
  const left = Math.max(
    8,
    Math.min(
      anchorRect.left + anchorRect.width / 2 - tipRect.width / 2,
      globalThis.innerWidth - tipRect.width - 8,
    ),
  );
  let top = anchorRect.top - tipRect.height - 6;
  if (top < 8) top = anchorRect.bottom + 6;
  tip.style.setProperty("--tip-left", `${left}px`);
  tip.style.setProperty("--tip-top", `${top}px`);
}

function svgIcon(paths) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "act-svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

const ICON_PATHS = {
  filter: ["M2.2 3h11.6L9.4 8.2v4.3l-2.8-1.4V8.2L2.2 3Z"],
  export: [
    "M8 10V2.5",
    "m5 5.5 3-3 3 3",
    "M3 11.5v1.8a.7.7 0 0 0 .7.7h8.6a.7.7 0 0 0 .7-.7v-1.8",
  ],
  plus: ["M8 3.2v9.6", "M3.2 8h9.6"],
  edit: ["M11.4 2.6a1.4 1.4 0 0 1 2 2L5.5 12.5 2.5 13.5l1-3Z"],
  sparkle: ["M8 2 9.4 6.6 14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4Z"],
  importTabs: [
    "M8 2.5v7.5",
    "m5 7 3 3 3-3",
    "M3 11.5v1.8a.7.7 0 0 0 .7.7h8.6a.7.7 0 0 0 .7-.7v-1.8",
  ],
  importJson: [
    "M4 2.5h5l3 3v8a.7.7 0 0 1-.7.7H4.7a.7.7 0 0 1-.7-.7v-11Z",
    "M8 11.5V7",
    "m6 9 2-2 2 2",
  ],
  libraryEmpty: [
    "M3 5.5A1.5 1.5 0 0 1 4.5 4h7A1.5 1.5 0 0 1 13 5.5v6A1.5 1.5 0 0 1 11.5 13h-7A1.5 1.5 0 0 1 3 11.5Z",
    "M5.5 7.2h5",
    "M5.5 9.8h3.2",
  ],
  history: [
    "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Z",
    "M8 5.2V8l2 1.4",
  ],
  link: [
    "m6.5 9.5 3-3",
    "m5.5 7.5-1.5 1.5a2.5 2.5 0 0 0 3.5 3.5L9 11",
    "m10.5 8.5 1.5-1.5a2.5 2.5 0 0 0-3.5-3.5L7 5",
  ],
  openExternal: [
    "M9.5 2.5h4v4",
    "M13.5 2.5 7.5 8.5",
    "M11.5 9v3.8a.7.7 0 0 1-.7.7H3.2a.7.7 0 0 1-.7-.7V5.2a.7.7 0 0 1 .7-.7H7",
  ],
  clear: ["M4.2 4.2 11.8 11.8", "M11.8 4.2 4.2 11.8"],
  layers: [
    "M8 2.5 2.5 5.5 8 8.5l5.5-3Z",
    "M2.5 8.2 8 11.2l5.5-3",
    "M2.5 10.8 8 13.8l5.5-3",
  ],
  merge: [
    "M4 3.5v2.3a2.2 2.2 0 0 0 1 1.8L8 9.6l3-2a2.2 2.2 0 0 0 1-1.8V3.5",
    "M8 9.6V13.5",
    "m5.8 11.3 2.2 2.2 2.2-2.2",
  ],
  order: [
    "M3 4.5h6",
    "M3 8h6",
    "M3 11.5h6",
    "M12 4v8",
    "m10.2 5.8 1.8-1.8 1.8 1.8",
    "m10.2 10.2 1.8 1.8 1.8-1.8",
  ],
};

function iconSvg(name) {
  return svgIcon(ICON_PATHS[name]);
}

function makeIconAction(label, glyph, handler, { danger = false } = {}) {
  const button = el("button", danger ? "act danger" : "act");
  if (glyph instanceof Node) button.append(glyph.cloneNode(true));
  else button.textContent = glyph;
  button.type = "button";
  button.tabIndex = -1;
  button.dataset.tip = label;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    hideIconTip();
    handler(button);
  });
  return button;
}

let ctxAnchor = null;

function closeContextMenus() {
  const menu = $("ctx-menu");
  if (!menu) return;
  menu.hidden = true;
  menu.replaceChildren();
  if (ctxAnchor) {
    ctxAnchor.setAttribute("aria-expanded", "false");
    ctxAnchor = null;
  }
}

function openContextMenu(anchor, items, { align = "right" } = {}) {
  const menu = $("ctx-menu");
  if (!menu || !items.length) return;
  if (!menu.hidden && ctxAnchor === anchor) {
    closeContextMenus();
    return;
  }
  closeContextMenus();
  hideIconTip();
  closeSuggest();
  ctxAnchor = anchor;
  anchor.setAttribute("aria-expanded", "true");
  menu.replaceChildren(
    ...items.map((item) => {
      if (item === "sep") {
        const sep = el("div", "menu-sep");
        sep.setAttribute("role", "separator");
        return sep;
      }
      if (item.heading) {
        const heading = el("div", "ctx-heading", item.heading);
        heading.setAttribute("role", "presentation");
        return heading;
      }
      const className = [
        "ctx-item",
        item.danger ? "danger" : "",
        item.active ? "is-active" : "",
      ].filter(Boolean).join(" ");
      const btn = el("button", className);
      btn.type = "button";
      btn.setAttribute("role", "menuitem");
      btn.disabled = Boolean(item.disabled);
      if (item.active) btn.setAttribute("aria-checked", "true");
      if (item.glyph) {
        const glyphWrap = el("span", "ctx-glyph");
        if (item.glyph instanceof Node) {
          glyphWrap.append(item.glyph.cloneNode(true));
        } else glyphWrap.textContent = item.glyph;
        btn.append(glyphWrap);
      }
      btn.append(el("span", "ctx-label", item.label));
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        closeContextMenus();
        item.action();
      });
      return btn;
    }),
  );
  menu.hidden = false;
  const anchorRect = anchor.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const rawLeft = align === "left"
    ? anchorRect.left
    : anchorRect.right - menuRect.width;
  const left = Math.max(
    8,
    Math.min(rawLeft, globalThis.innerWidth - menuRect.width - 8),
  );
  let top = anchorRect.bottom + 4;
  if (top + menuRect.height > globalThis.innerHeight - 8) {
    top = Math.max(8, anchorRect.top - menuRect.height - 4);
  }
  menu.style.setProperty("--ctx-left", `${left}px`);
  menu.style.setProperty("--ctx-top", `${top}px`);
}

function buildStatusMenuItems() {
  const openable = state.visibleTabs.filter((tab) => host(tab.url).openable);
  const pinned = openable.filter(isPinnedTab);
  const items = [];
  if (openable.length) {
    items.push({
      label: `Open all displayed (${openable.length})`,
      glyph: "↗",
      action: () => openDisplayedPages({ pinnedOnly: false }),
    });
  }
  if (pinned.length && pinned.length < openable.length) {
    items.push({
      label: `Open pinned displayed (${pinned.length})`,
      glyph: "★",
      action: () => openDisplayedPages({ pinnedOnly: true }),
    });
  }
  if (state.visibleTabs.length) {
    const ws = currentWorkspace();
    const exportLabel = hasSearchFilters()
      ? `Export filtered JSON (${state.visibleTabs.length})`
      : ws
      ? `Export “${ws.name}” JSON (${state.visibleTabs.length})`
      : `Export all JSON (${state.visibleTabs.length})`;
    items.push({
      label: exportLabel,
      glyph: iconSvg("export"),
      action: () => exportDisplayedJson(),
    });
  }
  const cat = state.categories.length === 1 &&
      !state.pinnedOnly &&
      !state.dupesOnly
    ? state.categories[0]
    : null;
  if (cat && state.visibleTabs.length) {
    const wsIds = [...new Set(state.visibleTabs.map((t) => t.workspaceId))];
    const catWsId = singleEffectiveWorkspace()?.id ||
      (wsIds.length === 1 ? wsIds[0] : null);
    if (catWsId) {
      if (items.length) items.push("sep");
      items.push({
        label: `Edit “${cat}”`,
        glyph: "✎",
        action: () => openEditCategoryDialog(cat, catWsId),
      });
    }
  }
  if (hasSearchFilters()) {
    if (items.length) items.push("sep");
    items.push({
      label: "Clear search filters",
      glyph: "✕",
      action: () => clearSearchFilters(),
    });
  }
  return items;
}

function renderStatusActions() {
  const items = buildStatusMenuItems();
  const actionItems = items.filter((item) => item !== "sep");
  $("status-actions").replaceChildren(
    ...actionItems.map((item) =>
      makeIconAction(item.label, item.glyph, item.action)
    ),
  );
  $("status-actions").hidden = !actionItems.length;
  $("status-menu-btn").hidden = !items.length;
}

$("ctx-menu").addEventListener("click", (event) => event.stopPropagation());
$("status-menu-btn").addEventListener("click", (event) => {
  event.stopPropagation();
  const items = buildStatusMenuItems();
  if (items.length) {
    openContextMenu($("status-menu-btn"), items, { align: "right" });
  }
});
document.addEventListener("pointerover", (event) => {
  if (event.pointerType !== "mouse") return;
  const target = event.target instanceof Element
    ? event.target.closest("[data-tip]")
    : null;
  if (target instanceof HTMLElement) showIconTip(target);
});
document.addEventListener("pointerout", (event) => {
  if (event.pointerType !== "mouse" || !tipAnchor) return;
  const next = event.relatedTarget instanceof Element
    ? event.relatedTarget.closest("[data-tip]")
    : null;
  if (next !== tipAnchor) hideIconTip();
});
document.addEventListener("focusin", (event) => {
  const target = event.target instanceof Element
    ? event.target.closest("[data-tip]")
    : null;
  if (target instanceof HTMLElement) showIconTip(target);
});
document.addEventListener("focusout", (event) => {
  if (!tipAnchor) return;
  const next = event.relatedTarget instanceof Element
    ? event.relatedTarget.closest("[data-tip]")
    : null;
  if (next !== tipAnchor) hideIconTip();
});
$("main").addEventListener("scroll", () => {
  closeContextMenus();
  hideIconTip();
});
globalThis.addEventListener("resize", () => {
  closeContextMenus();
  hideIconTip();
});
document.addEventListener("click", () => {
  closeContextMenus();
  hideIconTip();
});

$("clear-search").addEventListener("click", (event) => {
  event.preventDefault();
  event.stopPropagation();
  hideIconTip();
  clearSearchFilters();
  closeSuggest();
  focusSearch();
});

$("lib-filter").addEventListener("click", (event) => {
  event.stopPropagation();
  if (!$("suggest").hidden && state.suggestMode === "libraries") {
    closeSuggest();
  } else {
    openSuggest({ mode: "libraries" });
  }
});
$("lib-filter").addEventListener("keydown", (event) => {
  if (
    (event.key === "Enter" || event.key === " ") &&
    !$("suggest").hidden &&
    state.suggestMode === "libraries" &&
    state.suggestIndex >= 0
  ) {
    event.preventDefault();
    event.stopPropagation();
    activateSuggestSelection();
  } else if (event.key === "Escape" && !$("suggest").hidden) {
    event.stopPropagation();
    closeSuggest();
  }
});

$("search-box").addEventListener("click", (event) => {
  event.stopPropagation();
  if (event.target.closest("#lib-filter") || event.target.closest("button")) {
    return;
  }
  focusSearch();
  openSuggest({ mode: "filters" });
});
$("q").addEventListener("focus", () => {
  if (!quietFocus) openSuggest({ mode: isCommandMode() ? "commands" : "filters" });
});
$("q").addEventListener("click", (event) => {
  event.stopPropagation();
  openSuggest({ mode: isCommandMode() ? "commands" : "filters" });
});
$("suggest").addEventListener("mousedown", (event) => event.preventDefault());
$("suggest").addEventListener("mousemove", (event) => {
  const target = event.target instanceof Element
    ? event.target.closest(".cmd-item, .chip-btn, .suggest-cmd")
    : null;
  if (!target || target.disabled) return;
  const idx = suggestNavItems().indexOf(target);
  if (idx >= 0 && idx !== state.suggestIndex) {
    setSuggestSelection(idx, { scroll: false });
  }
});
$("suggest").addEventListener("click", (event) => event.stopPropagation());
$("search-wrap").addEventListener("focusout", (event) => {
  if (!$("search-wrap").contains(event.relatedTarget)) closeSuggest();
});
document.addEventListener("click", closeSuggest);

$("q").addEventListener("input", (event) => {
  state.query = event.target.value;
  if (isCommandMode()) {
    state.suggestIndex = 0;
    openSuggest({ mode: "commands" });
    return;
  }
  state.suggestIndex = -1;
  state.selected = 0;
  let catAdded = false;
  let libAdded = false;
  if (/\s$/.test(state.query) && !operatorContext()) {
    ({ catAdded, libAdded } = promoteQueryTokens({ preserveTrailingSpace: true }));
  }
  if (libAdded) {
    syncWorkspaceSelection({ pushHistory: true });
    loadStagedPlans().catch((err) => console.error(err));
  }
  syncQueryParam();
  render();
  if (catAdded && !libAdded) syncUrl({ pushHistory: true });
  openSuggest();
});

document.addEventListener("keydown", (event) => {
  const isCmdGreater = (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    (event.key === ">" || (event.shiftKey && event.code === "Period"));
  if (isCmdGreater) {
    if (document.querySelector("dialog[open]")) return;
    event.preventDefault();
    openCommandPalette();
    return;
  }
  const isCmdSlash = (event.metaKey || event.ctrlKey) &&
    !event.shiftKey &&
    !event.altKey &&
    (event.key === "/" || event.code === "Slash");
  if (isCmdSlash) {
    if (document.querySelector("dialog[open]")) return;
    event.preventDefault();
    openFilterPalette();
    return;
  }
  const inSearch = event.target === $("q");
  const typing = !inSearch && event.target.matches("input, textarea, select");
  if (typing || event.isComposing || document.querySelector("dialog[open]")) {
    return;
  }
  if (event.key === "Escape" && !$("ctx-menu").hidden) {
    closeContextMenus();
    return;
  }
  if (event.key === "Escape" && !$("suggest").hidden) {
    closeSuggest();
    return;
  }
  if (
    inSearch &&
    !isCommandMode() &&
    event.key === "Backspace" &&
    !state.query &&
    $("q").selectionStart === 0 &&
    $("q").selectionEnd === 0 &&
    hasSearchUiFilters()
  ) {
    event.preventDefault();
    let urlChanged = false;
    if (state.filterTokens.length) {
      state.filterTokens = state.filterTokens.slice(0, -1);
      syncQueryParam();
    } else if (state.dupesOnly) {
      state.dupesOnly = false;
      urlChanged = true;
    } else if (state.pinnedOnly) {
      state.pinnedOnly = false;
      urlChanged = true;
    } else if (state.categories.length) {
      state.categories = state.categories.slice(0, -1);
      urlChanged = true;
    }
    state.selected = 0;
    render();
    if (urlChanged) syncUrl({ pushHistory: true });
    if (!$("suggest").hidden) openSuggest();
    return;
  }
  if (!$("suggest").hidden) {
    if (inSearch && isCommandMode()) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        moveSuggestSelection(event.key === "ArrowDown" ? "down" : "up");
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        moveSuggestSelection(event.shiftKey ? "prev" : "next");
        return;
      }
      if (event.key === "Enter" && activateSuggestSelection()) {
        event.preventDefault();
        return;
      }
    } else {
      const context = inSearch && operatorContext();
      const options = context ? operatorSuggestions(context) : [];
      if (context && options.length) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          moveSuggestSelection(event.key === "ArrowDown" ? "down" : "up");
          return;
        }
        const atEnd = $("q").selectionStart === $("q").value.length &&
          $("q").selectionEnd === $("q").value.length;
        if (
          atEnd &&
          (event.key === "ArrowRight" ||
            (event.key === "ArrowLeft" && state.suggestIndex > 0))
        ) {
          event.preventDefault();
          moveSuggestSelection(event.key === "ArrowRight" ? "next" : "prev");
          return;
        }
        if (
          event.key === "Tab" ||
          (event.key === "Enter" && state.suggestIndex >= 0)
        ) {
          const picked = options[Math.max(
            0,
            Math.min(state.suggestIndex, options.length - 1),
          )];
          if (picked) {
            event.preventDefault();
            completeOperator(context, picked);
            return;
          }
        }
      } else {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          moveSuggestSelection(event.key === "ArrowDown" ? "down" : "up");
          return;
        }
        if (
          (event.key === "ArrowRight" || event.key === "ArrowLeft") &&
          (!inSearch || !state.query)
        ) {
          event.preventDefault();
          moveSuggestSelection(event.key === "ArrowRight" ? "next" : "prev");
          return;
        }
        if (event.key === "Tab") {
          event.preventDefault();
          moveSuggestSelection(event.shiftKey ? "prev" : "next");
          return;
        }
        if (event.key === "Enter" && state.suggestIndex >= 0) {
          event.preventDefault();
          activateSuggestSelection();
          return;
        }
        if (
          event.key === " " &&
          state.suggestIndex >= 0 &&
          (!inSearch || !state.query)
        ) {
          event.preventDefault();
          activateSuggestSelection();
          return;
        }
      }
    }
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    closeSuggest();
    select(state.selected + (event.key === "ArrowDown" ? 1 : -1));
  } else if (
    event.key === "Enter" && (inSearch || event.target === document.body)
  ) {
    event.preventDefault();
    closeSuggest();
    openSelected();
  } else if (event.key === "Escape") {
    let filterCleared = false;
    if (state.query) {
      $("q").value = state.query = "";
      syncQueryParam();
    } else if (hasSearchUiFilters()) {
      state.filterTokens = [];
      state.categories = [];
      state.pinnedOnly = false;
      state.dupesOnly = false;
      syncQueryParam();
      filterCleared = true;
    } else return $("q").blur();
    state.selected = 0;
    render();
    if (filterCleared) syncUrl({ pushHistory: true });
    focusSearch();
  }
});

// Library storage: the server owns the data; every change is a full,
// version-checked save so edits made elsewhere surface as conflicts.
function resolveInitialLibraries(route = parseRoute(location.pathname)) {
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

function syncWorkspaceSelection({ pushHistory = false } = {}) {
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
  const singleWs = singleEffectiveWorkspace();
  syncUrl({ pushHistory });

  document.title = ws
    ? `${ws.name} · TabLibrary`
    : state.selectedLibraries.length > 1
    ? `${state.selectedLibraries.length} libraries · TabLibrary`
    : "TabLibrary";

  $("category-options").replaceChildren(
    ...[...new Set(state.tabs.map((tab) => tab.category))].sort().map(
      (name) => {
        const option = el("option");
        option.value = name;
        return option;
      },
    ),
  );
}

function syncQueryParam() {
  const url = new URL(location.href);
  const full = effectiveQuery().trim();
  if (full) url.searchParams.set("q", full);
  else url.searchParams.delete("q");
  history.replaceState(null, "", url.pathname + url.search + url.hash);
}

function switchWorkspace(id, { keepQuery = false, pushHistory = true } = {}) {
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
  loadStagedPlans().catch((err) => console.error(err));
  $("main").scrollTop = 0;
  focusSearch();
}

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
      route.view !== "plan" &&
      $("organize-dialog").open
    ) {
      $("organize-dialog").close();
    }
    state.selectedLibraries = resolveInitialLibraries(route);
    const nextQuery = new URLSearchParams(location.search).get("q") || "";
    applyRouteFilters(route);
    state.filterTokens = [];
    $("q").value = state.query = nextQuery;
    state.selected = 0;
    syncWorkspaceSelection({ pushHistory: false });
    if (promoteQueryTokens().libAdded) {
      syncWorkspaceSelection({ pushHistory: false });
    }
    render();
    loadStagedPlans().catch((err) => console.error(err));

    if (route.view === "history") {
      openHistoryDialog({ pushHistory: false }).catch(report);
    } else if (route.view === "organize") {
      openOrganizeDialog({ pushHistory: false });
    } else if (route.view === "plan" && route.planId) {
      openStagedPlanReview(route.planId, state.selectedLibraries[0] || null, {
        pushHistory: false,
      }).catch(report);
    }
  } finally {
    handlingPopstate = false;
  }
});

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

function setBusy(busy) {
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
  if ($("organize-dialog").open) updateOrgApplyButton();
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

async function apiRequest(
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

function applySavedLibrary(result, message, { undoable = false } = {}) {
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

async function load() {
  if (state.busy) throw new Error("Wait for the current save to finish.");
  const result = await apiRequest("/api/library", {
    fallbackError: "Unable to load library",
  });
  setData(result);
  $("error-banner").hidden = true;
  render();
  loadStagedPlans().catch((err) => console.error(err));
  loadBrowsers().catch((err) => console.error(err));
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

async function saveSiteIcons(icons) {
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
    if (hostName && !state.siteIcons[hostName] && !pageUrlByHost.has(hostName)) {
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
    console.warn("Site icons could not be read from the browser:", error.message);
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

globalThis.addEventListener("focus", () => refreshOpenTabs());
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshOpenTabs();
});

async function save(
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
  } finally {
    setBusy(false);
  }
}

function showDialog(id) {
  closeSuggest();
  $(id).showModal();
}

// Runs a dialog submit: shows errors inside the dialog, closes on success.
function handleForm(formId, dialogId, errorId, action) {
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

function currentCategory() {
  if (
    state.categories.length === 1 &&
    !state.pinnedOnly &&
    !state.dupesOnly &&
    state.categories[0] !== REVIEW
  ) {
    return state.categories[0];
  }
  return null;
}

function findIndex(next, libraryId) {
  const index = next.tabs.findIndex((tab) => tab.libraryId === libraryId);
  if (index < 0) throw new Error("This page no longer exists. Reload.");
  return index;
}

function populateWorkspaceSelect(
  select,
  selectedId,
  { showCategoryCounts = false } = {},
) {
  let categoryCounts = null;
  if (showCategoryCounts) {
    categoryCounts = new Map();
    for (const tab of state.allTabs) {
      let set = categoryCounts.get(tab.workspaceId);
      if (!set) {
        set = new Set();
        categoryCounts.set(tab.workspaceId, set);
      }
      set.add(tab.category);
    }
  }
  const options = state.workspaces.map((ws) => {
    let label = ws.name;
    if (categoryCounts) {
      const count = categoryCounts.get(ws.id)?.size ?? 0;
      label = `${ws.name} (${count} ${count === 1 ? "category" : "categories"})`;
    }
    const option = el("option", "", label);
    option.value = ws.id;
    return option;
  });
  select.replaceChildren(...options);
  select.value = selectedId;
}

const editorCombo = {
  open: false,
  filtering: false,
  highlightedIndex: -1,
  options: [],
  lastValid: "Inbox",
};

function editorCategoriesForWorkspace(workspaceId) {
  const counts = new Map();
  for (const item of state.allTabs) {
    if (item.workspaceId !== workspaceId) continue;
    counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
  }
  if (!counts.has(PINNED_CATEGORY)) counts.set(PINNED_CATEGORY, 0);
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) =>
      Number(isPinnedCategory(b.name)) - Number(isPinnedCategory(a.name)) ||
      a.name.localeCompare(b.name)
    );
}

function canonicalEditorCategory(workspaceId, rawName) {
  const trimmed = rawName.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  const match = editorCategoriesForWorkspace(workspaceId).find((item) =>
    item.name.toLowerCase() === lower
  );
  return match ? match.name : trimmed;
}

function updateEditorSaveState() {
  const editingTab = state.editing
    ? state.allTabs.find((item) => item.libraryId === state.editing)
    : null;
  if (!editingTab) {
    $("editor-save").textContent = "Add page";
    return;
  }
  const targetWsId = $("page-workspace").value || defaultTargetWorkspaceId();
  const currentCat = canonicalEditorCategory(
    targetWsId,
    $("page-category").value,
  );
  const moved = targetWsId !== editingTab.workspaceId ||
    (Boolean(currentCat) && currentCat !== editingTab.category);
  $("editor-save").textContent = moved
    ? "Move & save"
    : state.resaving
    ? "Update"
    : "Save";
}

function updateEditorCategoryField() {
  const targetWsId = $("page-workspace").value || defaultTargetWorkspaceId();
  const ws = workspaceById(targetWsId);
  const val = $("page-category").value.trim();
  const cats = editorCategoriesForWorkspace(targetWsId);
  const exact = cats.some((item) =>
    item.name.toLowerCase() === val.toLowerCase()
  );

  $("page-category-dot").style.setProperty(
    "--h",
    String(catHue(val || editorCombo.lastValid)),
  );

  const hint = $("page-category-hint");
  if (val && !exact) {
    hint.textContent = ws && state.workspaces.length > 1
      ? `+ New in ${ws.name}`
      : "+ New category";
    hint.classList.remove("is-muted");
  } else {
    hint.textContent = `${cats.length} ${
      cats.length === 1 ? "category" : "categories"
    }`;
    hint.classList.add("is-muted");
  }

  $("page-category-clear").hidden = !val ||
    (!editorCombo.open && document.activeElement !== $("page-category"));
  $("page-category-footer-lib").textContent = ws?.name ?? "";
  updateEditorSaveState();
}

function positionEditorCategoryPopover() {
  if (!editorCombo.open) return;
  const wrap = $("page-category-wrap");
  const popover = $("page-category-popover");
  const rect = wrap.getBoundingClientRect();
  const spaceBelow = window.innerHeight - rect.bottom - 12;
  const spaceAbove = rect.top - 12;
  const openAbove = spaceBelow < 200 && spaceAbove > spaceBelow;
  const avail = openAbove ? spaceAbove : spaceBelow;
  const maxListH = Math.max(110, Math.min(256, Math.floor(avail - 64)));
  const left = Math.max(
    8,
    Math.min(rect.left, window.innerWidth - rect.width - 8),
  );

  popover.style.setProperty("--combo-left", `${left}px`);
  popover.style.setProperty("--combo-width", `${rect.width}px`);
  popover.style.setProperty("--combo-max-h", `${maxListH}px`);

  const top = openAbove
    ? Math.max(8, rect.top - 6 - popover.offsetHeight)
    : rect.bottom + 6;
  popover.style.setProperty("--combo-top", `${top}px`);
}

function buildHighlightedCategoryLabel(name, query) {
  const span = el("span", "cat-option-label");
  if (!query) {
    span.textContent = name;
    return span;
  }
  const idx = name.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) {
    span.textContent = name;
    return span;
  }
  const before = name.slice(0, idx);
  const match = name.slice(idx, idx + query.length);
  const after = name.slice(idx + query.length);
  if (before) span.append(document.createTextNode(before));
  span.append(el("span", "cat-option-match", match));
  if (after) span.append(document.createTextNode(after));
  return span;
}

function updateEditorComboHighlight() {
  for (let i = 0; i < editorCombo.options.length; i += 1) {
    const opt = editorCombo.options[i];
    const active = i === editorCombo.highlightedIndex;
    opt.el.classList.toggle("is-active", active);
    opt.el.setAttribute("aria-selected", String(active || opt.isSelected));
  }
  const activeOpt = editorCombo.options[editorCombo.highlightedIndex];
  $("page-category").setAttribute(
    "aria-activedescendant",
    activeOpt ? activeOpt.id : "",
  );
}

function closeEditorCategoryPopover(restoreEmpty = true) {
  if (restoreEmpty && !$("page-category").value.trim()) {
    const targetWsId = $("page-workspace").value || defaultTargetWorkspaceId();
    const fallback = editorCategoriesForWorkspace(targetWsId)[0]?.name ||
      "Inbox";
    $("page-category").value = editorCombo.lastValid || fallback;
  }
  editorCombo.open = false;
  editorCombo.filtering = false;
  editorCombo.highlightedIndex = -1;
  $("page-category-popover").hidden = true;
  $("page-category").setAttribute("aria-expanded", "false");
  $("page-category").setAttribute("aria-activedescendant", "");
  updateEditorCategoryField();
}

function selectEditorCategory(name) {
  const targetWsId = $("page-workspace").value || defaultTargetWorkspaceId();
  const resolved = canonicalEditorCategory(targetWsId, name);
  if (!resolved) return;
  $("page-category").value = resolved;
  editorCombo.lastValid = resolved;
  closeEditorCategoryPopover(false);
  updateEditorCategoryField();
}

function renderEditorCategoryPopover() {
  const targetWsId = $("page-workspace").value || defaultTargetWorkspaceId();
  const ws = workspaceById(targetWsId);
  const cats = editorCategoriesForWorkspace(targetWsId);
  const rawVal = $("page-category").value.trim();
  const activeLower = rawVal.toLowerCase();
  const query = editorCombo.filtering ? rawVal : "";
  const queryLower = query.toLowerCase();

  const summary = $("page-category-summary");
  const listbox = $("page-category-listbox");
  const nodes = [];
  editorCombo.options = [];

  const createOptionEl = (item, highlightQuery) => {
    const optIndex = editorCombo.options.length;
    const isSelected = item.name.toLowerCase() === activeLower;
    const btn = el("button", "cat-option");
    btn.type = "button";
    btn.id = `page-category-opt-${optIndex}`;
    btn.setAttribute("role", "option");
    btn.addEventListener("mousedown", (event) => {
      event.preventDefault();
      selectEditorCategory(item.name);
    });
    btn.addEventListener("mouseenter", () => {
      editorCombo.highlightedIndex = optIndex;
      updateEditorComboHighlight();
    });

    const left = el("span", "cat-option-left");
    left.append(
      dot(item.name),
      buildHighlightedCategoryLabel(item.name, highlightQuery),
    );

    const right = el("span", "cat-option-right");
    right.append(el("span", "", String(item.count)));
    if (isSelected) {
      right.append(el("span", "cat-option-check", "✓"));
    }

    btn.append(left, right);
    editorCombo.options.push({
      id: btn.id,
      el: btn,
      value: item.name,
      isSelected,
    });
    return btn;
  };

  let filtered = cats;
  if (editorCombo.filtering && queryLower) {
    filtered = cats
      .filter((item) => item.name.toLowerCase().includes(queryLower))
      .sort((a, b) => {
        const aPrefix = a.name.toLowerCase().startsWith(queryLower) ? 0 : 1;
        const bPrefix = b.name.toLowerCase().startsWith(queryLower) ? 0 : 1;
        if (aPrefix !== bPrefix) return aPrefix - bPrefix;
        return a.name.localeCompare(b.name);
      });
    summary.textContent =
      `${filtered.length} of ${cats.length} matching "${rawVal}"`;
    summary.hidden = false;
  } else {
    summary.hidden = true;
    summary.textContent = "";
  }

  const useGrouped = (!editorCombo.filtering || !queryLower) && cats.length > 8;
  if (useGrouped) {
    const frequent = [...cats]
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, 4);
    const activeMatch = cats.find((item) =>
      item.name.toLowerCase() === activeLower
    );
    if (
      activeMatch && !frequent.some((item) => item.name === activeMatch.name)
    ) {
      frequent.push(activeMatch);
    }

    nodes.push(
      el(
        "div",
        "cat-group-label",
        ws ? `Frequent in ${ws.name}` : "Frequent",
      ),
    );
    for (const item of frequent) {
      nodes.push(createOptionEl(item, ""));
    }

    nodes.push(el("div", "cat-group-label", `All categories (${cats.length})`));
    for (const item of cats) {
      nodes.push(createOptionEl(item, ""));
    }
  } else {
    for (const item of filtered) {
      nodes.push(createOptionEl(item, queryLower ? rawVal : ""));
    }
  }

  const exactExists = cats.some((item) =>
    item.name.toLowerCase() === activeLower
  );
  if (rawVal && !exactExists) {
    if (nodes.length > 0) nodes.push(el("div", "cat-option-divider"));
    const optIndex = editorCombo.options.length;
    const createBtn = el("button", "cat-option is-create");
    createBtn.type = "button";
    createBtn.id = `page-category-opt-${optIndex}`;
    createBtn.setAttribute("role", "option");
    createBtn.addEventListener("mousedown", (event) => {
      event.preventDefault();
      selectEditorCategory(rawVal);
    });
    createBtn.addEventListener("mouseenter", () => {
      editorCombo.highlightedIndex = optIndex;
      updateEditorComboHighlight();
    });

    const left = el("span", "cat-option-left");
    const labelText = ws && state.workspaces.length > 1
      ? `Create "${rawVal}" in ${ws.name}`
      : `Create "${rawVal}"`;
    left.append(el("span", "", "+"), el("span", "cat-option-label", labelText));

    const right = el("span", "cat-option-right");
    right.append(el("span", "", "New"));

    createBtn.append(left, right);
    editorCombo.options.push({
      id: createBtn.id,
      el: createBtn,
      value: rawVal,
      isSelected: false,
    });
    nodes.push(createBtn);
  }

  if (nodes.length === 0) {
    nodes.push(
      el("div", "cat-empty", "Type a category name to create it."),
    );
  }

  listbox.replaceChildren(...nodes);

  if (editorCombo.options.length === 0) {
    editorCombo.highlightedIndex = -1;
  } else if (editorCombo.filtering && queryLower) {
    editorCombo.highlightedIndex = 0;
  } else {
    const selectedIdx = editorCombo.options.findIndex((opt) => opt.isSelected);
    editorCombo.highlightedIndex = selectedIdx >= 0 ? selectedIdx : 0;
  }

  updateEditorComboHighlight();
  positionEditorCategoryPopover();
}

function openEditorCategoryPopover(filtering = false) {
  editorCombo.open = true;
  editorCombo.filtering = filtering;
  $("page-category-popover").hidden = false;
  $("page-category").setAttribute("aria-expanded", "true");
  renderEditorCategoryPopover();
  updateEditorCategoryField();
}

/**
 * Opens the page editor. With both `tab` and `prefill`, the page was saved
 * again: the editor updates the saved page with the fresh title.
 */
function openEditor(tab = null, prefill = null) {
  state.editing = tab?.libraryId ?? null;
  state.resaving = Boolean(tab && prefill);
  const targetWsId = tab?.workspaceId ?? defaultTargetWorkspaceId();
  const savedIn = tab
    ? `“${tab.category}”${
      state.workspaces.length > 1
        ? ` in ${workspaceById(tab.workspaceId)?.name ?? tab.workspaceId}`
        : ""
    }`
    : "";
  $("editor-title").textContent = state.resaving
    ? "Update saved page"
    : tab
    ? "Edit page"
    : "Add a page";
  $("editor-sub").textContent = state.resaving
    ? `Already saved in ${savedIn}. Saving updates it instead of adding a copy.`
    : tab
    ? "Update details or move to another library & category."
    : "Save a page into a library & category.";
  $("page-title").value = (state.resaving && prefill.title) || tab?.title ||
    prefill?.title || "";
  $("page-url").value = tab?.url ?? prefill?.url ?? "";
  populateWorkspaceSelect($("page-workspace"), targetWsId, {
    showCategoryCounts: true,
  });
  $("page-workspace-wrap").hidden = state.workspaces.length < 2;
  const initialCat = tab?.category || currentCategory() || "Inbox";
  $("page-category").value = initialCat;
  editorCombo.lastValid = initialCat;
  $("page-tags").value = tab?.tags?.join(", ") || "";
  $("page-remove-btn").hidden = !tab;
  $("editor-error").textContent = "";
  closeEditorCategoryPopover(false);
  updateEditorCategoryField();
  showDialog("editor");
}

$("page-workspace").addEventListener("change", () => {
  if (editorCombo.open) renderEditorCategoryPopover();
  updateEditorCategoryField();
});
$("page-category").addEventListener("focus", () => {
  $("page-category").select();
  openEditorCategoryPopover(false);
});
$("page-category").addEventListener("click", () => {
  if (!editorCombo.open) {
    $("page-category").select();
    openEditorCategoryPopover(false);
  }
});
$("page-category").addEventListener("input", () => {
  openEditorCategoryPopover(true);
});
$("page-category").addEventListener("keydown", (event) => {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    if (!editorCombo.open) {
      openEditorCategoryPopover(false);
      return;
    }
    const len = editorCombo.options.length;
    if (len > 0) {
      const step = event.key === "ArrowDown" ? 1 : -1;
      editorCombo.highlightedIndex =
        (editorCombo.highlightedIndex + step + len) % len;
      updateEditorComboHighlight();
      editorCombo.options[editorCombo.highlightedIndex].el.scrollIntoView({
        block: "nearest",
      });
    }
  } else if (event.key === "Enter" && editorCombo.open) {
    event.preventDefault();
    const picked = editorCombo.options[editorCombo.highlightedIndex] ||
      editorCombo.options[0];
    if (picked) {
      selectEditorCategory(picked.value);
    } else {
      closeEditorCategoryPopover(true);
    }
  } else if (event.key === "Escape" && editorCombo.open) {
    event.preventDefault();
    event.stopPropagation();
    closeEditorCategoryPopover(true);
  }
});
$("page-category-clear").addEventListener("mousedown", (event) => {
  event.preventDefault();
  $("page-category").value = "";
  $("page-category").focus();
  openEditorCategoryPopover(true);
});
$("page-category-toggle").addEventListener("mousedown", (event) => {
  event.preventDefault();
  if (editorCombo.open) {
    closeEditorCategoryPopover(true);
  } else {
    $("page-category").focus();
    openEditorCategoryPopover(false);
  }
});
$("page-category-combobox").addEventListener("focusout", (event) => {
  if (
    editorCombo.open &&
    !$("page-category-combobox").contains(event.relatedTarget)
  ) {
    closeEditorCategoryPopover(true);
  }
});
document.addEventListener("mousedown", (event) => {
  if (
    editorCombo.open &&
    !$("page-category-combobox").contains(event.target)
  ) {
    closeEditorCategoryPopover(true);
  }
});
$("editor").addEventListener("cancel", (event) => {
  if (editorCombo.open) {
    event.preventDefault();
    closeEditorCategoryPopover(true);
  }
});
$("editor").addEventListener("close", () => closeEditorCategoryPopover(false));
$("editor").addEventListener("scroll", positionEditorCategoryPopover);
window.addEventListener("resize", positionEditorCategoryPopover);
$("page-remove-btn").addEventListener("click", () => {
  const tab = state.allTabs.find((item) => item.libraryId === state.editing);
  if (!tab) return;
  $("editor").close();
  openRemove(tab);
});

handleForm("editor-form", "editor", "editor-error", async () => {
  const title = $("page-title").value.trim();
  const url = $("page-url").value.trim();
  const workspaceId = $("page-workspace").value || defaultTargetWorkspaceId();
  const category = canonicalEditorCategory(
    workspaceId,
    $("page-category").value,
  );
  if (!title || !category) {
    throw new Error("A title and category are required.");
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Enter a full URL, such as https://example.com.");
  }
  const next = structuredClone(state.data);
  const alreadySaved = state.editing ? null : findSavedPage(workspaceId, url);
  const editingId = state.editing ?? alreadySaved?.libraryId ?? null;
  const existing = editingId ? next.tabs[findIndex(next, editingId)] : null;
  if (
    (!existing || existing.url !== url) &&
    !["http:", "https:"].includes(parsed.protocol)
  ) {
    throw new Error("New URLs must start with http:// or https://.");
  }
  const prevWsId = existing?.workspaceId ?? null;
  const prevCat = existing?.category ?? null;
  const page = existing || {
    libraryId: crypto.randomUUID(),
    id: null,
    windowId: null,
    index: next.tabs.length,
    groupId: -1,
    incognito: false,
    savedAt: new Date().toISOString(),
  };
  const formTags = $("page-tags").value.split(",").map((tag) => tag.trim())
    .filter(Boolean);
  Object.assign(page, {
    workspaceId,
    title,
    url,
    category,
    tags: [...new Set([...(alreadySaved ? page.tags || [] : []), ...formTags])],
  });
  delete page.pinned;
  if (!existing) next.tabs.push(page);
  const ws = workspaceById(workspaceId);
  const message = !existing
    ? "Page added"
    : alreadySaved
    ? "Already saved, so the page was updated"
    : prevWsId !== workspaceId && ws
    ? `Moved to ${ws.name} · ${category}`
    : prevCat !== category
    ? `Moved to ${category}`
    : "Page updated";
  await save(next, message);
});

function openRemove(tab) {
  state.removing = tab.libraryId;
  $("delete-title").textContent = tab.title || tab.url;
  $("delete-error").textContent = "";
  showDialog("delete-dialog");
}

handleForm("delete-form", "delete-dialog", "delete-error", async () => {
  const next = structuredClone(state.data);
  next.tabs.splice(findIndex(next, state.removing), 1);
  await save(next, "Page removed");
});

function truncateSnapshotLabel(label, max = 120) {
  const chars = [...label];
  if (chars.length <= max) return label;
  return `${chars.slice(0, max - 1).join("")}…`;
}

function updateRenameDialogState() {
  const from = state.renamingCategory || currentCategory();
  const sourceWsId = state.renamingWorkspaceId || singleEffectiveWorkspace()?.id;
  const sourceWs = sourceWsId ? workspaceById(sourceWsId) : null;
  const name = $("category-name").value.trim();
  const destVal = $("category-workspace").value || sourceWsId;
  const isNewWs = destVal === NEW_WORKSPACE_OPTION;

  $("category-new-ws-wrap").hidden = !isNewWs;
  $("category-new-ws-name").required = isNewWs;

  if (isNewWs) {
    const newWsName = $("category-new-ws-name").value.trim();
    const existingIds = new Set(state.workspaces.map((item) => item.id));
    const previewId = slugifyWorkspaceId(newWsName || "library", existingIds);
    $("category-new-ws-handle-note").textContent =
      `New library URL: /ws/${previewId}`;
  } else {
    $("category-new-ws-handle-note").textContent = "";
  }

  const count = state.allTabs.filter((tab) =>
    tab.workspaceId === sourceWsId && tab.category === from
  ).length;
  const countLabel = `${count} ${count === 1 ? "page" : "pages"}`;
  const movingLib = Boolean(destVal) && destVal !== sourceWsId;
  const renamingCat = Boolean(name) && name !== from;
  const destWs = !isNewWs && destVal ? workspaceById(destVal) : null;
  const destHasCat = !isNewWs && Boolean(name) && (movingLib || renamingCat) &&
    state.allTabs.some((tab) =>
      tab.workspaceId === destVal && tab.category === name
    );

  const saveBtn = $("rename-save");
  const note = $("rename-note");
  if (isNewWs) {
    const targetName = $("category-new-ws-name").value.trim() || "a new library";
    saveBtn.textContent = "Move & create library";
    note.textContent = renamingCat
      ? `Creates “${targetName}” and moves ${countLabel} there as “${name}”.`
      : `Creates “${targetName}” and moves ${countLabel} in “${from}” there.`;
  } else if (movingLib && destWs) {
    if (destHasCat) {
      saveBtn.textContent = "Move & merge";
      note.textContent =
        `Moves ${countLabel} into “${destWs.name}” and merges with its existing “${name}” category.`;
    } else {
      saveBtn.textContent = renamingCat ? "Move & save" : "Move category";
      note.textContent = renamingCat
        ? `Moves ${countLabel} from “${sourceWs?.name || "current"}” to “${destWs.name}” as “${name}”.`
        : `Moves ${countLabel} from “${sourceWs?.name || "current"}” to “${destWs.name}”.`;
    }
  } else if (renamingCat && destHasCat) {
    saveBtn.textContent = "Merge categories";
    note.textContent =
      `Merges all ${countLabel} from “${from}” into existing “${name}” in “${sourceWs?.name || "this library"}”.`;
  } else {
    saveBtn.textContent = "Save";
    note.textContent =
      "Rename this category or move all its pages to another library. Using an existing category name merges the two.";
  }
}

function openEditCategoryDialog(name = currentCategory(), workspaceId = null) {
  const targetWsId = workspaceId || singleEffectiveWorkspace()?.id;
  if (!name || !targetWsId) return;
  const ws = workspaceById(targetWsId);
  const count = state.allTabs.filter((tab) =>
    tab.workspaceId === targetWsId && tab.category === name
  ).length;
  state.renamingCategory = name;
  state.renamingWorkspaceId = targetWsId;
  $("rename-dialog-title").textContent = "Edit category";
  $("rename-dialog-sub").textContent = ws
    ? `${count} ${count === 1 ? "page" : "pages"} in “${ws.name}”`
    : `${count} ${count === 1 ? "page" : "pages"}`;
  $("category-name").value = name;
  $("category-name").readOnly = isPinnedCategory(name);
  const wsOptions = state.workspaces.map((item) => {
    const opt = el(
      "option",
      "",
      item.id === targetWsId ? `${item.name} (current)` : item.name,
    );
    opt.value = item.id;
    return opt;
  });
  const newOpt = el("option", "", "+ New library…");
  newOpt.value = NEW_WORKSPACE_OPTION;
  wsOptions.push(newOpt);
  $("category-workspace").replaceChildren(...wsOptions);
  $("category-workspace").value = targetWsId;
  $("category-new-ws-name").value = "";
  $("rename-error").textContent = "";
  updateRenameDialogState();
  showDialog("rename-dialog");
}

$("category-name").addEventListener("input", updateRenameDialogState);
$("category-workspace").addEventListener("change", () => {
  updateRenameDialogState();
  if ($("category-workspace").value === NEW_WORKSPACE_OPTION) {
    $("category-new-ws-name").focus();
  }
});
$("category-new-ws-name").addEventListener("input", updateRenameDialogState);

handleForm("rename-form", "rename-dialog", "rename-error", async () => {
  const from = state.renamingCategory || currentCategory();
  const sourceWsId = state.renamingWorkspaceId || singleEffectiveWorkspace()?.id;
  const name = storedCategory($("category-name").value.trim());
  if (!name) throw new Error("A category name is required.");
  if (isPinnedCategory(from) && name !== from) {
    throw new Error("The Pinned category can't be renamed.");
  }
  if ([...name].length > 160) {
    throw new Error("Category names can be at most 160 characters.");
  }
  const destVal = $("category-workspace").value || sourceWsId;
  const isNewWs = destVal === NEW_WORKSPACE_OPTION;
  const movingLib = Boolean(destVal) && destVal !== sourceWsId;
  const renamingCat = name !== from;
  if (!movingLib && !renamingCat) {
    state.renamingCategory = "";
    state.renamingWorkspaceId = null;
    return;
  }

  const wasFiltered = state.categories.includes(from);
  const next = structuredClone(state.data);
  let destWsId = destVal;
  let destWsName = "";
  if (isNewWs) {
    const newWsName = $("category-new-ws-name").value.trim();
    if (!newWsName) throw new Error("A new library name is required.");
    if ([...newWsName].length > 80) {
      throw new Error("Library names can be at most 80 characters.");
    }
    if (next.workspaces.length >= 100) {
      throw new Error("The library limit of 100 workspaces has been reached.");
    }
    const duplicateName = next.workspaces.find((ws) =>
      ws.name.trim().toLowerCase() === newWsName.toLowerCase()
    );
    if (duplicateName) {
      throw new Error(`A library named “${duplicateName.name}” already exists.`);
    }
    const existingIds = new Set(next.workspaces.map((ws) => ws.id));
    destWsId = slugifyWorkspaceId(newWsName, existingIds);
    next.workspaces.push({ id: destWsId, name: newWsName, archived: false });
    destWsName = newWsName;
  } else {
    const destWs = next.workspaces.find((ws) => ws.id === destWsId);
    if (!destWs) throw new Error("Target library no longer exists. Reload.");
    destWsName = destWs.name;
  }

  let movedCount = 0;
  for (const tab of next.tabs) {
    if (sourceWsId && tab.workspaceId === sourceWsId && tab.category === from) {
      tab.workspaceId = destWsId;
      tab.category = name;
      movedCount += 1;
    }
  }
  if (!movedCount) {
    throw new Error("This category has no pages left. Reload.");
  }

  const srcWsObj = next.workspaces.find((ws) => ws.id === sourceWsId);
  const dstWsObj = next.workspaces.find((ws) => ws.id === destWsId);
  if (srcWsObj && Array.isArray(srcWsObj.categoryOrder)) {
    if (!movingLib) {
      srcWsObj.categoryOrder = [
        ...new Set(
          srcWsObj.categoryOrder.map((c) => (c === from ? name : c)),
        ),
      ];
    } else {
      srcWsObj.categoryOrder = srcWsObj.categoryOrder.filter((c) => c !== from);
    }
  }
  if (movingLib && dstWsObj && Array.isArray(dstWsObj.categoryOrder)) {
    if (!dstWsObj.categoryOrder.includes(name)) {
      dstWsObj.categoryOrder.push(name);
    }
  }

  const countText = `${movedCount} ${movedCount === 1 ? "page" : "pages"}`;
  const toastMsg = isNewWs
    ? `Created “${destWsName}” and moved “${name}” (${countText})`
    : movingLib
    ? `Moved “${name}” to “${destWsName}” (${countText})`
    : `Renamed to ${name}`;
  const snapshotLabel = movingLib
    ? truncateSnapshotLabel(
      renamingCat
        ? `Before moving “${from}” → “${name}” in ${destWsName}`
        : `Before moving “${from}” → ${destWsName}`,
    )
    : truncateSnapshotLabel(`Before renaming “${from}” → “${name}”`);

  await save(next, toastMsg, { snapshotLabel, undoable: true });
  state.renamingCategory = "";
  state.renamingWorkspaceId = null;
  if (wasFiltered) {
    const staysVisible = !movingLib ||
      !state.selectedLibraries.length ||
      state.selectedLibraries.includes(destWsId);
    state.categories = staysVisible
      ? [...new Set([...state.categories.filter((cat) => cat !== from), name])]
      : state.categories.filter((cat) => cat !== from);
    syncUrl({ pushHistory: false });
    render();
  }
});

$("category-delete-btn").addEventListener("click", () => {
  const from = state.renamingCategory;
  const targetWsId = state.renamingWorkspaceId || singleEffectiveWorkspace()?.id;
  if (!from || !targetWsId) return;
  const ws = workspaceById(targetWsId);
  const count = state.allTabs.filter((tab) =>
    tab.workspaceId === targetWsId && tab.category === from
  ).length;
  if ($("rename-dialog").open) $("rename-dialog").close();
  $("delete-cat-title").textContent = `Delete “${from}”?`;
  $("delete-cat-desc").textContent = ws
    ? `This deletes all ${count} ${count === 1 ? "page" : "pages"} in “${from}” from “${ws.name}”.`
    : `This deletes all ${count} ${count === 1 ? "page" : "pages"} in “${from}”.`;
  $("delete-cat-submit").textContent =
    `Delete ${count} ${count === 1 ? "page" : "pages"}`;
  $("delete-cat-error").textContent = "";
  showDialog("delete-category-dialog");
});

handleForm(
  "delete-category-form",
  "delete-category-dialog",
  "delete-cat-error",
  async () => {
    const from = state.renamingCategory;
    const targetWsId = state.renamingWorkspaceId || singleEffectiveWorkspace()?.id;
    if (!from || !targetWsId) {
      throw new Error("Category no longer exists. Reload.");
    }
    const next = structuredClone(state.data);
    const removedGroupIds = new Set();
    const keptTabs = [];
    for (const tab of next.tabs) {
      if (tab.workspaceId === targetWsId && tab.category === from) {
        if (tab.groupId !== -1) removedGroupIds.add(tab.groupId);
      } else {
        keptTabs.push(tab);
      }
    }
    const removedCount = next.tabs.length - keptTabs.length;
    if (!removedCount) {
      throw new Error("This category has no pages left. Reload.");
    }
    const keptGroupIds = new Set(
      keptTabs.map((tab) => tab.groupId).filter((gid) => gid !== -1),
    );
    next.groups = next.groups.filter((group) =>
      keptGroupIds.has(group.id) || !removedGroupIds.has(group.id)
    );
    next.tabs = keptTabs;
    const wsObj = next.workspaces.find((ws) => ws.id === targetWsId);
    if (wsObj && Array.isArray(wsObj.categoryOrder)) {
      wsObj.categoryOrder = wsObj.categoryOrder.filter((c) => c !== from);
    }
    const wasFiltered = state.categories.includes(from);
    await save(
      next,
      `Deleted “${from}” (${removedCount} ${
        removedCount === 1 ? "page" : "pages"
      })`,
      {
        snapshotLabel: truncateSnapshotLabel(
          `Before deleting category “${from}” (${removedCount} ${
            removedCount === 1 ? "page" : "pages"
          })`,
        ),
        undoable: true,
      },
    );
    state.renamingCategory = "";
    state.renamingWorkspaceId = null;
    if (wasFiltered) {
      state.categories = state.categories.filter((cat) => cat !== from);
      syncUrl({ pushHistory: false });
      render();
    }
  },
);

let dragCatIndex = null;

function reorderCategoryCounts(workspaceId) {
  const counts = new Map();
  for (const tab of state.allTabs) {
    if (tab.workspaceId !== workspaceId) continue;
    counts.set(tab.category, (counts.get(tab.category) ?? 0) + 1);
  }
  return counts;
}

function lockedPinnedReorderRow(count) {
  const li = el("li", "reorder-cat-row is-locked");
  li.title = "Pinned always comes first";
  const grip = el("span", "reorder-cat-grip", "⋮⋮");
  grip.setAttribute("aria-hidden", "true");
  li.append(
    grip,
    dot(PINNED_CATEGORY),
    el("span", "reorder-cat-name", PINNED_CATEGORY),
    el("span", "reorder-cat-count", `${count} ${count === 1 ? "page" : "pages"}`),
    el("span", "reorder-cat-arrows", "Always first"),
  );
  return li;
}

function renderReorderCategoriesList() {
  const list = $("reorder-cats-list");
  const wsId = state.reorderingWorkspaceId;
  const counts = wsId ? reorderCategoryCounts(wsId) : new Map();
  const names = state.reorderingCategories;
  const pinnedCount = counts.get(PINNED_CATEGORY) ?? 0;
  const pinnedRow = pinnedCount ? [lockedPinnedReorderRow(pinnedCount)] : [];

  list.replaceChildren(
    ...pinnedRow,
    ...names.map((name, idx) => {
      const li = el("li", "reorder-cat-row");
      li.draggable = true;
      li.dataset.index = String(idx);

      li.addEventListener("dragstart", (event) => {
        dragCatIndex = idx;
        li.classList.add("is-dragging");
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", String(idx));
        }
      });
      li.addEventListener("dragend", () => {
        dragCatIndex = null;
        for (const node of list.querySelectorAll(".reorder-cat-row")) {
          node.classList.remove("is-dragging", "is-drag-over");
        }
      });
      li.addEventListener("dragover", (event) => {
        if (dragCatIndex === null || dragCatIndex === idx) return;
        event.preventDefault();
        li.classList.add("is-drag-over");
      });
      li.addEventListener("dragleave", () => {
        li.classList.remove("is-drag-over");
      });
      li.addEventListener("drop", (event) => {
        event.preventDefault();
        li.classList.remove("is-drag-over");
        if (dragCatIndex === null || dragCatIndex === idx) return;
        const [moved] = state.reorderingCategories.splice(dragCatIndex, 1);
        state.reorderingCategories.splice(idx, 0, moved);
        dragCatIndex = null;
        renderReorderCategoriesList();
      });

      const grip = el("span", "reorder-cat-grip", "⋮⋮");
      grip.setAttribute("aria-hidden", "true");
      const label = el("span", "reorder-cat-name", name);
      const count = counts.get(name) ?? 0;
      const countEl = el(
        "span",
        "reorder-cat-count",
        `${count} ${count === 1 ? "page" : "pages"}`,
      );

      const arrows = el("span", "reorder-cat-arrows");
      const upBtn = el("button", "reorder-cat-arrow", "↑");
      upBtn.type = "button";
      upBtn.title = `Move “${name}” up`;
      upBtn.setAttribute("aria-label", `Move ${name} up`);
      upBtn.disabled = idx === 0;
      upBtn.addEventListener("click", () => {
        if (idx === 0) return;
        [state.reorderingCategories[idx - 1], state.reorderingCategories[idx]] = [
          state.reorderingCategories[idx],
          state.reorderingCategories[idx - 1],
        ];
        renderReorderCategoriesList();
      });

      const downBtn = el("button", "reorder-cat-arrow", "↓");
      downBtn.type = "button";
      downBtn.title = `Move “${name}” down`;
      downBtn.setAttribute("aria-label", `Move ${name} down`);
      downBtn.disabled = idx === names.length - 1;
      downBtn.addEventListener("click", () => {
        if (idx >= names.length - 1) return;
        [state.reorderingCategories[idx + 1], state.reorderingCategories[idx]] = [
          state.reorderingCategories[idx],
          state.reorderingCategories[idx + 1],
        ];
        renderReorderCategoriesList();
      });

      arrows.append(upBtn, downBtn);
      li.append(grip, dot(name), label, countEl, arrows);
      return li;
    }),
  );
}

function openReorderCategoriesDialog(
  workspaceId = singleEffectiveWorkspace()?.id,
) {
  const ws = workspaceId ? workspaceById(workspaceId) : null;
  if (!ws) return;
  const counts = reorderCategoryCounts(ws.id);
  const names = [...counts.keys()].filter((name) => !isPinnedCategory(name));
  if (names.length < 2) {
    toast("Add at least two categories to order them");
    return;
  }
  const explicitOrder = Array.isArray(ws.categoryOrder) ? ws.categoryOrder : [];
  state.reorderingWorkspaceId = ws.id;
  state.reorderingCategories = orderCategoryNames(
    names,
    counts,
    "custom",
    explicitOrder,
  );
  $("reorder-cats-title").textContent = "Order categories";
  $("reorder-cats-sub").textContent =
    `${state.reorderingCategories.length} categories in “${ws.name}”`;
  $("reorder-cats-error").textContent = "";
  renderReorderCategoriesList();
  showDialog("reorder-categories-dialog");
}

$("reorder-cats-az").addEventListener("click", () => {
  state.reorderingCategories = orderCategoryNames(
    state.reorderingCategories,
    null,
    "name-asc",
  );
  renderReorderCategoriesList();
});
$("reorder-cats-count").addEventListener("click", () => {
  const counts = state.reorderingWorkspaceId
    ? reorderCategoryCounts(state.reorderingWorkspaceId)
    : new Map();
  state.reorderingCategories = orderCategoryNames(
    state.reorderingCategories,
    counts,
    "count-desc",
  );
  renderReorderCategoriesList();
});
$("reorder-cats-reset").addEventListener("click", () => {
  state.reorderingCategories = orderCategoryNames(
    state.reorderingCategories,
    null,
    "name-asc",
  );
  renderReorderCategoriesList();
});

handleForm(
  "reorder-categories-form",
  "reorder-categories-dialog",
  "reorder-cats-error",
  async () => {
    const wsId = state.reorderingWorkspaceId;
    if (!wsId) throw new Error("Library no longer exists. Reload.");
    const next = structuredClone(state.data);
    const ws = next.workspaces.find((item) => item.id === wsId);
    if (!ws) throw new Error("Library no longer exists. Reload.");
    ws.categoryOrder = [...state.reorderingCategories];
    state.categorySort = "custom";
    saveViewPrefs();
    await save(next, "Category order updated", { skipSnapshot: true });
    state.reorderingWorkspaceId = null;
  },
);

// Import: Chrome bridge snapshots and exported JSON files share one picker.
function findSavedPage(workspaceId, url) {
  return findPageByUrl(state.allTabs, workspaceId, url);
}

function prepareImport(snapshot, { fromFile = false } = {}) {
  if (
    !snapshot || !Array.isArray(snapshot.tabs) ||
    !Array.isArray(snapshot.groups)
  ) {
    throw new Error("Choose a Chrome tab export with tabs and groups arrays.");
  }
  if (snapshot.groups.some((group) => !group || !Number.isInteger(group.id))) {
    throw new Error("Imported groups must have integer IDs.");
  }
  // Live windows often contain extension, DevTools, or still-loading tabs; skip them.
  const supported = snapshot.tabs.filter((tab) => {
    if (!tab || typeof tab !== "object" || typeof tab.url !== "string") {
      return false;
    }
    try {
      return ["http:", "https:", "chrome:", "about:", "file:"].includes(
        new URL(tab.url).protocol,
      );
    } catch {
      return false;
    }
  });
  const importable = uniqueByCanonicalUrl(supported);
  const skipped = snapshot.tabs.length - supported.length;
  const repeats = supported.length - importable.length;
  for (const tab of importable) {
    if (
      tab.tags !== undefined &&
      (!Array.isArray(tab.tags) ||
        tab.tags.some((tag) => typeof tag !== "string"))
    ) {
      throw new Error("Imported tags must be arrays of text.");
    }
  }
  state.importing = { ...snapshot, tabs: importable, skipped, repeats };
  $("import-title").textContent = fromFile
    ? "Choose pages to import"
    : "Save open pages";
  $("confirm-import").textContent = fromFile ? "Import selected" : "Save selected";
  const targetWsId = defaultTargetWorkspaceId();
  populateWorkspaceSelect($("import-workspace"), targetWsId);
  $("import-workspace-wrap").hidden = state.workspaces.length < 2;
  $("import-category").value = currentCategory() || "Inbox";
  $("import-error").textContent = "";
  renderImportList(targetWsId);
  showDialog("import-dialog");
}

function renderImportList(targetWorkspaceId) {
  const { tabs: importable, skipped, repeats } = state.importing;
  const otherByKey = new Map();
  for (const tab of state.allTabs) {
    const key = canonicalUrlKey(tab.url);
    if (tab.workspaceId === targetWorkspaceId || otherByKey.has(key)) continue;
    const ws = workspaceById(tab.workspaceId);
    if (ws) otherByKey.set(key, ws.name);
  }
  const savedFlags = importable.map((tab) =>
    Boolean(findSavedPage(targetWorkspaceId, tab.url))
  );
  const fresh = savedFlags.filter((saved) => !saved).length;
  const notes = [
    repeats ? `${repeats} repeated ${repeats === 1 ? "tab" : "tabs"} merged` : "",
    skipped ? `${skipped} unsupported ${skipped === 1 ? "tab" : "tabs"} skipped` : "",
  ].filter(Boolean);
  $("import-description").textContent =
    `${importable.length} pages found, ${fresh} new${
      notes.length ? `, ${notes.join(", ")}` : ""
    }. Saved pages start unchecked; checking one updates it instead of adding a copy.`;
  $("import-list").replaceChildren(...importable.map((tab, index) => {
    const saved = savedFlags[index];
    const otherWs = !saved ? otherByKey.get(canonicalUrlKey(tab.url)) : null;
    const label = el("label", "import-row");
    const checkbox = el("input");
    checkbox.type = "checkbox";
    checkbox.value = String(index);
    checkbox.checked = !saved;
    checkbox.dataset.existing = String(saved);
    checkbox.addEventListener("change", updateSelection);
    const info = host(tab.url);
    const avatar = el("span", "avatar", info.name.charAt(0).toUpperCase());
    avatar.style.setProperty("--h", String(hue(info.name)));
    const body = el("span", "body");
    body.append(
      el("span", "title", tab.title || tab.url),
      el("span", "meta", info.name),
    );
    label.append(checkbox, avatar, body);
    if (saved) label.append(el("span", "saved", "Already saved"));
    else if (otherWs) label.append(el("span", "saved", `In ${otherWs}`));
    return label;
  }));
  updateSelection();
}

$("import-workspace").addEventListener("change", () => {
  if (state.importing) renderImportList($("import-workspace").value);
});

function updateSelection() {
  const checked = [...$("import-list").querySelectorAll("input:checked")];
  const count = checked.length;
  const updates = checked.filter((input) => input.dataset.existing === "true")
    .length;
  $("selection-count").textContent = updates
    ? `${count} selected · ${updates} will update`
    : `${count} selected`;
  $("confirm-import").disabled = !count || state.busy;
}

for (
  const [id, predicate] of [
    ["select-new", (input) => input.dataset.existing !== "true"],
    ["select-all", () => true],
    ["select-none", () => false],
  ]
) {
  $(id).addEventListener("click", () => {
    for (const input of $("import-list").querySelectorAll("input")) {
      input.checked = predicate(input);
    }
    updateSelection();
  });
}

handleForm("import-form", "import-dialog", "import-error", async () => {
  const category = $("import-category").value.trim();
  if (!category) throw new Error("A default category is required.");
  const targetWsId = $("import-workspace").value || defaultTargetWorkspaceId();
  const selected = [...$("import-list").querySelectorAll("input:checked")]
    .map((input) => state.importing.tabs[Number(input.value)]);
  if (!selected.length) throw new Error("Select at least one page.");
  const next = structuredClone(state.data);
  const siteIcons = state.importing.siteIcons;
  const importedAt = new Date().toISOString();
  const groupIds = new Map();
  let nextGroupId = Math.min(-1, ...next.groups.map((group) => group.id)) - 1;
  let updatedCount = 0;
  for (const tab of selected) {
    const saved = findSavedPage(targetWsId, tab.url);
    if (saved) {
      const target = next.tabs[findIndex(next, saved.libraryId)];
      const freshTitle = typeof tab.title === "string" ? tab.title.trim() : "";
      if (freshTitle) target.title = freshTitle;
      updatedCount++;
      continue;
    }
    const sourceGroup = state.importing.groups.find((group) =>
      group.id === tab.groupId
    );
    let groupId = -1;
    if (sourceGroup) {
      if (!groupIds.has(sourceGroup.id)) {
        groupIds.set(sourceGroup.id, nextGroupId);
        next.groups.push({
          ...sourceGroup,
          id: nextGroupId--,
          sourceGroupId: sourceGroup.id,
        });
      }
      groupId = groupIds.get(sourceGroup.id);
    }
    const { pinned, ...page } = tab;
    next.tabs.push({
      ...page,
      libraryId: crypto.randomUUID(),
      workspaceId: targetWsId,
      groupId,
      category: storedCategory(
        typeof tab.category === "string" && tab.category.trim()
          ? tab.category
          : category,
        pinned === true,
      ),
      tags: tab.tags || [],
      savedAt: typeof page.savedAt === "string" ? page.savedAt : importedAt,
    });
  }
  const targetWsName = workspaceById(targetWsId)?.name || targetWsId;
  const addedCount = selected.length - updatedCount;
  const summary = [
    addedCount ? `${addedCount} ${addedCount === 1 ? "page" : "pages"} saved` : "",
    updatedCount ? `${updatedCount} updated` : "",
  ].filter(Boolean).join(", ");
  await save(next, summary, {
    snapshotLabel: `Before saving ${selected.length} ${
      selected.length === 1 ? "page" : "pages"
    } into ${targetWsName}`,
    undoable: true,
  });
  if (siteIcons) {
    saveSiteIcons(siteIcons)
      .then((saved) => {
        if (saved) render();
      })
      .catch((error) => {
        console.error(error);
        toast("Pages imported, but their site icons could not be saved");
      });
  }
});

const EXTENSION_KEY = "tab-library-extension-id";
const DEFAULT_EXTENSION_ID = "knamkfagnbeolkffeiphkomdbkncoebe";
const MAX_OPEN_TABS = 50;

async function sendExtensionMessage(id, payload) {
  if (!/^[a-p]{32}$/.test(id)) {
    throw new Error(
      "Paste the 32-letter extension ID from chrome://extensions.",
    );
  }
  if (!globalThis.chrome?.runtime?.sendMessage) {
    throw new Error(
      "Open this page in Chrome/Edge with the TabLibrary extension installed, or import an exported JSON file instead.",
    );
  }
  const response = await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () =>
        reject(
          new Error("Browser did not respond. Reload the extension and retry."),
        ),
      10000,
    );
    chrome.runtime.sendMessage(id, payload, (reply) => {
      clearTimeout(timeout);
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else resolve(reply);
    });
  });
  if (!response?.ok) {
    throw new Error(response?.error || "The extension returned an error.");
  }
  return response;
}

async function requestChromeTabs(id) {
  const response = await sendExtensionMessage(id, {
    type: "TAB_LIBRARY_SNAPSHOT",
  });
  return response.snapshot;
}

function normalizeOpenTarget(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const browserId = typeof raw.browserId === "string" ? raw.browserId.trim() : "";
  if (!["chrome", "edge", "safari"].includes(browserId)) return null;
  const profileId =
    browserId !== "safari" && typeof raw.profileId === "string" &&
      raw.profileId.trim()
      ? raw.profileId.trim()
      : null;
  const workspaceId =
    browserId === "edge" && typeof raw.workspaceId === "string" &&
      raw.workspaceId.trim()
      ? raw.workspaceId.trim()
      : null;
  return {
    browserId,
    ...(profileId ? { profileId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  };
}

function encodeOpenTarget(target) {
  const norm = normalizeOpenTarget(target);
  return norm ? JSON.stringify(norm) : "";
}

function decodeOpenTarget(encoded) {
  if (!encoded) return null;
  try {
    return normalizeOpenTarget(JSON.parse(encoded));
  } catch {
    return null;
  }
}

function sameOpenTarget(a, b) {
  const na = normalizeOpenTarget(a);
  const nb = normalizeOpenTarget(b);
  if (!na && !nb) return true;
  if (!na || !nb) return false;
  return (
    na.browserId === nb.browserId &&
    (na.profileId || "") === (nb.profileId || "") &&
    (na.workspaceId || "") === (nb.workspaceId || "")
  );
}

function fallbackBrowserName(id) {
  if (id === "chrome") return "Google Chrome";
  if (id === "edge") return "Microsoft Edge";
  if (id === "safari") return "Safari";
  return id;
}

function formatOpenTarget(raw) {
  const target = normalizeOpenTarget(raw);
  if (!target) return "System default";
  const browser = state.browsers.find((b) => b.id === target.browserId);
  const browserName = browser?.name || fallbackBrowserName(target.browserId);
  if (
    target.browserId === "safari" || (!target.profileId && !target.workspaceId)
  ) {
    return browserName;
  }
  const profile = browser?.profiles?.find((p) => p.id === target.profileId) ||
    browser?.profiles?.find((p) => p.id === "Default");
  const profileName = profile?.name || target.profileId || "Default";
  if (target.workspaceId) {
    const ws = profile?.workspaces?.find((w) => w.id === target.workspaceId);
    return `${browserName} · ${profileName} · ${ws?.name || target.workspaceId}`;
  }
  return `${browserName} · ${profileName}`;
}

function populateOpenTargetSelect(
  select,
  currentTarget,
  { defaultLabel = "System default" } = {},
) {
  const normalized = normalizeOpenTarget(currentTarget);
  const selectedVal = encodeOpenTarget(normalized);
  const nodes = [];
  const defaultOpt = el("option", "", defaultLabel);
  defaultOpt.value = "";
  nodes.push(defaultOpt);

  const knownValues = new Set([""]);
  for (const browser of state.browsers) {
    const group = el("optgroup");
    group.label = browser.name;
    if (!browser.profiles?.length) {
      const val = encodeOpenTarget({ browserId: browser.id });
      const opt = el("option", "", browser.name);
      opt.value = val;
      knownValues.add(val);
      group.append(opt);
    } else {
      for (const profile of browser.profiles) {
        const pVal = encodeOpenTarget({
          browserId: browser.id,
          profileId: profile.id,
        });
        const pLabel = profile.email
          ? `${profile.name} (${profile.email})`
          : profile.name;
        const pOpt = el("option", "", pLabel);
        pOpt.value = pVal;
        knownValues.add(pVal);
        group.append(pOpt);

        for (const ws of profile.workspaces || []) {
          const wVal = encodeOpenTarget({
            browserId: browser.id,
            profileId: profile.id,
            workspaceId: ws.id,
          });
          const wOpt = el(
            "option",
            "",
            `${profile.name} → ${ws.name} (Workspace)`,
          );
          wOpt.value = wVal;
          knownValues.add(wVal);
          group.append(wOpt);
        }
      }
    }
    nodes.push(group);
  }

  if (normalized && !knownValues.has(selectedVal)) {
    const fallbackOpt = el(
      "option",
      "",
      `${formatOpenTarget(normalized)} (unavailable)`,
    );
    fallbackOpt.value = selectedVal;
    nodes.push(fallbackOpt);
  }

  select.replaceChildren(...nodes);
  select.value = selectedVal;
}

function runTargetedOpen(urls, target, { newWindow = false, label = "" } = {}) {
  openUrlsViaServer(urls, {
    newWindow,
    target,
    targetLabel: label || formatOpenTarget(target),
  }).catch((error) => {
    console.error(error);
    toast(error.message || "Could not open page in target browser");
  });
}

function buildOpenInMenuItems(urls, defaultTarget = null) {
  const normDefault = normalizeOpenTarget(defaultTarget);
  const items = [
    { heading: "Open in" },
    {
      label: "System default",
      glyph: !normDefault ? "✓" : "\u00a0",
      active: !normDefault,
      action: () =>
        runTargetedOpen(urls, null, {
          newWindow: false,
          label: "System default",
        }),
    },
  ];
  for (const browser of state.browsers) {
    items.push("sep", { heading: browser.name });
    if (!browser.profiles?.length) {
      const target = { browserId: browser.id };
      const active = sameOpenTarget(normDefault, target);
      items.push({
        label: browser.name,
        glyph: active ? "✓" : "\u00a0",
        active,
        action: () => runTargetedOpen(urls, target),
      });
      continue;
    }
    for (const profile of browser.profiles) {
      const pTarget = { browserId: browser.id, profileId: profile.id };
      const pActive = sameOpenTarget(normDefault, pTarget);
      items.push({
        label: profile.email ? `${profile.name} (${profile.email})` : profile.name,
        glyph: pActive ? "✓" : "\u00a0",
        active: pActive,
        action: () => runTargetedOpen(urls, pTarget),
      });
      for (const ws of profile.workspaces || []) {
        const wTarget = {
          browserId: browser.id,
          profileId: profile.id,
          workspaceId: ws.id,
        };
        const wActive = sameOpenTarget(normDefault, wTarget);
        items.push({
          label: `${profile.name} → ${ws.name}`,
          glyph: wActive ? "✓" : "\u00a0",
          active: wActive,
          action: () => runTargetedOpen(urls, wTarget),
        });
      }
    }
  }
  return items;
}

let bpActiveBrowserId = "chrome";
let bpDraftRows = [];

function applyBrowsersPayload(result) {
  const list = Array.isArray(result?.browsers) ? result.browsers : [];
  const configured = result?.configuredProfiles &&
      typeof result.configuredProfiles === "object" &&
      !Array.isArray(result.configuredProfiles)
    ? result.configuredProfiles
    : {};
  const configPath = typeof result?.configPath === "string"
    ? result.configPath
    : "";
  const exe = typeof result?.serviceExecutable === "string"
    ? result.serviceExecutable
    : "";
  const nextSnapshot = JSON.stringify({
    browsers: list,
    configuredProfiles: configured,
    configPath,
    serviceExecutable: exe,
  });
  const prevSnapshot = JSON.stringify({
    browsers: state.browsers,
    configuredProfiles: state.configuredProfiles,
    configPath: state.configPath,
    serviceExecutable: state.serviceExecutable,
  });
  state.configuredProfiles = configured;
  state.configPath = configPath;
  state.serviceExecutable = exe;
  if (nextSnapshot !== prevSnapshot) {
    state.browsers = list;
    if (state.data) render();
  }
  return list;
}

function configurableBrowserOptions() {
  const installed = state.browsers.filter((b) => b.id !== "safari");
  if (installed.length) {
    return installed.map((b) => ({ id: b.id, name: b.name }));
  }
  return [
    { id: "chrome", name: "Google Chrome" },
    { id: "edge", name: "Microsoft Edge" },
  ];
}

function defaultManageBrowserId(preferredId = null) {
  const options = configurableBrowserOptions();
  if (preferredId && options.some((o) => o.id === preferredId)) {
    return preferredId;
  }
  const denied = state.browsers.find(
    (b) => b.permissionDenied && options.some((o) => o.id === b.id),
  );
  return denied?.id || options[0]?.id || "chrome";
}

function nextDefaultProfileDir(existingRows) {
  const used = new Set(existingRows.map((r) => r.id.trim()));
  if (!used.has("Default")) return "Default";
  for (let i = 1; i <= 50; i++) {
    const candidate = `Profile ${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return "";
}

function renderBpRows() {
  const container = $("bp-rows");
  $("bp-rows-head").hidden = bpDraftRows.length === 0;
  if (!bpDraftRows.length) {
    const empty = el(
      "p",
      "field-note",
      'No manual profiles configured for this browser. Click "+ Add profile" or import Chrome\'s Local State file below.',
    );
    container.replaceChildren(empty);
    return;
  }
  container.replaceChildren(
    ...bpDraftRows.map((row, idx) => {
      const wrap = el("div", "bp-row");
      const nameInput = el("input");
      nameInput.type = "text";
      nameInput.maxLength = 120;
      nameInput.placeholder = idx === 0 ? "e.g. Personal" : "e.g. Work";
      nameInput.value = row.name;
      nameInput.setAttribute("aria-label", "Display name");
      nameInput.addEventListener("input", () => {
        bpDraftRows[idx].name = nameInput.value;
      });

      const idInput = el("input");
      idInput.type = "text";
      idInput.maxLength = 128;
      idInput.placeholder = idx === 0 ? "Default" : "Profile 1";
      idInput.value = row.id;
      idInput.autocomplete = "off";
      idInput.spellcheck = false;
      idInput.setAttribute("aria-label", "Profile directory");
      idInput.addEventListener("input", () => {
        bpDraftRows[idx].id = idInput.value;
      });

      const emailInput = el("input");
      emailInput.type = "text";
      emailInput.maxLength = 160;
      emailInput.placeholder = "you@example.com";
      emailInput.value = row.email || "";
      emailInput.autocomplete = "off";
      emailInput.spellcheck = false;
      emailInput.setAttribute("aria-label", "Email");
      emailInput.addEventListener("input", () => {
        bpDraftRows[idx].email = emailInput.value;
      });

      const rmBtn = el("button", "bp-remove", "×");
      rmBtn.type = "button";
      rmBtn.title = "Remove profile";
      rmBtn.setAttribute("aria-label", "Remove profile");
      rmBtn.addEventListener("click", () => {
        bpDraftRows.splice(idx, 1);
        renderBpRows();
      });

      wrap.append(nameInput, idInput, emailInput, rmBtn);
      return wrap;
    }),
  );
}

function loadBpDraftForBrowser(browserId) {
  bpActiveBrowserId = browserId;
  const saved = Array.isArray(state.configuredProfiles?.[browserId])
    ? state.configuredProfiles[browserId]
    : [];
  if (saved.length) {
    bpDraftRows = saved.map((p) => ({
      name: p.name || "",
      id: p.id || "",
      email: p.email || "",
    }));
  } else {
    const discovered = state.browsers.find((b) => b.id === browserId);
    if (discovered?.profiles?.length) {
      bpDraftRows = discovered.profiles.map((p) => ({
        name: p.name || "",
        id: p.id || "",
        email: p.email || "",
      }));
    } else {
      bpDraftRows = [{ name: "Default", id: "Default", email: "" }];
    }
  }
  renderBpRows();
}

function syncBpAdvancedSection() {
  $("bp-config-path").textContent = state.configPath || "";
  $("bp-config-path-wrap").hidden = !state.configPath;
  const exe = state.serviceExecutable || "";
  $("bp-exe").textContent = exe;
  $("bp-fda-wrap").hidden = !exe;
  $("bp-fda-status").hidden = true;
  $("bp-fda-status").textContent = "";
}

function syncOpenTargetDialogsAfterRefresh() {
  if ($("workspace-dialog").open) {
    const selected = decodeOpenTarget($("ws-open-target").value);
    populateOpenTargetSelect($("ws-open-target"), selected);
    renderBrowserPermissionNote($("ws-open-target-note"));
  }
  if ($("open-set-dialog").open) {
    const selected = decodeOpenTarget($("open-set-target").value);
    populateOpenTargetSelect($("open-set-target"), selected);
    renderBrowserPermissionNote($("open-set-target-note"));
  }
}

function renderBrowserPermissionNote(noteEl) {
  if (!noteEl) return;
  const denied = state.browsers.filter(
    (b) => b.permissionDenied && !b.profiles?.length,
  );
  if (!denied.length) {
    noteEl.hidden = true;
    noteEl.replaceChildren();
    return;
  }
  const names = denied.map((b) => b.name).join(" / ");
  const btn = el("button", "link-btn", "Configure profiles…");
  btn.type = "button";
  btn.addEventListener("click", () => openBrowserProfilesDialog(denied[0].id));
  noteEl.replaceChildren(
    document.createTextNode(
      `${names} profiles need setup. `,
    ),
    btn,
  );
  noteEl.hidden = false;
}

function openBrowserProfilesDialog(browserId = null) {
  const options = configurableBrowserOptions();
  const select = $("bp-browser-select");
  select.replaceChildren(
    ...options.map((opt) => {
      const optionEl = el("option", "", opt.name);
      optionEl.value = opt.id;
      return optionEl;
    }),
  );
  $("bp-browser-wrap").hidden = options.length <= 1;
  const targetId = defaultManageBrowserId(browserId);
  select.value = targetId;
  $("bp-error").textContent = "";
  $("bp-advanced").open = false;
  syncBpAdvancedSection();
  loadBpDraftForBrowser(targetId);
  showDialog("browser-profiles-dialog");
}

$("bp-browser-select").addEventListener("change", () => {
  $("bp-error").textContent = "";
  loadBpDraftForBrowser($("bp-browser-select").value);
});

$("bp-add-row").addEventListener("click", () => {
  const id = nextDefaultProfileDir(bpDraftRows);
  bpDraftRows.push({
    name: id || "",
    id,
    email: "",
  });
  renderBpRows();
  const rows = $("bp-rows").querySelectorAll("input");
  const lastRowFirstInput = rows[rows.length - 3];
  if (lastRowFirstInput) lastRowFirstInput.focus();
});

$("bp-import-btn").addEventListener("click", () => {
  $("bp-local-state-file").click();
});

$("bp-local-state-file").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  $("bp-error").textContent = "";
  try {
    const parsed = JSON.parse(await file.text());
    const cache = parsed?.profile?.info_cache;
    if (!cache || typeof cache !== "object" || Array.isArray(cache)) {
      throw new Error(
        "That file does not contain Chromium profile.info_cache metadata. Select Chrome or Edge's Local State file.",
      );
    }
    const imported = [];
    for (const [dirName, meta] of Object.entries(cache)) {
      if (
        dirName === "System Profile" ||
        dirName === "Guest Profile" ||
        !dirName ||
        dirName.startsWith("-") ||
        dirName.includes("..") ||
        dirName.includes("/") ||
        dirName.includes("\\") ||
        !meta ||
        typeof meta !== "object"
      ) {
        continue;
      }
      imported.push({
        id: dirName,
        name: typeof meta.name === "string" && meta.name.trim()
          ? meta.name.trim()
          : dirName,
        email: typeof meta.user_name === "string" ? meta.user_name.trim() : "",
      });
    }
    if (!imported.length) {
      throw new Error("No user profiles were found in that Local State file.");
    }
    imported.sort((a, b) => {
      if (a.id === "Default" && b.id !== "Default") return -1;
      if (b.id === "Default" && a.id !== "Default") return 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
        a.id.localeCompare(b.id);
    });
    bpDraftRows = imported;
    renderBpRows();
    toast(
      `Loaded ${imported.length} profile${imported.length === 1 ? "" : "s"} — click Save profiles to apply`,
    );
  } catch (error) {
    console.error(error);
    $("bp-error").textContent = error instanceof SyntaxError
      ? `Not valid JSON: ${error.message}`
      : error.message;
  }
});

$("bp-copy-config").addEventListener("click", async () => {
  if (!state.configPath) return;
  try {
    await navigator.clipboard.writeText(state.configPath);
    toast("Config path copied");
  } catch (error) {
    console.error(error);
    toast("Could not copy config path");
  }
});

$("bp-copy-exe").addEventListener("click", async () => {
  if (!state.serviceExecutable) return;
  try {
    await navigator.clipboard.writeText(state.serviceExecutable);
    toast("Executable path copied");
  } catch (error) {
    console.error(error);
    toast("Could not copy executable path");
  }
});

$("bp-refresh-browsers").addEventListener("click", async () => {
  const btn = $("bp-refresh-browsers");
  btn.disabled = true;
  try {
    const list = await loadBrowsers();
    syncBpAdvancedSection();
    syncOpenTargetDialogsAfterRefresh();
    const targetBrowser = list.find((b) => b.id === bpActiveBrowserId) ||
      list.find((b) => b.permissionDenied);
    if (!targetBrowser || !targetBrowser.permissionDenied || targetBrowser.profiles?.length) {
      loadBpDraftForBrowser(bpActiveBrowserId);
      toast("Browser profiles refreshed");
    } else {
      const status = $("bp-fda-status");
      status.textContent =
        "Still blocked by macOS — add profiles above instead, or restart the service after granting Full Disk Access.";
      status.hidden = false;
    }
  } finally {
    btn.disabled = false;
  }
});

handleForm("browser-profiles-form", "browser-profiles-dialog", "bp-error", async () => {
  const browserId = bpActiveBrowserId;
  const existingSaved = Array.isArray(state.configuredProfiles?.[browserId])
    ? state.configuredProfiles[browserId]
    : [];
  const workspacesById = new Map(
    existingSaved
      .filter((p) => Array.isArray(p.workspaces) && p.workspaces.length)
      .map((p) => [p.id, p.workspaces]),
  );

  const profiles = [];
  for (const row of bpDraftRows) {
    const id = (row.id || "").trim();
    const name = (row.name || "").trim();
    const email = (row.email || "").trim();
    if (!id && !name && !email) continue;
    if (!id) {
      throw new Error(
        `Enter a Profile directory (e.g. Default or Profile 1) for "${name || email}".`,
      );
    }
    const existingWs = browserId === "edge" ? workspacesById.get(id) : null;
    profiles.push({
      id,
      name: name || id,
      ...(email ? { email } : {}),
      ...(existingWs ? { workspaces: existingWs } : {}),
    });
  }

  const result = await apiRequest("/api/browser-profiles", {
    method: "PUT",
    auth: true,
    body: { browserId, profiles },
    fallbackError: "Could not save browser profiles.",
  });
  applyBrowsersPayload(result);
  syncOpenTargetDialogsAfterRefresh();
  toast(profiles.length ? "Browser profiles saved" : "Manual browser profiles cleared");
});

$("ws-manage-profiles").addEventListener("click", () => {
  openBrowserProfilesDialog();
});

$("open-set-manage-profiles").addEventListener("click", () => {
  openBrowserProfilesDialog();
});

async function loadBrowsers() {
  try {
    const result = await apiRequest("/api/browsers", {
      fallbackError: "",
    });
    return applyBrowsersPayload(result);
  } catch (error) {
    console.error("Browser discovery failed:", error);
    return state.browsers;
  }
}

async function openUrlsViaServer(
  urls,
  { newWindow = false, silent = false, target = null, targetLabel = "" } = {},
) {
  if (!state.token) {
    throw new Error("Missing local session token.");
  }
  const normalizedTarget = normalizeOpenTarget(target);
  const response = await fetch("/api/open", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Library-Token": state.token,
    },
    body: JSON.stringify({
      urls,
      newWindow,
      ...(normalizedTarget ? { target: normalizedTarget } : {}),
    }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(payload?.error || `HTTP ${response.status}`);
  }
  const count = Number(payload?.opened) || urls.length;
  const openedInNewWindow = Boolean(payload?.newWindow);
  if (!silent) {
    const destSuffix = targetLabel
      ? ` in ${targetLabel}`
      : openedInNewWindow
      ? " in a new window"
      : "";
    toast(`Opened ${count} ${count === 1 ? "page" : "pages"}${destSuffix}`);
  }
  return { opened: count, newWindow: openedInNewWindow };
}

function openSingleTab(tab, explicitTarget = null) {
  const target = normalizeOpenTarget(
    explicitTarget ?? workspaceById(tab.workspaceId)?.openTarget,
  );
  if (!target) {
    globalThis.open(tab.url, "_blank", "noopener,noreferrer");
    return;
  }
  runTargetedOpen([tab.url], target, {
    newWindow: false,
    label: formatOpenTarget(target),
  });
}

function openUrlsDirectly(urls) {
  let opened = 0;
  for (const url of urls) {
    const win = globalThis.open(url, "_blank", "noopener,noreferrer");
    if (win) opened++;
  }
  if (opened === urls.length) {
    toast(`Opened ${opened} ${opened === 1 ? "page" : "pages"}`);
  } else if (opened > 0) {
    toast(
      `Opened ${opened} of ${urls.length} pages — allow pop-ups for ${location.host} to open all at once`,
    );
  } else {
    toast(
      `Pop-ups blocked — allow pop-ups for ${location.host} to open pages in browser`,
    );
  }
}

function savedExtensionId() {
  try {
    return localStorage.getItem(EXTENSION_KEY) || DEFAULT_EXTENSION_ID;
  } catch (error) {
    console.error(error);
    return DEFAULT_EXTENSION_ID;
  }
}

let pendingOpenSet = null;

async function dispatchOpenSet({ title, urls, newWindow, group }) {
  const id = savedExtensionId();
  const response = await sendExtensionMessage(id, {
    type: "TAB_LIBRARY_OPEN_SET",
    title,
    urls,
    newWindow,
    group,
  });
  if (group && response.grouped === false) {
    toast(
      `Opened ${response.opened} ${response.opened === 1 ? "page" : "pages"} in a new window (tab grouping unavailable)`,
    );
  } else if (group && response.grouped) {
    toast(
      `Opened ${response.opened} ${response.opened === 1 ? "page" : "pages"} in a new tab group`,
    );
  } else {
    toast(`Opened ${response.opened} ${response.opened === 1 ? "page" : "pages"}`);
  }
}

function resolveDefaultTargetForTabs(tabs) {
  const wsIds = [...new Set(tabs.map((t) => t.workspaceId).filter(Boolean))];
  if (wsIds.length === 1) {
    return normalizeOpenTarget(workspaceById(wsIds[0])?.openTarget);
  }
  return normalizeOpenTarget(singleEffectiveWorkspace()?.openTarget);
}

function syncOpenSetControls() {
  const target = decodeOpenTarget($("open-set-target").value);
  const isEdgeWorkspace = Boolean(target?.workspaceId);
  const hasCustomTarget = Boolean(target);
  const hasChromeRuntime = Boolean(globalThis.chrome?.runtime?.sendMessage);
  const groupWrap = $("open-set-group").closest("label");
  groupWrap.hidden = isEdgeWorkspace;
  $("open-set-group-label").textContent = !hasCustomTarget && hasChromeRuntime
    ? "Group tabs in a new window"
    : "Open in a new window";
  $("open-set-note").hidden = hasCustomTarget || hasChromeRuntime;
  if (!hasCustomTarget && !hasChromeRuntime) {
    $("open-set-note").textContent =
      "Native Chrome tab groups require opening TabLibrary in Chrome with the extension connected.";
  }
}

$("open-set-target").addEventListener("change", syncOpenSetControls);

function openUrlsInBrowser(title, tabs, { forceDialog = false } = {}) {
  const openableTabs = tabs.filter((t) => host(t.url).openable);
  const urls = [...new Set(openableTabs.map((t) => t.url))];
  if (!urls.length) {
    toast("No HTTP(S) pages to open");
    return;
  }
  const defaultTarget = resolveDefaultTargetForTabs(openableTabs);
  const capped = urls.slice(0, MAX_OPEN_TABS);
  if (capped.length === 1 && !forceDialog) {
    if (defaultTarget) {
      openSingleTab(openableTabs[0], defaultTarget);
    } else {
      openUrlsDirectly(capped);
    }
    return;
  }
  pendingOpenSet = { title, urls: capped };
  $("open-set-title").textContent = capped.length === 1
    ? "Open page in browser"
    : `Open ${capped.length} pages in browser?`;
  $("open-set-desc").textContent = capped.length === 1
    ? title
    : urls.length > MAX_OPEN_TABS
    ? `Opening the first ${MAX_OPEN_TABS} of ${urls.length} HTTP(S) pages from “${title}”.`
    : `Opening ${capped.length} HTTP(S) pages from “${title}”.`;

  populateOpenTargetSelect($("open-set-target"), defaultTarget);
  $("open-set-target-wrap").hidden = !state.browsers.length && !defaultTarget;
  $("open-set-manage-profiles").hidden = !state.browsers.some((b) =>
    b.id !== "safari"
  );
  renderBrowserPermissionNote($("open-set-target-note"));
  $("open-set-group").checked = capped.length > 1;
  syncOpenSetControls();
  $("open-set-error").textContent = "";
  showDialog("open-set-dialog");
}

handleForm("open-set-form", "open-set-dialog", "open-set-error", async () => {
  if (!pendingOpenSet) return;
  const target = decodeOpenTarget($("open-set-target").value);
  const grouped = $("open-set-group").checked && !target?.workspaceId;
  if (target) {
    await openUrlsViaServer(pendingOpenSet.urls, {
      newWindow: grouped,
      target,
      targetLabel: formatOpenTarget(target),
    });
    return;
  }
  if (globalThis.chrome?.runtime?.sendMessage) {
    try {
      await dispatchOpenSet({
        ...pendingOpenSet,
        newWindow: grouped,
        group: grouped,
      });
      return;
    } catch (error) {
      console.error(error);
      const result = await openUrlsViaServer(pendingOpenSet.urls, {
        newWindow: grouped,
        silent: grouped,
      });
      if (grouped) {
        toast(
          `Opened ${result.opened} pages${
            result.newWindow ? " in a new window" : ""
          } (connect Chrome extension to group tabs)`,
          { label: "Connect…", onClick: () => openConnection() },
        );
      }
      return;
    }
  }
  await openUrlsViaServer(pendingOpenSet.urls, { newWindow: grouped });
});

function openDisplayedPages({ pinnedOnly = false } = {}) {
  const source = state.visibleTabs.length ? state.visibleTabs : state.tabs;
  const tabs = pinnedOnly ? source.filter(isPinnedTab) : source;
  const baseTitle = activeScopeSummary() || currentWorkspace()?.name ||
    "Displayed pages";
  const title = pinnedOnly ? `${baseTitle} · Pinned` : baseTitle;
  openUrlsInBrowser(title, tabs);
}

function openConnection(message = "") {
  $("extension-id").value = savedExtensionId();
  $("connect-error").textContent = message;
  showDialog("connect-dialog");
}

handleForm("connect-form", "connect-dialog", "connect-error", async () => {
  const id = $("extension-id").value.trim();
  const snapshot = await requestChromeTabs(id);
  try {
    localStorage.setItem(EXTENSION_KEY, id);
  } catch (error) {
    console.error(error);
  }
  setTimeout(() => {
    try {
      prepareImport(snapshot);
    } catch (error) {
      report(error);
    }
  });
});

async function saveOpenPages() {
  const id = savedExtensionId();
  if (!id) return openConnection();
  try {
    prepareImport(await requestChromeTabs(id));
  } catch (error) {
    console.error(error);
    openConnection(error.message);
  }
}

function importJsonFile() {
  $("json-file").click();
}

$("json-file").addEventListener("change", async (event) => {
  try {
    const file = event.target.files[0];
    if (file) prepareImport(JSON.parse(await file.text()), { fromFile: true });
  } catch (error) {
    report(
      error instanceof SyntaxError
        ? new Error(`That file is not valid JSON: ${error.message}`)
        : error,
    );
  } finally {
    event.target.value = "";
  }
});
function renderColorSwatches(container, selected, onSelect) {
  const chosen = selected ?? null;
  container.replaceChildren(
    ...WORKSPACE_COLORS.map((color) => {
      const button = el(
        "button",
        color === null ? "color-swatch auto" : "color-swatch",
      );
      button.type = "button";
      button.title = color === null ? "Automatic color" : `Hue ${color}`;
      button.setAttribute(
        "aria-label",
        color === null ? "Automatic color" : `Color ${color}`,
      );
      button.setAttribute("aria-pressed", String(chosen === color));
      if (color !== null) button.style.setProperty("--h", String(color));
      button.addEventListener("click", () => onSelect(color));
      return button;
    }),
  );
}

function renderWorkspaceColors(selected) {
  state.wsColor = selected ?? null;
  renderColorSwatches($("ws-colors"), state.wsColor, renderWorkspaceColors);
}

function renderMergeWorkspaceColors(selected) {
  state.mergeWsColor = selected ?? null;
  renderColorSwatches(
    $("merge-ws-colors"),
    state.mergeWsColor,
    renderMergeWorkspaceColors,
  );
}

let wsHandleTouched = false;

function updateWorkspaceUrlPreview() {
  const handle = $("ws-handle").value.trim().toLowerCase() || "workspace";
  $("ws-url-preview").textContent = `${location.origin}/ws/${handle}`;
}

function openWorkspaceDialog(ws = null) {
  state.editingWorkspace = ws?.id ?? null;
  wsHandleTouched = Boolean(ws);
  $("workspace-dialog-title").textContent = ws
    ? "Edit Library"
    : "New Library";
  $("ws-name").value = ws?.name || "";
  if (ws) {
    $("ws-handle").value = ws.id;
  } else {
    const existingIds = new Set(state.workspaces.map((item) => item.id));
    $("ws-handle").value = slugifyWorkspaceId("workspace", existingIds);
  }
  updateWorkspaceUrlPreview();
  renderWorkspaceColors(ws?.color ?? null);
  const currentOpenTarget = normalizeOpenTarget(ws?.openTarget);
  populateOpenTargetSelect($("ws-open-target"), currentOpenTarget);
  $("ws-open-target-wrap").hidden = !state.browsers.length &&
    !currentOpenTarget;
  $("ws-manage-profiles").hidden = !state.browsers.some((b) =>
    b.id !== "safari"
  );
  renderBrowserPermissionNote($("ws-open-target-note"));
  $("workspace-error").textContent = "";

  const manage = $("ws-manage");
  if (!ws) {
    manage.hidden = true;
  } else {
    manage.hidden = false;
    const isLastLibrary = state.workspaces.length <= 1;
    const isEmpty = !state.allTabs.some((tab) => tab.workspaceId === ws.id);
    const archiveBtn = $("ws-archive-btn");
    archiveBtn.hidden = isEmpty;
    archiveBtn.textContent = "Archive";
    archiveBtn.disabled = isLastLibrary || state.busy;
    archiveBtn.title = isLastLibrary
      ? "Keep at least one library"
      : "Archive library as a preserved snapshot";

    const deleteBtn = $("ws-delete-btn");
    deleteBtn.disabled = isLastLibrary;
    deleteBtn.title = deleteBtn.disabled ? "Keep at least one library" : "";
  }
  showDialog("workspace-dialog");
}

$("ws-name").addEventListener("input", () => {
  if (!state.editingWorkspace && !wsHandleTouched) {
    const existingIds = new Set(state.workspaces.map((item) => item.id));
    $("ws-handle").value = slugifyWorkspaceId(
      $("ws-name").value || "workspace",
      existingIds,
    );
    updateWorkspaceUrlPreview();
  }
});
$("ws-handle").addEventListener("input", () => {
  wsHandleTouched = true;
  const cursor = $("ws-handle").selectionStart;
  const lower = $("ws-handle").value.toLowerCase();
  if ($("ws-handle").value !== lower) {
    $("ws-handle").value = lower;
    if (cursor !== null) $("ws-handle").setSelectionRange(cursor, cursor);
  }
  updateWorkspaceUrlPreview();
});
$("ws-copy-url").addEventListener("click", async () => {
  const handle = $("ws-handle").value.trim().toLowerCase();
  if (!handle) return;
  try {
    await navigator.clipboard.writeText(`${location.origin}/ws/${handle}`);
    toast("Library URL copied");
  } catch {
    toast("Could not copy library URL");
  }
});

handleForm("workspace-form", "workspace-dialog", "workspace-error", async () => {
  const name = $("ws-name").value.trim();
  if (!name) throw new Error("A library name is required.");
  const duplicate = state.workspaces.find((ws) =>
    ws.id !== state.editingWorkspace &&
    ws.name.trim().toLowerCase() === name.toLowerCase()
  );
  if (duplicate) throw new Error("A library with this name already exists.");

  const handle = $("ws-handle").value.trim().toLowerCase();
  if (!WORKSPACE_HANDLE_RE.test(handle)) {
    throw new Error(
      "Handle must use lowercase letters, numbers, and hyphens (e.g. test-ws-1).",
    );
  }
  if (handle === "all") {
    throw new Error('The handle "all" is reserved.');
  }
  const duplicateHandle = state.workspaces.find((ws) =>
    ws.id !== state.editingWorkspace &&
    ws.id.toLowerCase() === handle
  );
  if (duplicateHandle) {
    throw new Error(`Handle "${handle}" is already in use.`);
  }

  const next = structuredClone(state.data);
  let switchToId = null;
  let renamedCurrent = null;
  if (state.editingWorkspace) {
    const oldId = state.editingWorkspace;
    const ws = next.workspaces.find((item) => item.id === oldId);
    if (!ws) throw new Error("Library no longer exists. Reload.");
    ws.name = name;
    if (handle !== oldId) {
      ws.id = handle;
      for (const tab of next.tabs) {
        if (tab.workspaceId === oldId) tab.workspaceId = handle;
      }
      if (state.selectedLibraries.includes(oldId)) renamedCurrent = handle;
    }
    if (state.wsColor === null) delete ws.color;
    else ws.color = state.wsColor;
    const nextOpenTarget = decodeOpenTarget($("ws-open-target").value);
    if (nextOpenTarget) ws.openTarget = nextOpenTarget;
    else delete ws.openTarget;
  } else {
    const created = { id: handle, name, archived: false };
    if (state.wsColor !== null) created.color = state.wsColor;
    const nextOpenTarget = decodeOpenTarget($("ws-open-target").value);
    if (nextOpenTarget) created.openTarget = nextOpenTarget;
    next.workspaces.push(created);
    switchToId = handle;
  }
  const previousEditingId = state.editingWorkspace;
  await save(next, previousEditingId ? "Library updated" : "Library created");
  if (previousEditingId && handle !== previousEditingId) {
    const savedNote = loadWorkspaceOrgNote(previousEditingId);
    if (savedNote) {
      saveWorkspaceOrgNote(handle, savedNote);
      saveWorkspaceOrgNote(previousEditingId, "");
    }
  }
  if (renamedCurrent) {
    setSelectedLibraries(
      state.selectedLibraries.map((id) =>
        id === previousEditingId ? renamedCurrent : id
      ),
    );
  } else if (switchToId) {
    switchWorkspace(switchToId);
  }
});

async function archiveWorkspaceToSnapshot(ws) {
  if (!state.allTabs.some((tab) => tab.workspaceId === ws.id)) {
    throw new Error("Empty libraries cannot be archived. Delete it instead.");
  }
  if (state.busy) throw new Error("A save is already in progress.");
  setBusy(true);
  try {
    const result = await apiRequest(
      `/api/ws/${encodeURIComponent(ws.id)}/archive`,
      {
        method: "POST",
        auth: true,
        body: { version: state.version },
        fallbackError: "Unable to archive library.",
        conflictMessage:
          "The library changed somewhere else. Reload to get the latest version, then try again.",
      },
    );
    applySavedLibrary(
      result,
      `Archived “${ws.name}” to snapshots`,
      { undoable: true },
    );
    if (state.selectedLibraries.includes(ws.id)) {
      setSelectedLibraries(
        state.selectedLibraries.filter((item) => item !== ws.id),
      );
    }
  } finally {
    setBusy(false);
  }
}

$("ws-archive-btn").addEventListener("click", async () => {
  const ws = workspaceById(state.editingWorkspace);
  if (!ws) return;
  $("workspace-error").textContent = "";
  try {
    await archiveWorkspaceToSnapshot(ws);
    $("workspace-dialog").close();
  } catch (error) {
    console.error(error);
    $("workspace-error").textContent = error.message;
  }
});

function updateDeleteWorkspaceButton() {
  const ws = workspaceById(state.deletingWorkspace);
  const submit = $("delete-ws-submit");
  if (!submit) return;
  if (!ws || state.busy) {
    submit.disabled = true;
    return;
  }
  submit.disabled = $("delete-ws-confirm").value.trim() !== ws.name;
}

function openDeleteWorkspaceDialog(ws) {
  const others = state.workspaces.filter((item) => item.id !== ws.id);
  if (others.length === 0) {
    $("workspace-error").textContent = "Keep at least one library.";
    return;
  }
  state.deletingWorkspace = ws.id;
  if ($("workspace-dialog").open) $("workspace-dialog").close();

  const pageCount =
    state.allTabs.filter((tab) => tab.workspaceId === ws.id).length;
  $("delete-ws-title").textContent = `Delete “${ws.name}”?`;
  $("delete-ws-desc").textContent = pageCount > 0
    ? `This library contains ${pageCount} ${pageCount === 1 ? "page" : "pages"}, which will be moved to the library selected below before “${ws.name}” is deleted.`
    : `This empty library (“/ws/${ws.id}”) will be deleted.`;

  const reassignWrap = $("delete-ws-reassign-wrap");
  reassignWrap.hidden = pageCount === 0;
  $("delete-ws-snapshot-note").hidden = pageCount === 0;
  if (pageCount > 0) {
    const destOptions = others.map((item) => el("option", "", item.name));
    destOptions.forEach((opt, i) => opt.value = others[i].id);
    $("delete-ws-reassign").replaceChildren(...destOptions);
    $("delete-ws-reassign").value = others[0].id;
  }

  $("delete-ws-expected").textContent = ws.name;
  $("delete-ws-confirm").value = "";
  $("delete-ws-confirm").placeholder = ws.name;
  $("delete-ws-error").textContent = "";
  updateDeleteWorkspaceButton();
  showDialog("delete-workspace-dialog");
}

$("delete-ws-confirm").addEventListener("input", updateDeleteWorkspaceButton);

$("ws-delete-btn").addEventListener("click", () => {
  const ws = workspaceById(state.editingWorkspace);
  if (ws) openDeleteWorkspaceDialog(ws);
});

handleForm(
  "delete-workspace-form",
  "delete-workspace-dialog",
  "delete-ws-error",
  async () => {
    const ws = workspaceById(state.deletingWorkspace);
    if (!ws) throw new Error("Library no longer exists. Reload.");
    if ($("delete-ws-confirm").value.trim() !== ws.name) {
      throw new Error(`Type “${ws.name}” to confirm deletion.`);
    }
    const next = structuredClone(state.data);
    const remaining = next.workspaces.filter((item) => item.id !== ws.id);
    if (remaining.length === 0) {
      throw new Error("Keep at least one library.");
    }
    const hadPages = next.tabs.some((tab) => tab.workspaceId === ws.id);
    const destId = $("delete-ws-reassign").value || remaining[0].id;
    for (const tab of next.tabs) {
      if (tab.workspaceId === ws.id) tab.workspaceId = destId;
    }
    next.workspaces = remaining;
    await save(
      next,
      `Deleted “${ws.name}”`,
      hadPages
        ? { snapshotLabel: `Before deleting “${ws.name}”`, undoable: true }
        : {},
    );
    state.deletingWorkspace = null;
    if (state.selectedLibraries.includes(ws.id)) {
      setSelectedLibraries(state.selectedLibraries.filter((id) => id !== ws.id));
    }
  },
);

let mergeHandleTouched = false;

function getSelectedMergeWorkspaceIds() {
  const ids = new Set();
  for (
    const input of $("merge-ws-list").querySelectorAll('input[type="checkbox"]')
  ) {
    if (input.checked) ids.add(input.value);
  }
  return ids;
}

function updateMergeUrlPreview() {
  const handle = $("merge-ws-new-handle").value.trim().toLowerCase() ||
    "library";
  $("merge-ws-url-preview").textContent = `${location.origin}/ws/${handle}`;
}

function syncMergeTargetOptions(preferredTarget = null) {
  const selectedIds = getSelectedMergeWorkspaceIds();
  const selectedWorkspaces = state.workspaces.filter((ws) =>
    selectedIds.has(ws.id)
  );
  const pageCounts = new Map();
  for (const tab of state.allTabs) {
    if (selectedIds.has(tab.workspaceId)) {
      pageCounts.set(tab.workspaceId, (pageCounts.get(tab.workspaceId) ?? 0) + 1);
    }
  }

  const prev = preferredTarget ?? $("merge-ws-target").value;
  const options = selectedWorkspaces.map((ws) => {
    const opt = el("option", "", `Keep “${ws.name}” (/ws/${ws.id})`);
    opt.value = ws.id;
    return opt;
  });
  const createOpt = el("option", "", "+ Create a new library name…");
  createOpt.value = NEW_WORKSPACE_OPTION;
  options.push(createOpt);

  const select = $("merge-ws-target");
  select.replaceChildren(...options);
  select.disabled = selectedWorkspaces.length < 2;

  if (prev === NEW_WORKSPACE_OPTION || selectedIds.has(prev)) {
    select.value = prev;
  } else if (selectedWorkspaces.length) {
    const richest = [...selectedWorkspaces].sort((a, b) =>
      (pageCounts.get(b.id) ?? 0) - (pageCounts.get(a.id) ?? 0)
    )[0];
    select.value = richest.id;
  } else {
    select.value = NEW_WORKSPACE_OPTION;
  }
}

function updateMergeDialogState() {
  const selectedIds = getSelectedMergeWorkspaceIds();
  const selected = state.workspaces.filter((ws) => selectedIds.has(ws.id));
  const selectedTabs = state.allTabs.filter((tab) =>
    selectedIds.has(tab.workspaceId)
  );
  const totalPages = selectedTabs.length;
  const seenUrls = new Set();
  let sharedUrls = 0;
  const urlsByWs = new Map();
  for (const tab of selectedTabs) {
    let set = urlsByWs.get(tab.workspaceId);
    if (!set) {
      set = new Set();
      urlsByWs.set(tab.workspaceId, set);
    }
    set.add(tab.url);
  }
  for (const wsUrls of urlsByWs.values()) {
    for (const url of wsUrls) {
      if (seenUrls.has(url)) sharedUrls += 1;
      else seenUrls.add(url);
    }
  }

  $("merge-ws-count").textContent = `${selected.length} selected · ${totalPages} ${
    totalPages === 1 ? "page" : "pages"
  }`;

  const targetVal = $("merge-ws-target").value;
  const isNew = selected.length >= 2 && targetVal === NEW_WORKSPACE_OPTION;
  $("merge-ws-new-wrap").hidden = !isNew;
  $("merge-ws-new-name").required = isNew;
  $("merge-ws-new-handle").required = isNew;

  if (isNew && !mergeHandleTouched) {
    const unmergedIds = new Set(
      state.workspaces.filter((ws) => !selectedIds.has(ws.id)).map((ws) =>
        ws.id
      ),
    );
    $("merge-ws-new-handle").value = slugifyWorkspaceId(
      $("merge-ws-new-name").value.trim() || "merged-library",
      unmergedIds,
    );
  }
  updateMergeUrlPreview();

  const summary = $("merge-ws-summary");
  if (selected.length < 2) {
    summary.textContent = "Select at least two libraries to merge.";
  } else {
    const dupeNote = sharedUrls > 0
      ? ` ${sharedUrls} ${
        sharedUrls === 1 ? "URL appears" : "URLs appear"
      } in multiple selected libraries (all pages kept — use is:dupe afterwards to review).`
      : "";
    if (isNew) {
      const targetName = $("merge-ws-new-name").value.trim() ||
        "your new library";
      summary.textContent =
        `Moves all ${totalPages} ${
          totalPages === 1 ? "page" : "pages"
        } into “${targetName}” and removes the ${selected.length} source libraries.${dupeNote}`;
    } else {
      const destWs = workspaceById(targetVal);
      const removedNames = selected
        .filter((ws) => ws.id !== targetVal)
        .map((ws) => `“${ws.name}”`)
        .join(", ");
      summary.textContent =
        `Moves all ${totalPages} ${
          totalPages === 1 ? "page" : "pages"
        } into “${destWs?.name || targetVal}” and removes ${removedNames}.${dupeNote}`;
    }
  }

  $("merge-ws-submit").disabled = selected.length < 2 || state.busy;
}

function openMergeWorkspacesDialog() {
  if (state.workspaces.length < 2) {
    toast("Create at least two libraries to merge");
    return;
  }
  const initialSelected = new Set(
    state.selectedLibraries.length >= 2
      ? state.selectedLibraries
      : singleEffectiveWorkspace()
      ? [singleEffectiveWorkspace().id]
      : [],
  );
  const pageCounts = new Map();
  for (const tab of state.allTabs) {
    pageCounts.set(tab.workspaceId, (pageCounts.get(tab.workspaceId) ?? 0) + 1);
  }

  $("merge-ws-list").replaceChildren(
    ...state.workspaces.map((ws) => {
      const label = el("label", "merge-ws-row");
      const checkbox = el("input");
      checkbox.type = "checkbox";
      checkbox.value = ws.id;
      checkbox.checked = initialSelected.has(ws.id);
      checkbox.addEventListener("change", () => {
        syncMergeTargetOptions();
        updateMergeDialogState();
      });

      const body = el("span", "merge-ws-row-body");
      body.append(
        workspaceDot(ws),
        el("span", "merge-ws-row-name", ws.name),
        el("span", "merge-ws-row-handle", `/ws/${ws.id}`),
      );

      const count = pageCounts.get(ws.id) ?? 0;
      const pages = el(
        "span",
        "merge-ws-row-pages",
        `${count} ${count === 1 ? "page" : "pages"}`,
      );
      label.append(checkbox, body, pages);
      return label;
    }),
  );

  mergeHandleTouched = false;
  $("merge-ws-new-name").value = "";
  $("merge-ws-new-handle").value = "";
  $("merge-ws-error").textContent = "";
  renderMergeWorkspaceColors(null);
  syncMergeTargetOptions();
  updateMergeDialogState();
  showDialog("merge-workspaces-dialog");
}

$("merge-ws-target").addEventListener("change", () => {
  updateMergeDialogState();
  if ($("merge-ws-target").value === NEW_WORKSPACE_OPTION) {
    $("merge-ws-new-name").focus();
  }
});
$("merge-ws-new-name").addEventListener("input", updateMergeDialogState);
$("merge-ws-new-handle").addEventListener("input", () => {
  mergeHandleTouched = true;
  const cursor = $("merge-ws-new-handle").selectionStart;
  const lower = $("merge-ws-new-handle").value.toLowerCase();
  if ($("merge-ws-new-handle").value !== lower) {
    $("merge-ws-new-handle").value = lower;
    if (cursor !== null) $("merge-ws-new-handle").setSelectionRange(cursor, cursor);
  }
  updateMergeUrlPreview();
});

handleForm(
  "merge-workspaces-form",
  "merge-workspaces-dialog",
  "merge-ws-error",
  async () => {
    const selectedIds = getSelectedMergeWorkspaceIds();
    if (selectedIds.size < 2) {
      throw new Error("Select at least two libraries to merge.");
    }
    const next = structuredClone(state.data);
    const selectedList = next.workspaces.filter((ws) => selectedIds.has(ws.id));
    if (selectedList.length < 2) {
      throw new Error("Selected libraries changed. Reload and try again.");
    }
    const unmerged = next.workspaces.filter((ws) => !selectedIds.has(ws.id));
    const targetVal = $("merge-ws-target").value;

    let destId = "";
    let destName = "";
    if (targetVal === NEW_WORKSPACE_OPTION) {
      const name = $("merge-ws-new-name").value.trim();
      if (!name) throw new Error("A name for the merged library is required.");
      if ([...name].length > 80) {
        throw new Error("Library names can be at most 80 characters.");
      }
      const duplicateName = unmerged.find((ws) =>
        ws.name.trim().toLowerCase() === name.toLowerCase()
      );
      if (duplicateName) {
        throw new Error(
          `A library named “${duplicateName.name}” already exists outside this merge.`,
        );
      }

      const handle = $("merge-ws-new-handle").value.trim().toLowerCase();
      if (!WORKSPACE_HANDLE_RE.test(handle)) {
        throw new Error(
          "Handle must use lowercase letters, numbers, and hyphens (e.g. merged-ws).",
        );
      }
      if (handle === "all") {
        throw new Error('The handle "all" is reserved.');
      }
      const duplicateHandle = unmerged.find((ws) =>
        ws.id.toLowerCase() === handle
      );
      if (duplicateHandle) {
        throw new Error(`Handle “${handle}” is already in use.`);
      }

      const insertAt = next.workspaces.findIndex((ws) =>
        selectedIds.has(ws.id)
      );
      const created = { id: handle, name, archived: false };
      if (state.mergeWsColor !== null) created.color = state.mergeWsColor;
      for (const tab of next.tabs) {
        if (selectedIds.has(tab.workspaceId)) tab.workspaceId = handle;
      }
      next.workspaces = [...unmerged];
      next.workspaces.splice(
        Math.min(Math.max(insertAt, 0), next.workspaces.length),
        0,
        created,
      );
      destId = handle;
      destName = name;
    } else {
      const targetWs = selectedList.find((ws) => ws.id === targetVal);
      if (!targetWs) {
        throw new Error("Choose an existing library or create a new name.");
      }
      for (const tab of next.tabs) {
        if (selectedIds.has(tab.workspaceId)) tab.workspaceId = targetWs.id;
      }
      next.workspaces = next.workspaces.filter((ws) =>
        ws.id === targetWs.id || !selectedIds.has(ws.id)
      );
      destId = targetWs.id;
      destName = targetWs.name;
    }

    const totalPages = next.tabs.filter((tab) =>
      tab.workspaceId === destId
    ).length;
    const mergedOrder = [];
    const seenOrder = new Set();
    for (const srcWs of selectedList) {
      if (!Array.isArray(srcWs.categoryOrder)) continue;
      for (const cat of srcWs.categoryOrder) {
        if (typeof cat === "string" && cat && !seenOrder.has(cat)) {
          seenOrder.add(cat);
          mergedOrder.push(cat);
        }
      }
    }
    if (mergedOrder.length) {
      const destWs = next.workspaces.find((ws) => ws.id === destId);
      if (destWs) destWs.categoryOrder = mergedOrder;
    }
    const sourceNames = selectedList.map((ws) => `“${ws.name}”`).join(" + ");
    await save(
      next,
      `Merged ${selectedList.length} libraries into “${destName}” (${totalPages} ${
        totalPages === 1 ? "page" : "pages"
      })`,
      {
        snapshotLabel: truncateSnapshotLabel(
          `Before merging ${sourceNames} → “${destName}”`,
        ),
        undoable: true,
      },
    );

    if (state.selectedLibraries.some((id) => selectedIds.has(id))) {
      setSelectedLibraries([
        ...new Set(
          state.selectedLibraries.map((id) =>
            selectedIds.has(id) ? destId : id
          ),
        ),
      ]);
    }
  },
);

function downloadFile(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = el("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadJson(payload, filename) {
  downloadFile(
    JSON.stringify(payload, null, 2) + "\n",
    filename,
    "application/json",
  );
}

function exportDisplayedJson() {
  if (!state.data) return report(new Error("The library has not loaded yet."));
  const tabs = state.visibleTabs;
  if (!tabs.length) {
    toast("No displayed pages to export");
    return;
  }
  const filtered = hasSearchFilters();
  if (!filtered && !state.selectedLibraries.length) {
    downloadJson(state.data, "tablibrary-all-workspaces.json");
    toast(`Exported ${tabs.length} ${tabs.length === 1 ? "page" : "pages"} to JSON`);
    return;
  }
  const wsIds = new Set(tabs.map((tab) => tab.workspaceId));
  const groupIds = new Set(
    tabs.map((tab) => tab.groupId).filter((id) => id !== -1),
  );
  const payload = {
    ...state.data,
    workspaces: state.data.workspaces.filter((item) => wsIds.has(item.id)),
    groups: state.data.groups.filter((group) => groupIds.has(group.id)),
    tabs,
  };
  const ws = currentWorkspace();
  const filename = filtered
    ? `${ws ? ws.id : "tablibrary"}-filtered-tabs.json`
    : ws
    ? state.workspaces.length === 1 && ws.id === "default"
      ? "chrome-tabs-categorized.json"
      : `${ws.id}-tabs.json`
    : "tablibrary-selected-tabs.json";
  downloadJson(payload, filename);
  toast(`Exported ${tabs.length} ${tabs.length === 1 ? "page" : "pages"} to JSON`);
}

// Organize workspace with AI + Deterministic Exact-URL Deduplication
const orgState = {
  step: 1,
  workspace: null,
  workspaceTabs: [],
  exactDuplicates: [],
  uniqueTabs: [],
  presetId: "cleanup",
  batches: [],
  batchIndex: 0,
  promptBuild: null,
  plan: null,
  fixPrompt: "",
  stagedPlanId: null,
};

function setOrgStep(step) {
  orgState.step = step;
  for (const num of [1, 2, 3]) {
    $(`org-step-${num}`).hidden = num !== step;
  }
  const staged = Boolean(orgState.stagedPlanId);
  $("org-steps").hidden = staged;
  $("org-back-to-2").hidden = staged;
  for (const pill of $("org-steps").querySelectorAll(".step-pill")) {
    const pillStep = Number(pill.dataset.step);
    pill.setAttribute("aria-selected", String(pillStep === step));
    pill.disabled = pillStep >= step;
  }
}

for (const pill of $("org-steps").querySelectorAll(".step-pill")) {
  pill.addEventListener("click", () => {
    const targetStep = Number(pill.dataset.step);
    if (targetStep < orgState.step) setOrgStep(targetStep);
  });
}

function applyPresetDefaults(presetId) {
  orgState.presetId = presetId;
  const preset = presetById(presetId);
  $("org-prefer-existing").checked = preset.defaults.preferExistingCategories;
  $("org-prefer-existing").disabled = presetId === "dedupe-tag";
  $("org-granularity").value = preset.defaults.granularity;
  $("org-granularity").disabled = presetId === "dedupe-tag";
  $("org-group-searches").disabled = presetId === "dedupe-tag";
  $("org-concise-tags").checked = preset.defaults.conciseTags;
  $("org-semantic-dupes").checked = preset.defaults.detectSemanticDuplicates;
}

function renderOrgPresets() {
  const triageCount = filterTabsForPreset(orgState.uniqueTabs, "triage").length;
  $("org-presets").replaceChildren(
    ...GOAL_PRESETS.map((preset) => {
      const btn = el("button", "preset-card");
      btn.type = "button";
      const label = preset.id === "triage"
        ? `${preset.title} (${triageCount})`
        : preset.title;
      btn.append(el("strong", "", label), el("span", "", preset.description));
      btn.setAttribute("aria-pressed", String(orgState.presetId === preset.id));
      if (preset.id === "triage" && triageCount === 0) {
        btn.disabled = true;
        btn.title = "No pages in Needs Review or Inbox";
      }
      btn.addEventListener("click", () => {
        applyPresetDefaults(preset.id);
        orgState.batchIndex = 0;
        renderOrgPresets();
        refreshOrgStep1();
      });
      return btn;
    }),
  );
}

const ORG_NOTE_PREFIX = "tab-library-org-note:";

function loadWorkspaceOrgNote(wsId) {
  try {
    return localStorage.getItem(`${ORG_NOTE_PREFIX}${wsId}`) || "";
  } catch {
    return "";
  }
}

function saveWorkspaceOrgNote(wsId, value) {
  try {
    const trimmed = value.trim();
    if (trimmed) localStorage.setItem(`${ORG_NOTE_PREFIX}${wsId}`, trimmed);
    else localStorage.removeItem(`${ORG_NOTE_PREFIX}${wsId}`);
  } catch (error) {
    console.error(error);
  }
}

function workspaceGroupNames() {
  const map = new Map();
  for (const group of state.data?.groups || []) {
    if (
      group &&
      Number.isInteger(group.id) &&
      typeof group.title === "string" &&
      group.title.trim()
    ) {
      map.set(group.id, group.title.trim());
    }
  }
  return map;
}

function categoryCountsFor(tabs) {
  const counts = new Map();
  for (const tab of tabs) {
    if (!tab.category || tab.category === REVIEW) continue;
    counts.set(tab.category, (counts.get(tab.category) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, count]) => ({ name, count }));
}

function refreshOrgStep1() {
  const scoped = filterTabsForPreset(orgState.uniqueTabs, orgState.presetId);
  orgState.batches = buildBatches(scoped);
  if (orgState.batchIndex >= orgState.batches.length) {
    orgState.batchIndex = 0;
  }

  const dupCount = orgState.exactDuplicates.length;
  $("org-exact-callout").hidden = dupCount === 0;
  if (dupCount > 0) {
    $("org-exact-count").textContent =
      `${dupCount} exact ${dupCount === 1 ? "duplicate" : "duplicates"} found locally`;
  }

  $("org-batch-wrap").hidden = orgState.batches.length <= 1;
  if (orgState.batches.length > 1) {
    $("org-batch-select").replaceChildren(
      ...orgState.batches.map((batch, idx) => {
        const opt = el(
          "option",
          "",
          `Batch ${idx + 1} of ${orgState.batches.length} (${batch.length} pages)`,
        );
        opt.value = String(idx);
        return opt;
      }),
    );
    $("org-batch-select").value = String(orgState.batchIndex);
  }

  const activeBatch = orgState.batches[orgState.batchIndex] || [];
  $("org-to-step2").disabled = activeBatch.length === 0;

  const stripQuery = $("org-strip-query").checked;
  const sampleTab = activeBatch[0] || orgState.uniqueTabs[0];
  $("org-sample-preview").textContent = sampleTab
    ? JSON.stringify(
      sanitizePage(sampleTab, 0, {
        stripQuery,
        groupNames: workspaceGroupNames(),
      }),
      null,
      2,
    )
    : "(No pages in this selection)";
  $("org-sample-summary").textContent = stripQuery
    ? "Privacy check · Preview sanitized page sent to AI (query params stripped)"
    : "Privacy check · Preview page sent to AI (full path & query included)";
}

function buildStep2Prompt() {
  const activeBatch = orgState.batches[orgState.batchIndex] || [];
  const existingCategories = categoriesFor(orgState.workspaceTabs);
  const existingCategoryCounts = categoryCountsFor(orgState.workspaceTabs);
  const existingTags = [...workspaceTags(orgState.workspaceTabs).entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name]) => name);

  orgState.promptBuild = buildOrganizationPrompt({
    workspaceName: orgState.workspace.name,
    tabs: activeBatch,
    existingCategories,
    existingCategoryCounts,
    existingTags,
    groupNames: workspaceGroupNames(),
    presetId: orgState.presetId,
    options: {
      preferExistingCategories: $("org-prefer-existing").checked,
      granularity: $("org-granularity").value,
      conciseTags: $("org-concise-tags").checked,
      detectSemanticDuplicates: $("org-semantic-dupes").checked,
      flagJunkTabs: $("org-flag-junk").checked,
      stripQuery: $("org-strip-query").checked,
      groupWebSearches: $("org-group-searches").checked,
      customNote: $("org-custom-note").value,
      batchInfo: orgState.batches.length > 1
        ? { current: orgState.batchIndex + 1, total: orgState.batches.length }
        : null,
    },
  });

  const { pageCount, estimatedTokens, prompt } = orgState.promptBuild;
  const dupNote = orgState.exactDuplicates.length
    ? ` · ${orgState.exactDuplicates.length} exact duplicates pre-detected`
    : "";
  $("org-payload-summary").textContent =
    `${pageCount} ${pageCount === 1 ? "page" : "pages"} prepared (~${estimatedTokens.toLocaleString()} tokens)${dupNote}.`;
  $("org-prompt-preview").textContent = prompt;
}

function validateOrgReply() {
  const raw = $("org-reply").value;
  const box = $("org-validate-box");
  const statusNode = $("org-validate-status");
  const fixBtn = $("org-copy-fix");
  if (!raw.trim()) {
    box.hidden = true;
    box.className = "org-validate-box";
    fixBtn.hidden = true;
    orgState.plan = null;
    orgState.fixPrompt = "";
    $("org-to-step3").disabled = true;
    return;
  }

  const tabsById = new Map(orgState.workspaceTabs.map((t) => [t.libraryId, t]));
  const result = parseAndValidatePlan(raw, {
    indexToLibraryId: orgState.promptBuild.indexToLibraryId,
    tabsById,
    exactDuplicates: orgState.exactDuplicates,
    presetId: orgState.presetId,
    existingCategories: categoriesFor(orgState.workspaceTabs),
  });

  box.hidden = false;
  if (result.ok) {
    orgState.plan = result.plan;
    orgState.fixPrompt = "";
    box.className = "org-validate-box ok";
    statusNode.textContent =
      `Ready to review: ${result.plan.updates.length} updates, ${result.plan.removals.length} removals (${result.plan.unchangedCount} unchanged).`;
    fixBtn.hidden = true;
    $("org-to-step3").disabled = false;
  } else {
    orgState.plan = null;
    orgState.fixPrompt = result.fixPrompt;
    box.className = "org-validate-box err";
    statusNode.textContent = result.error;
    fixBtn.hidden = false;
    $("org-to-step3").disabled = true;
  }
}

function renderOrgStep3() {
  const plan = orgState.plan;
  if (!plan) return;
  $("org-error").textContent = "";

  const newCatNote = plan.newCategories.length
    ? ` · ${plan.newCategories.length} new ${
      plan.newCategories.length === 1 ? "category" : "categories"
    }`
    : "";
  $("org-review-summary").textContent =
    `${plan.summary} (${plan.unchangedCount} unchanged${newCatNote})`;

  const hasRemovals = plan.removals.length > 0;
  $("org-removals-section").hidden = !hasRemovals;
  $("org-removals-list").replaceChildren(
    ...plan.removals.map((rem) => {
      const label = el("label", "diff-row");
      const checkbox = el("input");
      checkbox.type = "checkbox";
      checkbox.checked = true;
      checkbox.dataset.libraryId = rem.libraryId;
      checkbox.addEventListener("change", updateOrgApplyButton);

      const body = el("span", "body");
      const top = el("span", "diff-row-top");
      top.append(
        el(
          "span",
          rem.source === "exact" ? "diff-badge exact" : "diff-badge",
          rem.source === "exact"
            ? "Exact duplicate"
            : rem.duplicateOfTab
            ? "AI duplicate"
            : "AI cleanup",
        ),
        el("span", "diff-row-title", rem.tab.title || rem.tab.url),
      );
      const prefix = rem.duplicateOfTab
        ? `Duplicate of “${rem.duplicateOfTab.title || rem.duplicateOfTab.url}”`
        : "Suggested removal";
      const meta = el(
        "span",
        "diff-row-meta",
        `${prefix} · ${rem.reason}`,
      );
      body.append(top, meta);
      label.append(checkbox, body);
      return label;
    }),
  );

  const hasUpdates = plan.updates.length > 0;
  $("org-updates-section").hidden = !hasUpdates;
  $("org-updates-list").replaceChildren(
    ...plan.updates.map((upd) => {
      const label = el("label", "diff-row");
      const checkbox = el("input");
      checkbox.type = "checkbox";
      checkbox.checked = true;
      checkbox.dataset.libraryId = upd.libraryId;
      checkbox.addEventListener("change", updateOrgApplyButton);

      const body = el("span", "body");
      const top = el("span", "diff-row-top");
      top.append(el("span", "diff-row-title", upd.tab.title || upd.tab.url));
      if (upd.isNewCategory) {
        top.append(el("span", "diff-badge new-cat", "New category"));
      }
      const meta = el("span", "diff-row-meta");
      if (upd.categoryChanged) {
        meta.append(
          el("span", "", `${upd.oldCategory} → ${upd.newCategory}`),
        );
      } else {
        meta.append(el("span", "", upd.newCategory));
      }
      if (upd.tagsChanged) {
        const tagText = upd.newTags.length
          ? upd.newTags.map((t) => `#${t}`).join(" ")
          : "(no tags)";
        meta.append(el("span", "", `· ${tagText}`));
      }
      body.append(top, meta);
      label.append(checkbox, body);
      return label;
    }),
  );

  $("org-empty-diff").hidden = hasRemovals || hasUpdates;
  updateOrgApplyButton();
}

function updateOrgApplyButton() {
  const remCount =
    $("org-removals-list").querySelectorAll("input:checked").length;
  const updCount =
    $("org-updates-list").querySelectorAll("input:checked").length;
  const total = remCount + updCount;
  const btn = $("org-apply");
  btn.disabled = total === 0 || state.busy;
  btn.textContent = total
    ? `Apply ${total} ${total === 1 ? "change" : "changes"}`
    : "Apply selected changes";
}

function openOrganizeDialog({ pushHistory = true } = {}) {
  const ws = singleEffectiveWorkspace();
  if (!ws) return toast("Select a single library to organize.");
  if (!state.tabs.length) return toast("This library has no pages yet.");

  orgState.workspace = ws;
  orgState.workspaceTabs = state.allTabs.filter((t) => t.workspaceId === ws.id);
  const { exactDuplicates, uniqueTabs } = detectExactDuplicates(
    orgState.workspaceTabs,
  );
  orgState.exactDuplicates = exactDuplicates;
  orgState.uniqueTabs = uniqueTabs;
  orgState.batchIndex = 0;
  orgState.plan = null;
  orgState.fixPrompt = "";
  orgState.stagedPlanId = null;

  $("org-dialog-title").textContent = `Organize “${ws.name}”`;
  $("org-dialog-sub").textContent =
    `${orgState.workspaceTabs.length} saved pages in this library`;
  $("org-strip-query").checked = true;
  $("org-flag-junk").checked = true;
  $("org-group-searches").checked = false;
  $("org-custom-note").value = loadWorkspaceOrgNote(ws.id);
  $("org-reply").value = "";
  $("org-validate-box").hidden = true;
  $("org-to-step3").disabled = true;
  $("org-error").textContent = "";

  applyPresetDefaults("cleanup");
  renderOrgPresets();
  refreshOrgStep1();
  setOrgStep(1);
  showDialog("organize-dialog");
  syncUrl({ pushHistory });
}

$("org-strip-query").addEventListener("change", refreshOrgStep1);
$("org-custom-note").addEventListener("input", (event) => {
  if (orgState.workspace) {
    saveWorkspaceOrgNote(orgState.workspace.id, event.target.value);
  }
});
$("org-batch-select").addEventListener("change", (event) => {
  orgState.batchIndex = Number(event.target.value) || 0;
  refreshOrgStep1();
});

$("org-jump-exact").addEventListener("click", () => {
  if (!orgState.exactDuplicates.length) return;
  orgState.plan = {
    summary: "Exact URL duplicates detected locally.",
    removals: orgState.exactDuplicates,
    updates: [],
    newCategories: [],
    unchangedCount: orgState.uniqueTabs.length,
    omittedCount: 0,
  };
  renderOrgStep3();
  setOrgStep(3);
});

$("org-to-step2").addEventListener("click", () => {
  buildStep2Prompt();
  $("org-reply").value = "";
  validateOrgReply();
  setOrgStep(2);
});
$("org-back-to-1").addEventListener("click", () => setOrgStep(1));
$("org-back-to-2").addEventListener("click", () => {
  if (!orgState.promptBuild) buildStep2Prompt();
  setOrgStep(2);
});

async function copyText(text, successMsg, errorMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(successMsg);
  } catch (error) {
    console.error(error);
    toast(errorMsg);
  }
}

$("org-copy-prompt").addEventListener("click", async () => {
  if (!orgState.promptBuild) buildStep2Prompt();
  await copyText(
    orgState.promptBuild.prompt,
    "AI prompt copied to clipboard",
    "Could not copy prompt — use Download .txt or preview below",
  );
});

$("org-download-prompt").addEventListener("click", () => {
  if (!orgState.promptBuild) buildStep2Prompt();
  downloadFile(
    orgState.promptBuild.prompt,
    `${orgState.workspace.id}-organize-prompt.txt`,
    "text/plain; charset=utf-8",
  );
});

$("org-paste-reply").addEventListener("click", async () => {
  try {
    const text = await navigator.clipboard.readText();
    $("org-reply").value = text;
    validateOrgReply();
  } catch (error) {
    console.error(error);
    toast("Clipboard read blocked — paste directly into the box");
  }
});

$("org-reply").addEventListener("input", validateOrgReply);
$("org-copy-fix").addEventListener("click", async () => {
  if (!orgState.fixPrompt) return;
  await copyText(
    orgState.fixPrompt,
    "Fix prompt copied — paste it back to your AI",
    "Could not copy fix prompt",
  );
});

$("org-to-step3").addEventListener("click", () => {
  if (!orgState.plan) return;
  renderOrgStep3();
  setOrgStep(3);
});

for (
  const [btnId, listId, checked] of [
    ["org-rem-all", "org-removals-list", true],
    ["org-rem-none", "org-removals-list", false],
    ["org-upd-all", "org-updates-list", true],
    ["org-upd-none", "org-updates-list", false],
  ]
) {
  $(btnId).addEventListener("click", () => {
    for (const input of $(listId).querySelectorAll("input[type=checkbox]")) {
      input.checked = checked;
    }
    updateOrgApplyButton();
  });
}

handleForm("organize-form", "organize-dialog", "org-error", async () => {
  if (!orgState.plan || !orgState.workspace) return;
  const removeIds = [
    ...$("org-removals-list").querySelectorAll("input:checked"),
  ].map((input) => input.dataset.libraryId);
  const selectedUpdateIds = new Set(
    [...$("org-updates-list").querySelectorAll("input:checked")].map((input) =>
      input.dataset.libraryId
    ),
  );
  const updates = orgState.plan.updates.filter((u) =>
    selectedUpdateIds.has(u.libraryId)
  );
  const { nextData, removedCount, updatedCount } = applyOrganizationPlan(
    state.data,
    orgState.workspace.id,
    { removeIds, updates },
  );
  if (!removedCount && !updatedCount) {
    throw new Error("Select at least one change to apply.");
  }
  const parts = [];
  if (updatedCount) parts.push(`${updatedCount} updated`);
  if (removedCount) parts.push(`${removedCount} removed`);
  const stagedId = orgState.stagedPlanId;
  await save(nextData, `Organized ${orgState.workspace.name} (${parts.join(", ")})`, {
    snapshotLabel: `Before AI organize · ${orgState.workspace.name}`,
    undoable: true,
  });
  if (stagedId) {
    orgState.stagedPlanId = null;
    await deleteStagedPlan(stagedId).catch((err) => console.error(err));
    await loadStagedPlans().catch((err) => console.error(err));
  }
});

// Staged MCP organization plan review
function renderStagedPlanBanner() {
  const banner = $("staged-plan-banner");
  const latest = state.stagedPlans[0];
  if (!latest || state.workspaceId === ALL_WORKSPACES) {
    banner.hidden = true;
    return;
  }
  const counts = [];
  if (latest.updatesCount) {
    counts.push(
      `${latest.updatesCount} ${latest.updatesCount === 1 ? "update" : "updates"}`,
    );
  }
  if (latest.removalsCount) {
    counts.push(
      `${latest.removalsCount} ${
        latest.removalsCount === 1 ? "removal" : "removals"
      }`,
    );
  }
  const summarySuffix = counts.length ? ` (${counts.join(", ")})` : "";
  $("staged-plan-message").textContent =
    `Staged MCP plan ready${summarySuffix}: ${latest.summary}`;
  banner.hidden = false;
}

async function loadStagedPlans() {
  const requestedWs = state.workspaceId;
  if (requestedWs === ALL_WORKSPACES) {
    state.stagedPlans = [];
    renderStagedPlanBanner();
    return;
  }
  const response = await fetch(
    `/api/ws/${encodeURIComponent(requestedWs)}/plans`,
  );
  if (!response.ok) return;
  const result = await response.json();
  if (state.workspaceId !== requestedWs) return;
  state.stagedPlans = result.plans || [];
  renderStagedPlanBanner();
}

async function deleteStagedPlan(id, wsId = state.workspaceId) {
  const endpoint = wsId && wsId !== ALL_WORKSPACES
    ? `/api/ws/${encodeURIComponent(wsId)}/plans/${encodeURIComponent(id)}`
    : `/api/staged-plans/${encodeURIComponent(id)}`;
  const response = await fetch(endpoint, {
    method: "DELETE",
    headers: { "X-Library-Token": state.token },
  });
  if (!response.ok && response.status !== 404) {
    const res = await response.json().catch(() => ({}));
    throw new Error(res.error || "Unable to dismiss staged plan.");
  }
}

async function openStagedPlanReview(
  planId,
  workspaceId = null,
  { pushHistory = true } = {},
) {
  const endpoint = workspaceId && workspaceId !== ALL_WORKSPACES
    ? `/api/ws/${encodeURIComponent(workspaceId)}/plans/${
      encodeURIComponent(planId)
    }`
    : `/api/staged-plans/${encodeURIComponent(planId)}`;
  const result = await apiRequest(endpoint, {
    fallbackError: "Staged organization plan not found.",
  });
  const staged = result.plan;
  const ws = workspaceById(staged.workspaceId);
  if (!ws) throw new Error("Library for this staged plan no longer exists.");
  if (state.workspaceId !== ws.id) {
    switchWorkspace(ws.id, { pushHistory: false });
  }

  const wsTabs = state.allTabs.filter((t) => t.workspaceId === ws.id);
  const tabsById = new Map(wsTabs.map((t) => [t.libraryId, t]));
  const existingCats = new Set(categoriesFor(wsTabs));
  const rawPlan = staged.plan || {};

  const removals = [];
  for (const rem of rawPlan.removals || []) {
    const tab = tabsById.get(rem.libraryId);
    if (!tab) continue;
    const duplicateOfTab = rem.duplicateOfLibraryId
      ? tabsById.get(rem.duplicateOfLibraryId) || null
      : null;
    removals.push({
      libraryId: rem.libraryId,
      tab,
      duplicateOfLibraryId: rem.duplicateOfLibraryId || null,
      duplicateOfTab,
      source: rem.source === "exact" ? "exact" : "ai",
      reason: rem.reason || "Duplicate",
    });
  }

  const updates = [];
  const newCatSet = new Set();
  for (const upd of rawPlan.updates || []) {
    const tab = tabsById.get(upd.libraryId);
    if (!tab) continue;
    const oldCategory = tab.category;
    const newCategory = upd.newCategory;
    const isNewCategory = newCategory !== oldCategory &&
      !existingCats.has(newCategory);
    if (isNewCategory) newCatSet.add(newCategory);
    updates.push({
      libraryId: upd.libraryId,
      tab,
      oldCategory,
      newCategory,
      isNewCategory,
      oldTags: Array.isArray(tab.tags) ? tab.tags : [],
      newTags: Array.isArray(upd.newTags) ? upd.newTags : [],
      categoryChanged: newCategory !== oldCategory,
      tagsChanged: upd.tagsChanged !== false,
    });
  }

  orgState.workspace = ws;
  orgState.workspaceTabs = wsTabs;
  orgState.stagedPlanId = staged.id;
  orgState.plan = {
    summary: staged.summary || rawPlan.summary || "Staged MCP organization plan",
    removals,
    updates,
    newCategories: [...newCatSet].sort((a, b) => a.localeCompare(b)),
    unchangedCount: Number(rawPlan.unchangedCount) || 0,
    omittedCount: 0,
  };

  $("org-dialog-title").textContent = `Review AI plan for “${ws.name}”`;
  $("org-dialog-sub").textContent = `Staged via MCP · ${wsTabs.length} pages in library`;
  renderOrgStep3();
  setOrgStep(3);
  showDialog("organize-dialog");
  syncUrl({ pushHistory });
}

$("review-staged-plan").addEventListener("click", () => {
  const latest = state.stagedPlans[0];
  if (latest) openStagedPlanReview(latest.id, state.workspaceId).catch(report);
});

$("dismiss-staged-plan").addEventListener("click", async () => {
  const latest = state.stagedPlans[0];
  if (!latest) return;
  try {
    await deleteStagedPlan(latest.id);
    await loadStagedPlans();
    toast("Staged plan dismissed");
  } catch (error) {
    report(error);
  }
});

// Snapshots & History lifecycle
let restoringArchive = null;
let restoreHandleTouched = false;

function openRestoreLibraryDialog(id, conflict) {
  restoringArchive = { id, conflict };
  restoreHandleTouched = false;
  $("restore-lib-title").textContent = `Restore “${conflict.originalName}”`;
  $("restore-lib-desc").textContent =
    conflict.nameTaken && conflict.handleTaken
      ? `A library named “${conflict.originalName}” (/ws/${conflict.originalHandle}) already exists. Choose a new name and handle to restore into.`
      : conflict.nameTaken
      ? `A library named “${conflict.originalName}” already exists. Choose a new name to restore into.`
      : `The handle “/ws/${conflict.originalHandle}” is already in use. Choose a new handle to restore into.`;
  $("restore-lib-name").value = conflict.suggestedName ||
    `${conflict.originalName} (restored)`;
  $("restore-lib-handle").value = conflict.suggestedHandle || "";
  $("restore-lib-error").textContent = "";
  if ($("history-dialog").open) $("history-dialog").close();
  showDialog("restore-library-dialog");
}

$("restore-lib-name").addEventListener("input", () => {
  if (!restoreHandleTouched && restoringArchive) {
    const existingIds = new Set(state.workspaces.map((item) => item.id));
    $("restore-lib-handle").value = slugifyWorkspaceId(
      $("restore-lib-name").value || "library",
      existingIds,
    );
  }
});
$("restore-lib-handle").addEventListener("input", () => {
  restoreHandleTouched = true;
  const input = $("restore-lib-handle");
  const cursor = input.selectionStart;
  const lower = input.value.toLowerCase();
  if (input.value !== lower) {
    input.value = lower;
    if (cursor !== null) input.setSelectionRange(cursor, cursor);
  }
});

handleForm(
  "restore-library-form",
  "restore-library-dialog",
  "restore-lib-error",
  async () => {
    if (!restoringArchive) return;
    const name = $("restore-lib-name").value.trim();
    if (!name) throw new Error("A library name is required.");
    const handle = $("restore-lib-handle").value.trim().toLowerCase();
    if (!WORKSPACE_HANDLE_RE.test(handle) || handle === "all") {
      throw new Error(
        "Handle must use lowercase letters, numbers, and hyphens (not 'all').",
      );
    }
    await restoreSnapshot(restoringArchive.id, { name, handle });
    restoringArchive = null;
  },
);

async function restoreSnapshot(id, { name = null, handle = null } = {}) {
  if (state.busy) throw new Error("Wait for the current save to finish.");
  setBusy(true);
  try {
    const body = {};
    if (name !== null) body.name = name;
    if (handle !== null) body.handle = handle;
    const result = await apiRequest(`/api/history/${id}/restore`, {
      method: "POST",
      auth: true,
      ...(Object.keys(body).length ? { body } : {}),
      fallbackError: "Unable to restore snapshot.",
    });
    if ($("history-dialog").open) $("history-dialog").close();
    if (result.restoredWorkspace) {
      applySavedLibrary(
        result,
        `Restored “${result.restoredWorkspace.name}”`,
        { undoable: true },
      );
      switchWorkspace(result.restoredWorkspace.id);
    } else {
      applySavedLibrary(result, `Restored snapshot #${id}`, { undoable: true });
    }
  } catch (error) {
    if (
      name === null &&
      handle === null &&
      error.status === 409 &&
      error.body?.code === "LIBRARY_NAME_CONFLICT" &&
      error.body?.conflict
    ) {
      openRestoreLibraryDialog(id, error.body.conflict);
      return;
    }
    throw error;
  } finally {
    setBusy(false);
  }
}

async function deleteSnapshotEntry(id) {
  if (state.busy) throw new Error("Wait for the current save to finish.");
  setBusy(true);
  try {
    await apiRequest(`/api/history/${id}`, {
      method: "DELETE",
      auth: true,
      fallbackError: "Unable to delete snapshot.",
    });
  } finally {
    setBusy(false);
  }
}

function makeHistoryRow(entry) {
  const isArchive = entry.kind === "library-archive";
  const row = el("div", "history-row");
  const meta = el("div", "history-meta");
  const stamp = new Date(entry.savedAt).toLocaleString();
  if (isArchive) {
    const titleWrap = el("div", "history-meta-title");
    if (entry.workspace) titleWrap.append(workspaceDot(entry.workspace));
    titleWrap.append(
      el("strong", "", entry.workspace?.name || entry.label || `Archive #${entry.id}`),
      el("span", "history-badge", "Archived"),
    );
    const handleText = entry.workspace?.id ? `/ws/${entry.workspace.id} · ` : "";
    meta.append(
      titleWrap,
      el(
        "span",
        "",
        `${stamp} · ${handleText}${entry.pages} ${entry.pages === 1 ? "page" : "pages"}`,
      ),
    );
  } else {
    const titleText = entry.label
      ? `${entry.label} (#${entry.id})`
      : `Snapshot #${entry.id}`;
    meta.append(
      el("strong", "", titleText),
      el(
        "span",
        "",
        `${stamp} · ${entry.pages} ${entry.pages === 1 ? "page" : "pages"} · rev ${entry.revision}`,
      ),
    );
  }

  const actions = el("div", "history-actions");
  const restoreBtn = el("button", "button small primary", "Restore");
  restoreBtn.type = "button";
  restoreBtn.dataset.mutation = "";
  restoreBtn.addEventListener("click", async () => {
    $("history-error").textContent = "";
    try {
      await restoreSnapshot(entry.id);
    } catch (error) {
      console.error(error);
      $("history-error").textContent = error.message;
    }
  });

  const downloadBtn = el("a", "button small", "Download");
  downloadBtn.href = `/api/history/${entry.id}/export`;
  downloadBtn.download = isArchive
    ? `tablibrary-archive-${entry.workspace?.id || "library"}-${entry.id}.json`
    : `tablibrary-snapshot-${entry.id}.json`;

  const deleteBtn = el("button", "button small", "Delete");
  deleteBtn.type = "button";
  deleteBtn.dataset.mutation = "";
  let armed = false;
  let armTimer;
  deleteBtn.addEventListener("click", async () => {
    if (state.busy) return;
    if (!armed) {
      armed = true;
      deleteBtn.textContent = "Confirm";
      deleteBtn.classList.add("danger");
      armTimer = setTimeout(() => {
        armed = false;
        deleteBtn.textContent = "Delete";
        deleteBtn.classList.remove("danger");
      }, 3000);
      return;
    }
    clearTimeout(armTimer);
    $("history-error").textContent = "";
    try {
      await deleteSnapshotEntry(entry.id);
      await refreshHistory();
      toast(isArchive ? "Deleted archived library snapshot" : `Deleted snapshot #${entry.id}`);
    } catch (error) {
      console.error(error);
      $("history-error").textContent = error.message;
    }
  });

  actions.append(restoreBtn, downloadBtn, deleteBtn);
  row.append(meta, actions);
  return row;
}

function renderHistoryEntries(entries) {
  if (!entries.length) {
    $("history-list").replaceChildren(
      el(
        "p",
        "history-empty",
        "No snapshots yet. Manual checkpoints, archived libraries, and backups before bulk changes appear here.",
      ),
    );
    return;
  }
  const archived = entries.filter((entry) => entry.kind === "library-archive");
  const full = entries.filter((entry) => entry.kind !== "library-archive");
  const nodes = [];
  if (archived.length) {
    nodes.push(el("h3", "history-section-title", "Archived libraries"));
    nodes.push(...archived.map(makeHistoryRow));
    if (full.length) {
      nodes.push(el("h3", "history-section-title", "Snapshots"));
    }
  }
  nodes.push(...full.map(makeHistoryRow));
  $("history-list").replaceChildren(...nodes);
}

async function refreshHistory() {
  const result = await apiRequest("/api/history", {
    fallbackError: "Unable to load snapshots.",
  });
  renderHistoryEntries(result.entries || []);
}

async function openHistoryDialog({ pushHistory = true } = {}) {
  $("history-label").value = "";
  $("history-error").textContent = "";
  $("history-list").replaceChildren(el("p", "history-empty", "Loading…"));
  showDialog("history-dialog");
  syncUrl({ pushHistory });
  try {
    await refreshHistory();
  } catch (error) {
    console.error(error);
    $("history-error").textContent = error.message;
    $("history-list").replaceChildren();
  }
}

$("history-create-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (state.busy) return;
  $("history-error").textContent = "";
  setBusy(true);
  try {
    const label = $("history-label").value.trim();
    const result = await apiRequest("/api/history", {
      method: "POST",
      auth: true,
      body: { label: label || "Manual snapshot" },
      fallbackError: "Unable to create snapshot.",
    });
    $("history-label").value = "";
    renderHistoryEntries(result.entries || []);
    toast(`Saved snapshot #${result.entry.id}`);
  } catch (error) {
    console.error(error);
    $("history-error").textContent = error.message;
  } finally {
    setBusy(false);
  }
});
$("dismiss-error").addEventListener("click", () => {
  $("error-banner").hidden = true;
});
$("reload-library").addEventListener("click", () => load().catch(report));
for (const button of document.querySelectorAll("[data-close]")) {
  button.addEventListener("click", () => $(button.dataset.close).close());
}
for (const dialog of document.querySelectorAll("dialog")) {
  dialog.addEventListener("close", () => {
    if (
      !handlingPopstate &&
      (dialog.id === "organize-dialog" || dialog.id === "history-dialog")
    ) {
      if (dialog.id === "organize-dialog") orgState.stagedPlanId = null;
      syncUrl({ pushHistory: false });
    }
    if (!document.querySelector("dialog[open]")) focusSearch();
  });
}

try {
  const startupUrl = new URL(location.href);
  const initialRoute = parseRoute(startupUrl.pathname);
  const initialQuery = startupUrl.searchParams.get("q");
  const initialImport = startupUrl.searchParams.get("import");
  const initialExt = startupUrl.searchParams.get("ext");
  const initialAdd = startupUrl.searchParams.get("add");
  const initialAddUrl = startupUrl.searchParams.get("url");
  const initialAddTitle = startupUrl.searchParams.get("title");
  const initialReviewPlan = startupUrl.searchParams.get("reviewPlan");
  let stripped = false;
  for (const key of ["import", "ext", "add", "url", "title", "reviewPlan"]) {
    if (startupUrl.searchParams.has(key)) {
      startupUrl.searchParams.delete(key);
      stripped = true;
    }
  }
  if (stripped) {
    history.replaceState(
      null,
      "",
      startupUrl.pathname + startupUrl.search + startupUrl.hash,
    );
  }
  if (initialQuery) {
    $("q").value = state.query = initialQuery;
  }
  deferStartupUrlSync = Boolean(
    initialRoute.view !== "workspace" || initialReviewPlan,
  );
  $("search-kbd").textContent = `${MOD_KEY}/`;
  $("order-menu-btn").replaceChildren(iconSvg("order"));
  await load();
  if (state.query) {
    if (promoteQueryTokens().libAdded) {
      syncWorkspaceSelection({ pushHistory: false });
    }
  }
  if (hasAnyActiveSearch()) {
    render();
  }
  deferStartupUrlSync = false;
  focusSearch();
  if (initialImport === "chrome") {
    syncUrl({ pushHistory: false });
    const targetId = initialExt && /^[a-p]{32}$/.test(initialExt)
      ? initialExt
      : savedExtensionId();
    if (initialExt && /^[a-p]{32}$/.test(initialExt)) {
      try {
        localStorage.setItem(EXTENSION_KEY, initialExt);
      } catch (error) {
        console.error(error);
      }
    }
    try {
      prepareImport(await requestChromeTabs(targetId));
    } catch (error) {
      console.error(error);
      openConnection(error.message);
    }
  } else if (initialAdd === "1" && initialAddUrl) {
    syncUrl({ pushHistory: false });
    const prefill = { url: initialAddUrl, title: initialAddTitle || "" };
    openEditor(
      findSavedPage(defaultTargetWorkspaceId(), initialAddUrl),
      prefill,
    );
  } else if (initialRoute.view === "history") {
    await openHistoryDialog({ pushHistory: false });
  } else if (initialRoute.view === "organize") {
    openOrganizeDialog({ pushHistory: false });
  } else if (initialRoute.view === "plan" && initialRoute.planId) {
    await openStagedPlanReview(initialRoute.planId, state.workspaceId, {
      pushHistory: false,
    });
  } else if (initialReviewPlan) {
    await openStagedPlanReview(initialReviewPlan, null, {
      pushHistory: false,
    });
  } else {
    syncUrl({ pushHistory: false });
  }
} catch (error) {
  deferStartupUrlSync = false;
  console.error(error);
  $("status").textContent =
    `Could not load the library (${error.message}). Is the server running?`;
}
