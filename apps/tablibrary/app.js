// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import {
  buildUrlCounts,
  formatOperatorValue,
  getOperatorContext,
  hostNameOf,
  matchesStructuredFilters,
  noteMatchSnippet,
  parseStructuredQuery,
  REVIEW_CATEGORY as REVIEW,
  scoreWords,
  splitQueryTokens,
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
  isImportPreselected,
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
import {
  applyMarkdownEdit,
  continueListOnEnter,
  detectLikelySecret,
  formatByteSize,
  formatRelativeNoteTime,
  hasNote,
  MAX_NOTE_BYTES,
  noteByteLength,
  noteDownloadFilename,
  renderSafeMarkdown,
  serializeNoteSave,
  toggleTaskLine,
  wrapUrlPaste,
} from "./notes.js";
import {
  decodeOpenSetting,
  decodeOpenTarget,
  encodeOpenSetting,
  encodeOpenTarget,
  formatOpenTarget,
  formatOpenTargetShort,
  getCategoryOpenSetting,
  groupTabsByResolvedTarget,
  INHERIT_TARGET_VALUE,
  isOpenTargetAvailable,
  mergeWorkspaceCategoryOpenTargets,
  normalizeOpenSetting,
  normalizeOpenTarget,
  openTargetColor,
  openTargetLabelParts,
  resolveCategoryOpenTarget,
  resolveEffectiveOpenTarget,
  resolveLibraryOpenTarget,
  resolvePageOpenTarget,
  sameOpenTarget,
  setCategoryOpenSetting,
  SYSTEM_TARGET_VALUE,
  targetKey,
  transferCategoryOpenTarget,
} from "./open-targets.js";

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
const IS_WINDOWS = /Win/i.test(
  navigator.platform || navigator.userAgent || "",
);
// The OS approval prompt the local service shows.
const PRESENCE_NAME = IS_WINDOWS ? "Windows Hello" : "Touch ID";
const PRESENCE_METHODS = IS_WINDOWS
  ? "Windows Hello"
  : "Touch ID or Apple Watch";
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
  stagedPlans: [],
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

function saveOpenNewWindowPref(value) {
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
    const openIds = openPageIdsSet();
    const loginIds = loginPageIdsSet();
    const secureIds = securePageIdsSet();
    const stateCounts = [
      ["open", state.tabs.filter((t) => openIds.has(t.libraryId)).length],
      ["login", state.tabs.filter((t) => loginIds.has(t.libraryId)).length],
      ["note", state.tabs.filter(hasNote).length],
      ["secure", state.tabs.filter((t) => secureIds.has(t.libraryId)).length],
      ["pinned", state.tabs.filter(isPinnedTab).length],
      [
        "review",
        state.tabs.filter((t) => (t.category || REVIEW) === REVIEW).length,
      ],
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
    return ["-#", "-lib:", "-site:", "-cat:", "-is:", "-note:"].map((
      prefix,
    ) => ({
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
  openSuggest({ forceMenu: !option.keepOpen });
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
  if (!chips.length) {
    return { promoted: false, catAdded: false, libAdded: false };
  }
  let catAdded = false;
  let libAdded = false;
  for (const chip of chips) {
    const res = addFilterToken(chip);
    if (res.catAdded) catAdded = true;
    if (res.libAdded) libAdded = true;
  }
  const nextText = preserveTrailingSpace && remainder
    ? `${remainder} `
    : remainder;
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

function workspacePinnedCategories(ws) {
  if (!Array.isArray(ws?.pinnedCategories)) return [];
  const out = [];
  const seen = new Set();
  for (const name of ws.pinnedCategories) {
    if (typeof name === "string" && name.trim() && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

function isCategoryPinnedInWorkspace(ws, categoryName) {
  if (!ws || !categoryName) return false;
  return workspacePinnedCategories(ws).includes(categoryName);
}

function isPinnedTab(tab) {
  if (!tab?.category) return false;
  return isCategoryPinnedInWorkspace(
    workspaceById(tab.workspaceId),
    tab.category,
  );
}

function pinnedCategoriesByWorkspaceMap() {
  const map = new Map();
  for (const ws of state.workspaces) {
    const pinned = workspacePinnedCategories(ws);
    if (pinned.length) map.set(ws.id, new Set(pinned));
  }
  return map;
}

/**
 * Returns pinned categories in display order.
 * Single library: that library's custom pin order.
 * All/multi-library: ascending library name, then each library's pin order.
 */
function effectivePinnedCategories() {
  const single = singleEffectiveWorkspace();
  if (single) return workspacePinnedCategories(single);
  const sources =
    (state.selectedLibraries.length
      ? state.selectedLibraries.map((id) => workspaceById(id)).filter(Boolean)
      : activeWorkspaces())
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name));
  const combined = [];
  const seen = new Set();
  for (const ws of sources) {
    for (const name of workspacePinnedCategories(ws)) {
      if (!seen.has(name)) {
        seen.add(name);
        combined.push(name);
      }
    }
  }
  return combined;
}

async function togglePinCategory(categoryName, workspaceIds) {
  const ids = [...new Set(workspaceIds.filter(Boolean))];
  if (!categoryName || !ids.length) return;
  const next = structuredClone(state.data);
  const targets = ids
    .map((id) => next.workspaces.find((ws) => ws.id === id))
    .filter(Boolean);
  if (!targets.length) return;
  const unpinning = targets.every((ws) =>
    workspacePinnedCategories(ws).includes(categoryName)
  );
  for (const ws of targets) {
    const cur = workspacePinnedCategories(ws);
    if (unpinning) {
      const filtered = cur.filter((name) => name !== categoryName);
      if (filtered.length) ws.pinnedCategories = filtered;
      else delete ws.pinnedCategories;
    } else if (!cur.includes(categoryName)) {
      ws.pinnedCategories = [...cur, categoryName];
    }
  }
  await save(
    next,
    unpinning ? `Unpinned “${categoryName}”` : `Pinned “${categoryName}”`,
    { skipSnapshot: true },
  );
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

/** Pinned categories lead every category ordering, whatever the sort mode. */
function pinnedFirst(names, pinnedOrder = effectivePinnedCategories()) {
  if (!pinnedOrder.length) return names;
  const rank = new Map();
  pinnedOrder.forEach((name, idx) => {
    if (!rank.has(name)) rank.set(name, idx);
  });
  const pinned = names
    .filter((name) => rank.has(name))
    .sort((a, b) => rank.get(a) - rank.get(b));
  return pinned.length
    ? [...pinned, ...names.filter((name) => !rank.has(name))]
    : names;
}

function orderCategoryNames(
  names,
  countsByName = null,
  mode = state.categorySort,
  explicitOrder = null,
  pinnedOrder = effectivePinnedCategories(),
) {
  return pinnedFirst(
    sortCategoryNames([...new Set(names)], countsByName, mode, explicitOrder),
    pinnedOrder,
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

function renderSuggestTabs(activeMode) {
  const bar = el("div", "suggest-tabs");
  const group = el("div", "suggest-tab-group");
  group.setAttribute("role", "tablist");
  group.setAttribute("aria-label", "Search popup modes");
  const modAria = IS_MAC ? "Meta" : "Control";
  const tabs = [
    [
      "libraries",
      "Libraries",
      `${MOD_KEY};`,
      `${modAria}+;`,
      () => openLibraryPalette(),
    ],
    [
      "filters",
      "Search & Filters",
      `${MOD_KEY}/`,
      `${modAria}+/`,
      () => openFilterPalette(),
    ],
    [
      "commands",
      "Commands",
      `${MOD_KEY}>`,
      `${modAria}+Shift+.`,
      () => openCommandPalette(),
    ],
  ];
  for (const [mode, label, shortcut, ariaKey, onSelect] of tabs) {
    const btn = el("button", "suggest-tab", label);
    btn.type = "button";
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(activeMode === mode));
    btn.setAttribute("aria-keyshortcuts", ariaKey);
    btn.dataset.tip = `${label} · ${shortcut}`;
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      hideIconTip();
      onSelect();
    });
    group.append(btn);
  }
  const escHint = el("span", "suggest-esc-hint", "Esc to close");
  bar.append(group, escHint);
  return bar;
}

function renderSuggest(dupes, { preserveIndex = false } = {}) {
  const hasIsToken = (flag) =>
    state.filterTokens.some(
      (tok) =>
        tok.kind === "is" && !tok.negated &&
        tok.raw.toLowerCase() === `is:${flag}`,
    );
  const chip = (filter, label, n) => {
    const button = el("button", "chip-btn");
    button.type = "button";
    const isCat = filter.startsWith("cat:");
    const catName = isCat ? filter.slice(4) : filter === "review" ? REVIEW : "";
    if (catName) {
      button.append(dot(catName));
    } else if (filter === "open") {
      button.append(el("span", "open-dot"));
    } else if (filter === "login") {
      const ico = iconSvg("key");
      ico.classList.add("ico-login");
      button.append(ico);
    } else if (filter === "note") {
      const ico = iconSvg("note");
      ico.classList.add("ico-note");
      button.append(ico);
    } else if (filter === "secure") {
      const ico = iconSvg("lock");
      ico.classList.add("ico-secure");
      button.append(ico);
    } else {
      button.append(el("span", `glyph ${filter}`));
    }
    button.append(el("span", "label", label), el("span", "count", String(n)));
    const active = catName
      ? state.categories.includes(catName)
      : filter === "pinned"
      ? state.pinnedOnly
      : filter === "dupes"
      ? state.dupesOnly
      : ["open", "login", "note", "secure"].includes(filter)
      ? hasIsToken(filter)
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
      } else if (["open", "login", "note", "secure"].includes(filter)) {
        const rawTok = `is:${filter}`;
        if (active) {
          state.filterTokens = state.filterTokens.filter(
            (tok) =>
              !(tok.kind === "is" && !tok.negated &&
                tok.raw.toLowerCase() === rawTok),
          );
        } else {
          state.filterTokens = [
            ...state.filterTokens,
            {
              id: `is-${filter}-quick`,
              kind: "is",
              negated: false,
              raw: rawTok,
              label: `is: ${filter}`,
              dot: null,
            },
          ];
        }
        syncQueryParam();
      }
      state.selected = 0;
      render();
      syncUrl({ pushHistory: true });
      renderSuggest(buildUrlCounts(state.tabs), { preserveIndex: true });
      $("main").scrollTop = 0;
    });
    return button;
  };
  const openIds = openPageIdsSet();
  const loginIds = loginPageIdsSet();
  const secureIds = securePageIdsSet();
  const count = (filter) =>
    filter === "open"
      ? state.tabs.filter((t) => openIds.has(t.libraryId)).length
      : filter === "login"
      ? state.tabs.filter((t) => loginIds.has(t.libraryId)).length
      : filter === "note"
      ? state.tabs.filter(hasNote).length
      : filter === "secure"
      ? state.tabs.filter((t) => secureIds.has(t.libraryId)).length
      : filter === "pinned"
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
  if (count("open")) quick.push(chip("open", "Open", count("open")));
  if (count("login")) quick.push(chip("login", "Logins", count("login")));
  if (count("note")) quick.push(chip("note", "Notes", count("note")));
  if (count("secure")) {
    quick.push(chip("secure", "Secure notes", count("secure")));
  }
  if (count("pinned")) quick.push(chip("pinned", "Pinned", count("pinned")));
  if (count("review")) {
    quick.push(chip("review", "Needs review", count("review")));
  }
  if (count("dupes")) quick.push(chip("dupes", "Duplicates", count("dupes")));
  $("suggest").replaceChildren(
    renderSuggestTabs("filters"),
    ...group("Quick filters", quick),
    ...group(
      "Categories",
      categories().map((name) =>
        chip(`cat:${name}`, name, count(`cat:${name}`))
      ),
    ),
    ...filterHints(),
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
    el(
      "span",
      "count",
      String(
        activeLibs.reduce((sum, ws) => sum + (libCounts.get(ws.id) || 0), 0),
      ),
    ),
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
      makeLibCmd(
        `Edit “${singleWs.name}”…`,
        iconSvg("edit"),
        () => openWorkspaceDialog(singleWs),
      ),
    );
  }
  if (state.workspaces.length >= 2) {
    cmdList.append(
      makeLibCmd(
        "Merge libraries…",
        iconSvg("merge"),
        () => openMergeWorkspacesDialog(),
      ),
    );
  }
  if (singleWs && state.tabs.length) {
    cmdList.append(
      makeLibCmd(
        `Organize “${singleWs.name}” with AI…`,
        iconSvg("sparkle"),
        () => openOrganizeDialog(),
      ),
    );
  }

  const hint = el(
    "p",
    "suggest-hint",
    `Click to switch · ${MOD_KEY}click to select multiple · “All libraries” selects all`,
  );
  $("suggest").replaceChildren(
    renderSuggestTabs("libraries"),
    ...nodes,
    cmdList,
    hint,
  );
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
    ["is:", "open, login, note, secure, pinned, review, dupe, stale"],
    ["note:", "search page notes (secure notes stay encrypted)"],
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

const OPERATOR_META = {
  lib: {
    title: "Libraries",
    negTitle: "Exclude libraries",
    hint:
      "Tab completes the first library · also works as ws: · prefix with - to exclude",
  },
  tag: {
    title: "Tags",
    negTitle: "Exclude tags",
    hint:
      "Tab completes the first tag · also works as #tag or t: · commas mean any · repeat to require all",
  },
  site: {
    title: "Sites",
    negTitle: "Exclude sites",
    hint:
      "Tab completes the first site · matches subdomains too · prefix with - to exclude",
  },
  cat: {
    title: "Categories",
    negTitle: "Exclude categories",
    hint:
      "Tab completes the first category · multi-word names auto-quote · commas mean any",
  },
  is: {
    title: "States",
    negTitle: "Exclude states",
    hint:
      "Tab completes the first state · pinned, review, dupe, stale, note, or login · prefix with - to exclude",
  },
  note: {
    title: "Search notes",
    negTitle: "Exclude notes containing",
    hint:
      "Type text to search page notes · wrap phrases in quotes · secure notes are not searched",
  },
  negate: {
    title: "Exclude with -",
    negTitle: "Exclude with -",
    hint:
      "Pick a filter prefix to exclude it, or keep typing -word to exclude text",
  },
};

function renderOperatorSuggest(context, options) {
  const list = el("div", "chips");
  for (const option of options) {
    const button = el(
      "button",
      option.opChip ? "chip-btn op-chip" : "chip-btn",
    );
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
  $("suggest").replaceChildren(
    renderSuggestTabs("filters"),
    el("h3", "", heading),
    list,
    hint,
  );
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

function openLibraryPalette() {
  if (isCommandMode()) {
    $("q").value = state.query = preCommandQuery;
    preCommandQuery = "";
    state.suggestMode = "libraries";
    updateSearchPlaceholder();
    renderSearchChips();
  }
  state.suggestIndex = -1;
  openSuggest({ mode: "libraries" });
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
      icon: () => iconSvg("openPinned"),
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
    ...(state.credStatus?.provider !== "external" &&
        state.credStatus?.vaultInitialized
      ? [{
        group: "Tools",
        title: vaultUiState.unlocked ? "Vault lock" : "Vault unlock",
        meta: `${MOD_KEY}⇧L`,
        icon: () => iconSvg(vaultUiState.unlocked ? "lockOpen" : "lock"),
        action: () => toggleVaultLockInApp(),
      }]
      : []),
    {
      group: "Tools",
      title: "Vault & Logins settings…",
      meta: state.credStatus?.provider === "external"
        ? (state.credStatus?.externalManagerName || "Manager")
        : "Local Vault",
      icon: () => iconSvg("link"),
      action: () => openVaultSettingsDialog(),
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
    nextIndex = idx < 0
      ? items.length - 1
      : (idx - 1 + items.length) % items.length;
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
        if (
          isDown
            ? rects[i].top >= cur.bottom - 4
            : rects[i].bottom <= cur.top + 4
        ) {
          candidates.push(i);
        }
      }
      if (!candidates.length) {
        nextIndex = isDown ? 0 : items.length - 1;
      } else {
        const edgeTop = isDown
          ? Math.min(...candidates.map((i) => rects[i].top))
          : Math.max(...candidates.map((i) => rects[i].top));
        const row = candidates.filter((i) =>
          Math.abs(rects[i].top - edgeTop) <= 8
        );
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
  if (state.suggestIndex < 0 || state.suggestIndex >= items.length) {
    return false;
  }
  items[state.suggestIndex].click();
  return true;
}

function renderCommandSuggest(commands) {
  const needle = state.query.trim();
  const nodes = [];
  const startIndex = !commands.length ? -1 : Math.max(
    0,
    Math.min(Math.max(0, state.suggestIndex), commands.length - 1),
  );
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
  $("suggest").replaceChildren(renderSuggestTabs("commands"), ...nodes);
  setSuggestSelection(startIndex, { scroll: false });
}

function focusSearch() {
  $("q").focus();
}

function openSuggest({ forceMenu = false, mode = "filters" } = {}) {
  closeContextMenus();
  hideIconTip();
  if (mode === "libraries") {
    state.suggestMode = "libraries";
    $("suggest").hidden = false;
    renderLibrarySuggest();
    return;
  }
  if (!forceMenu && mode === "commands") {
    state.suggestMode = "commands";
    $("suggest").hidden = false;
    renderCommandSuggest(getCommandMatches(state.query));
    return;
  }
  state.suggestMode = "filters";
  const context = forceMenu ? null : operatorContext();
  const options = context ? operatorSuggestions(context) : [];
  if (state.query.trim() && !options.length && !forceMenu) {
    return closeSuggest();
  }
  $("suggest").hidden = false;
  if (options.length) renderOperatorSuggest(context, options);
  else renderSuggest(buildUrlCounts(state.tabs));
}

function closeSuggest() {
  const wasCommands = isCommandMode();
  $("suggest").hidden = true;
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
  btn.dataset.tip = `Remove filter: ${label}`;
  btn.setAttribute("aria-label", `Remove filter ${label}`);
  if (dotName) btn.append(dot(dotName));
  else if (glyph) btn.append(el("span", `glyph ${glyph}`));
  btn.append(el("span", "label", label), el("span", "chip-x", "×"));
  btn.addEventListener("mousedown", (event) => event.preventDefault());
  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    onRemove();
    if (keepFocus) focusSearch();
    if (!$("suggest").hidden) {
      openSuggest({ forceMenu: true, mode: state.suggestMode });
    }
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
    const allChip = el(
      "button",
      "filter-chip lib-chip lib-all",
      "All libraries",
    );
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

  const libDefaultSlot = $("lib-default-badge");
  if (libDefaultSlot) {
    const singleWs = singleEffectiveWorkspace();
    const libResolved = singleWs ? resolveLibraryOpenTarget(singleWs) : null;
    if (singleWs && (state.browsers.length || libResolved?.target)) {
      libDefaultSlot.replaceChildren(
        makeProfileBadge({
          target: libResolved.target,
          prefix: "Default:",
          onClick: () => openWorkspaceDialog(singleWs, { focusOpensIn: true }),
        }),
      );
      libDefaultSlot.hidden = false;
    } else {
      libDefaultSlot.replaceChildren();
      libDefaultSlot.hidden = true;
    }
  }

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

function displayUrlParts(url, { omitHost = false } = {}) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      const rest = `${
        parsed.pathname === "/" ? "" : parsed.pathname
      }${parsed.search}${parsed.hash}`;
      if (omitHost) return { host: "", rest: rest || "/" };
      return { host: parsed.host.replace(/^www\./, ""), rest };
    }
  } catch {
    // Unparseable URLs display as stored.
  }
  return { host: "", rest: url || "" };
}

function rowIndicator(className, icon, label, onOpen) {
  const button = el("button", `row-ind ${className}`);
  button.type = "button";
  button.dataset.tip = label;
  button.setAttribute("aria-label", label);
  button.append(iconSvg(icon));
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    onOpen();
  });
  return button;
}

function domainGroupHeader(hostName, count, collapsed, onToggle) {
  const li = el("li", "domain-group");
  li.setAttribute("role", "presentation");
  const name = el("span", "domain-name", hostName);
  const countLabel = el("span", "domain-count", `${count} pages`);
  const toggle = el(
    "button",
    collapsed ? "domain-toggle collapsed" : "domain-toggle",
  );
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
    nested = false,
    dupes = null,
    noteTerms = [],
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
  const ws = workspaceById(tab.workspaceId);
  const resolved = resolvePageOpenTarget(tab, ws);
  const defaultTarget = resolved.target;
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
        event.button === 0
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
    openDot.dataset.tip = "Open in a browser tab";
    titleLine.append(openDot);
  }
  titleLine.append(title);
  if (token) titleLine.append(el("span", "id-token", token));
  const meta = el("div", "meta");
  const urlEl = el("span", "page-url");
  const urlParts = displayUrlParts(tab.url, { omitHost: nested });
  if (urlParts.host) {
    const hostSpan = el("span", "u-host");
    hostSpan.append(highlight(urlParts.host, words));
    urlEl.append(hostSpan);
  }
  if (urlParts.rest) urlEl.append(highlight(urlParts.rest, words));
  urlEl.dataset.tip = tab.url || "";
  const chips = el("span", "row-chips");
  const credCount = state.credStatus?.pageCounts?.[tab.libraryId];
  if (credCount?.loginCount > 0) {
    const count = credCount.loginCount;
    const label = count === 1 ? "Login" : `${count} logins`;
    const loginInd = rowIndicator(
      "login-ind",
      "key",
      label,
      () => openPageDetails(tab, { panel: "logins", opener: loginInd }),
    );
    if (count > 1) loginInd.append(el("span", "ind-count", String(count)));
    chips.append(loginInd);
  }
  if (hasNote(tab)) {
    const noteInd = rowIndicator(
      "note-ind",
      "note",
      "Note",
      () => openPageDetails(tab, { panel: "notes", opener: noteInd }),
    );
    chips.append(noteInd);
  }
  if (credCount?.hasSensitiveNote) {
    const secureInd = rowIndicator(
      "secure-ind",
      "lock",
      "Secure note",
      () => openPageDetails(tab, { panel: "secure", opener: secureInd }),
    );
    chips.append(secureInd);
  }
  if (showCategoryPill && tab.category) {
    const catPill = el("button", "cat-pill");
    catPill.type = "button";
    catPill.dataset.tip = `Filter to “${tab.category}”`;
    catPill.append(dot(tab.category), el("span", "", tab.category));
    catPill.addEventListener("click", (event) => {
      event.stopPropagation();
      if (onCategoryClick) onCategoryClick(tab.category);
    });
    chips.append(catPill);
  }
  if (showWorkspacePill) {
    const ws = workspaceById(tab.workspaceId);
    if (ws) {
      const pill = el("span", "ws-pill");
      pill.append(workspaceDot(ws), el("span", "", ws.name));
      chips.append(pill);
    }
  }
  const savedCount = dupes?.get(tab.url) || 0;
  if (savedCount > 1) {
    const dupe = el("span", "flag dupe", `×${savedCount}`);
    dupe.dataset.tip = `Saved ${savedCount} times`;
    chips.append(dupe);
  }
  const tags = tab.tags || [];
  const isStale = tags.some((tag) => tag.toLowerCase() === STALE_TAG);
  if (isStale) chips.append(el("span", "flag stale", STALE_TAG));
  if (words.length || state.tagHits.size) {
    for (const tag of tags) {
      if (isStale && tag.toLowerCase() === STALE_TAG) continue;
      const hit = state.tagHits.has(tag.toLowerCase());
      const chip = el("span", hit ? "tag hit" : "tag", `#${tag}`);
      chip.style.setProperty("--h", String(hue(tag.toLowerCase())));
      chips.append(chip);
    }
  }
  const profileSlot = el("span", "row-profile-slot");
  if (resolved.own) {
    profileSlot.append(
      makeProfileBadge({
        target: defaultTarget,
        onClick: () =>
          openPageDetails(tab, { panel: "page", focusOpensIn: true }),
      }),
    );
  }
  meta.append(urlEl, chips, profileSlot);
  body.append(titleLine, meta);
  const snippet = noteTerms.length
    ? noteMatchSnippet(tab.notesMarkdown, noteTerms)
    : "";
  if (snippet) {
    const noteHit = el("button", "note-hit");
    noteHit.type = "button";
    noteHit.dataset.tip = "Open note";
    noteHit.append(iconSvg("note"), el("span", "note-hit-text"));
    noteHit.lastChild.append(highlight(snippet, noteTerms));
    noteHit.addEventListener("click", (event) => {
      event.stopPropagation();
      openPageDetails(tab, { panel: "notes", opener: noteHit });
    });
    body.append(noteHit);
  }
  const pageBtn = el("button", "row-page-btn");
  pageBtn.type = "button";
  pageBtn.dataset.tip = `Page details · ${MOD_KEY}I`;
  pageBtn.setAttribute("aria-label", `Page details for ${fullTitle}`);
  pageBtn.setAttribute("aria-keyshortcuts", IS_MAC ? "Meta+I" : "Control+I");
  pageBtn.append(iconSvg("pane"));
  pageBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    openPageDetails(tab, {
      panel: defaultPagePanel(tab),
      opener: pageBtn,
    });
  });
  const menuBtn = el("button", "ctx-btn row-menu-btn");
  menuBtn.append(moreVerticalIcon());
  const buildPageMenu = () => {
    const pageActions = [];
    if (info.openable && state.browsers.length) {
      pageActions.push({
        id: "choose",
        label: "Open in…",
        tip: "Open once in another profile",
        glyph: iconSvg("profile"),
        hasDropdown: true,
        action: () =>
          openContextMenu(
            menuBtn,
            buildOpenInMenuItems([tab.url], defaultTarget, {
              heading: "Open once in",
              showSaved: true,
              onBack: () =>
                openContextMenu(menuBtn, buildPageMenu(), {
                  focusSel: '[data-act="choose"]',
                }),
            }),
            { isList: true, focusSel: ".ctx-item" },
          ),
      });
    }
    pageActions.push(
      {
        id: "copy",
        label: "Copy",
        tip: "Copy URL",
        glyph: iconSvg("copy"),
        action: () => copy(tab.url),
      },
      {
        id: "remove",
        label: "Remove",
        tip: "Remove page",
        glyph: iconSvg("trash"),
        danger: true,
        action: () => openRemove(tab),
      },
    );
    const items = [{ actions: pageActions }];
    if (!info.openable) {
      items.push({ dest: { text: "Clicking the name copies the URL." } });
    } else if (
      !isOpenTargetAvailable(
        defaultTarget,
        state.browsers,
        state.browsersLoaded,
      )
    ) {
      const fallbackTarget = resolveEffectiveOpenTarget(
        tab,
        workspaceById(tab.workspaceId),
        state.browsers,
        state.browsersLoaded,
      );
      items.push({
        dest: {
          target: fallbackTarget,
          nodes: [
            "Opens in ",
            ...openTargetLabelNodes(fallbackTarget),
            ` · ${openTargetLabelText(defaultTarget)} unavailable`,
          ],
        },
      });
    } else if (state.browsers.length || defaultTarget || resolved.own) {
      items.push({
        dest: {
          target: defaultTarget,
          nodes: ["Opens in ", ...openTargetLabelNodes(defaultTarget)],
        },
      });
    }
    return items;
  };
  menuBtn.type = "button";
  menuBtn.dataset.tip = `Page actions · ${MOD_KEY}K`;
  menuBtn.setAttribute("aria-haspopup", "menu");
  menuBtn.setAttribute("aria-expanded", "false");
  menuBtn.setAttribute(
    "aria-label",
    `Actions for ${tab.title || tab.url || "page"}`,
  );
  menuBtn.setAttribute("aria-keyshortcuts", IS_MAC ? "Meta+K" : "Control+K");
  bindContextMenuButton(menuBtn, buildPageMenu);
  const rowActions = el("span", "row-actions");
  rowActions.append(pageBtn, menuBtn);
  li.append(lead, body, rowActions);
  li.addEventListener("click", (event) => {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      (event.target instanceof Element &&
        event.target.closest("a, button, input, select, textarea"))
    ) return;
    select(index, false);
    openPageDetails(tab, {
      panel: defaultPagePanel(tab),
      opener: pageBtn,
    });
  });
  li.addEventListener("mousemove", () => {
    if (state.selected !== index) select(index, false);
  });
  return li;
}

async function copy(text, okMessage = "URL copied") {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMessage);
  } catch (error) {
    console.error(error);
    toast("Could not copy to clipboard");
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
  if (!state.tabs.length || isPageOrdering()) {
    controls.hidden = true;
    return;
  }
  controls.hidden = false;
  const pageTarget = pageOrderTarget();
  const pageSorting = usesPageSortControls();
  const label = pageTarget
    ? "Order pages"
    : pageSorting
    ? "Sort pages"
    : "Order categories";
  const button = $("order-menu-btn");
  button.dataset.tip = label;
  button.setAttribute("aria-label", label);
  if (pageTarget) {
    button.removeAttribute("aria-haspopup");
  } else {
    button.setAttribute("aria-haspopup", "menu");
  }
}

function usesPageSortControls() {
  return state.viewMode === "pages" || state.categories.length > 0;
}

function isPageOrdering() {
  return Boolean(
    state.reorderingPageWorkspaceId && state.reorderingPageCategory,
  );
}

function pageOrderTarget() {
  if (
    state.categories.length !== 1 ||
    state.query ||
    state.filterTokens.length ||
    state.pinnedOnly ||
    state.dupesOnly
  ) {
    return null;
  }
  const category = state.categories[0];
  const tabs = state.tabs.filter((tab) => tab.category === category);
  if (tabs.length < 2) return null;
  const workspaceIds = new Set(tabs.map((tab) => tab.workspaceId));
  if (workspaceIds.size !== 1) return null;
  return { workspaceId: tabs[0].workspaceId, category };
}

function resetPageOrderState() {
  if (state.pageOrderPreviousViewMode) {
    state.viewMode = state.pageOrderPreviousViewMode;
  }
  state.reorderingPageWorkspaceId = null;
  state.reorderingPageCategory = "";
  state.reorderingPageIds = [];
  state.pageOrderPreviousViewMode = null;
  dragPageState = null;
}

function pageOrderSavedIds() {
  return state.allTabs
    .filter((tab) =>
      tab.workspaceId === state.reorderingPageWorkspaceId &&
      tab.category === state.reorderingPageCategory
    )
    .map((tab) => tab.libraryId);
}

function renderPageOrderActions() {
  const active = isPageOrdering();
  $("page-order-actions").hidden = !active;
  if (!active) return;
  const saved = pageOrderSavedIds();
  const changed = saved.length !== state.reorderingPageIds.length ||
    saved.some((id, index) => id !== state.reorderingPageIds[index]);
  $("page-order-cancel").disabled = state.busy;
  $("page-order-save").disabled = state.busy || !changed;
}

function buildOrderMenuItems() {
  const isPages = state.viewMode === "pages";
  const usesPageSort = usesPageSortControls();
  const options = usesPageSort
    ? PAGE_SORT_OPTIONS.map(([value, label]) => [
      value,
      value === "category" && !isPages ? "Saved order" : label,
    ])
    : CATEGORY_SORT_OPTIONS;
  const activeKey = usesPageSort ? state.pageSort : state.categorySort;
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
    { heading: usesPageSort ? "Sort pages" : "Order categories" },
    ...options.map(([value, label]) => {
      const active = value === activeKey;
      return {
        label,
        glyph: active ? "✓" : "\u00a0",
        active,
        action: () => {
          if (usesPageSort) state.pageSort = value;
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
  if (singleWs && !state.categories.length && catCount >= 2) {
    items.push("sep", {
      id: "customize-category-order",
      label: "Order categories…",
      glyph: iconSvg("order"),
      disabled: state.busy,
      action: () => openReorderCategoriesDialog(singleWs.id),
    });
  }
  return items;
}

$("order-menu-btn").addEventListener("click", (event) => {
  event.stopPropagation();
  const target = pageOrderTarget();
  if (target) {
    beginPageOrder(target.workspaceId, target.category);
    return;
  }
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
  if (
    isPageOrdering() &&
    (
      state.categories.length !== 1 ||
      state.categories[0] !== state.reorderingPageCategory ||
      state.query ||
      state.filterTokens.length ||
      state.pinnedOnly ||
      state.dupesOnly ||
      !state.tabs.some((tab) =>
        tab.workspaceId === state.reorderingPageWorkspaceId &&
        tab.category === state.reorderingPageCategory
      )
    )
  ) {
    resetPageOrderState();
  }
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
  const noteTerms = [...new Set(query.notes.flat().filter(Boolean))];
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
  const loginPageIds = loginPageIdsSet();
  const securePageIds = securePageIdsSet();
  const openPageIds = openPageIdsSet();
  const pinnedCategoriesByWorkspace = pinnedCategoriesByWorkspaceMap();
  const scored = state.tabs
    .map((tab, order) => ({
      tab,
      order,
      score: matchesStructuredFilters(tab, query, {
          knownTags: known,
          dupes,
          workspaceNames,
          loginPageIds,
          securePageIds,
          openPageIds,
          pinnedCategoriesByWorkspace,
        })
        ? scoreWords(tab, words)
        : 0,
    }))
    .filter((entry) => entry.score > 0);
  const visible = scored.filter((entry) => matchesUiFilters(entry.tab, dupes));
  if (words.length) {
    visible.sort((a, b) => b.score - a.score || a.order - b.order);
  }

  closeContextMenus();
  hideIconTip();
  renderVaultLockButton();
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
  resultsEl.classList.toggle("is-page-ordering", isPageOrdering());
  renderViewControls();
  renderPageOrderActions();

  const showWorkspacePill =
    new Set(visible.map((entry) => entry.tab.workspaceId)).size > 1;
  const nodes = [];
  state.rows = [];
  const add = (list, tab, rowOpts) => {
    const rowEl = row(
      tab,
      words,
      state.rows.length,
      { dupes, noteTerms, ...rowOpts },
    );
    if (isPageOrdering()) decoratePageOrderRow(rowEl, tab);
    list.append(rowEl);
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
  const makeCardActions = (
    header,
    buildItems,
    ariaLabel,
    { badgeEl = null } = {},
  ) => {
    const actions = el("div", "card-actions");
    if (badgeEl) actions.append(badgeEl);
    const menuBtn = el("button", "ctx-btn card-menu-btn");
    menuBtn.append(moreVerticalIcon());
    if (buildItems(menuBtn).length) {
      menuBtn.type = "button";
      menuBtn.dataset.tip = ariaLabel;
      menuBtn.setAttribute("aria-haspopup", "menu");
      menuBtn.setAttribute("aria-expanded", "false");
      menuBtn.setAttribute("aria-label", ariaLabel);
      bindContextMenuButton(menuBtn, () => buildItems(menuBtn));
      actions.append(menuBtn);
    }
    if (actions.childNodes.length) header.append(actions);
  };

  const singleWs = singleEffectiveWorkspace();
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
      const pageRank = isPageOrdering()
        ? new Map(
          state.reorderingPageIds.map((id, index) => [id, index]),
        )
        : null;
      flatEntries.sort((a, b) => {
        if (pageRank) {
          return (pageRank.get(a.tab.libraryId) ?? Number.MAX_SAFE_INTEGER) -
              (pageRank.get(b.tab.libraryId) ?? Number.MAX_SAFE_INTEGER) ||
            a.order - b.order;
        }
        if (state.pageSort === "title-asc") {
          return (a.tab.title || a.tab.url).localeCompare(
            b.tab.title || b.tab.url,
          ) || a.order - b.order;
        }
        if (state.pageSort === "host-asc") {
          return host(a.tab.url).name.localeCompare(host(b.tab.url).name) ||
            (a.tab.title || a.tab.url).localeCompare(
              b.tab.title || b.tab.url,
            ) ||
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
      });
    }
    section.append(header, list);
    nodes.push(section);
  } else {
    const buildCategorySection = (spec, orderedVisible) => {
      const { name, entries, shown, hasFooter } = spec;
      for (const entry of entries) orderedVisible.push(entry.tab);

      const wsIds = [...new Set(entries.map((e) => e.tab.workspaceId))];
      const targetPinWsIds = singleWs ? [singleWs.id] : wsIds;
      const isCardPinned = targetPinWsIds.some((id) =>
        isCategoryPinnedInWorkspace(workspaceById(id), name)
      );
      const allTargetPinned = targetPinWsIds.length > 0 &&
        targetPinWsIds.every((id) =>
          isCategoryPinnedInWorkspace(workspaceById(id), name)
        );

      const section = el("li", isCardPinned ? "card is-pinned" : "card");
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
      if (isCardPinned) {
        const pinBadge = el("span", "cat-pin-badge");
        pinBadge.dataset.tip = "Pinned category";
        pinBadge.setAttribute("aria-label", "Pinned category");
        pinBadge.append(iconSvg("pin"));
        header.append(pinBadge);
      }
      header.append(el("span", "count", String(entries.length)));

      for (
        const item of groupByHost(shown, (entry) => openableHost(entry.tab))
      ) {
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
      const catWsId = singleWs?.id || (wsIds.length === 1 ? wsIds[0] : null);
      const catWs = catWsId ? workspaceById(catWsId) : null;
      const catResolved = catWs ? resolveCategoryOpenTarget(catWs, name) : null;
      const catBadge = catResolved?.own
        ? makeProfileBadge({
          target: catResolved.target,
          onClick: () =>
            openEditCategoryDialog(name, catWsId, { focusOpensIn: true }),
        })
        : null;
      const buildCatMenu = (menuBtn) => {
        const catActions = [];
        const groups = groupTabsByResolvedTarget(openableTabs, workspaceById, {
          maxUrls: MAX_OPEN_TABS,
          browsers: state.browsers,
          browsersLoaded: state.browsersLoaded,
        });
        const uniqueCount = groups.reduce((n, g) => n + g.tabs.length, 0);
        const empty = uniqueCount === 0;
        const openTip = empty ? "No openable pages" : "Open in…";
        catActions.push({
          id: "choose",
          label: "Open in…",
          tip: openTip,
          glyph: iconSvg("openExternal"),
          primary: true,
          hasDropdown: true,
          disabled: empty,
          action: () =>
            openContextMenu(
              menuBtn,
              buildOpenInMenuItems([], null, {
                heading: "Open in",
                showWindowToggle: uniqueCount > 1,
                savedGroupsOption: {
                  groups,
                  onSelect: () => openUrlsInBrowser(name, openableTabs),
                },
                onPick: (pickedTarget) =>
                  openUrlsInBrowser(name, openableTabs, {
                    presetTarget: pickedTarget,
                  }),
                onBack: () =>
                  openContextMenu(menuBtn, buildCatMenu(menuBtn), {
                    focusSel: '[data-act="choose"]',
                  }),
              }),
              { isList: true, focusSel: ".ctx-item" },
            ),
        });
        if (targetPinWsIds.length) {
          catActions.push({
            id: "pin",
            label: allTargetPinned ? "Unpin" : "Pin",
            tip: allTargetPinned ? "Unpin category" : "Pin category",
            glyph: iconSvg("pin"),
            active: allTargetPinned,
            action: () => togglePinCategory(name, targetPinWsIds),
          });
        }
        if (catWsId) {
          catActions.push({
            id: "edit",
            label: "Edit",
            tip: "Edit category",
            glyph: iconSvg("edit"),
            action: () => openEditCategoryDialog(name, catWsId),
          });
        }
        const items = [{ actions: catActions }];
        if (empty) {
          items.push({ dest: { text: "No openable pages." } });
        } else if (groups.length === 1) {
          const only = groups[0];
          const avail = isOpenTargetAvailable(
            only.target,
            state.browsers,
            state.browsersLoaded,
          );
          const count = uniqueCount === 1 ? "1 page" : `${uniqueCount} pages`;
          items.push({
            dest: {
              target: only.target,
              warn: !avail,
              nodes: [
                ...openTargetLabelNodes(only.target),
                avail ? ` · ${count}` : ` not found · ${count}`,
              ],
            },
          });
        } else {
          items.push({ dest: { groups, total: uniqueCount } });
        }
        return items;
      };
      makeCardActions(header, buildCatMenu, `Actions for ${name}`, {
        badgeEl: catBadge,
      });

      section.append(header, list);
      if (hasFooter) {
        const footer = el("div", "card-footer");
        const moreBtn = el("button", "card-more-btn");
        moreBtn.type = "button";
        const hiddenCount = entries.length - PREVIEW_ROWS;
        moreBtn.textContent = `+${hiddenCount} more →`;
        moreBtn.setAttribute(
          "aria-label",
          `Show ${hiddenCount} more ${
            hiddenCount === 1 ? "page" : "pages"
          } in ${name}`,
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
        : [...rawEntries].sort((a, b) => {
          if (state.categories.length) {
            if (state.pageSort === "title-asc") {
              return (a.tab.title || a.tab.url).localeCompare(
                b.tab.title || b.tab.url,
              ) || a.order - b.order;
            }
            if (state.pageSort === "host-asc") {
              return host(a.tab.url).name.localeCompare(host(b.tab.url).name) ||
                (a.tab.title || a.tab.url).localeCompare(
                  b.tab.title || b.tab.url,
                ) ||
                a.order - b.order;
            }
          }
          return a.order - b.order;
        });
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
      : `Nothing matches${
        activeText ? ` “${activeText}”` : ""
      }${scope}. Press Esc to clear.`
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
    const loginPageIds = loginPageIdsSet();
    const securePageIds = securePageIdsSet();
    const openPageIds = openPageIdsSet();
    const pinnedCategoriesByWorkspace = pinnedCategoriesByWorkspaceMap();
    const count = wsTabs.filter((tab) =>
      matchesStructuredFilters(tab, query, {
        knownTags: known,
        dupes,
        workspaceNames,
        loginPageIds,
        securePageIds,
        openPageIds,
        pinnedCategoriesByWorkspace,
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
    button.addEventListener(
      "click",
      () => switchWorkspace(ws.id, { keepQuery: true }),
    );
    chips.append(button);
  }
  const allBtn = el("button", "link-btn", "Show all libraries");
  allBtn.type = "button";
  allBtn.addEventListener(
    "click",
    () => switchWorkspace(ALL_WORKSPACES, { keepQuery: true }),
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
  if (
    !tip ||
    !label ||
    anchor.getAttribute("aria-expanded") === "true"
  ) {
    hideIconTip();
    return;
  }
  tipAnchor = anchor;
  // Modal dialogs render in the top layer, so the tip must live inside the open dialog to stay visible.
  const host = anchor.closest("dialog[open]") || document.body;
  if (tip.parentElement !== host) host.append(tip);
  tip.textContent = label;
  tip.style.setProperty("--tip-left", "0px");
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
  pin: [
    "M5.5 2.5h5",
    "M6.2 2.5v3.7L4.4 8.4a.8.8 0 0 0 .6 1.3h6a.8.8 0 0 0 .6-1.3L9.8 6.2V2.5",
    "M8 9.7v4.1",
  ],
  openPinned: [
    "M3.2 4.5h4.6",
    "M3.8 4.5v3L2.3 9.4a.7.7 0 0 0 .5 1.1h5.4a.7.7 0 0 0 .5-1.1L7.2 7.5v-3",
    "M5.5 10.5v3.3",
    "M10.2 2.2h3.6v3.6",
    "M13.8 2.2 9.4 6.6",
  ],
  edit: ["M11.4 2.6a1.4 1.4 0 0 1 2 2L5.5 12.5 2.5 13.5l1-3Z"],
  page: ["M4 1.5h5l3 3v10H4Z", "M9 1.5v3h3", "M6 8h4", "M6 10.5h4"],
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
  profile: [
    "M8 2.5a2.6 2.6 0 1 1 0 5.2 2.6 2.6 0 1 1 0-5.2Z",
    "M3 13.5c.9-2.6 2.8-3.9 5-3.9s4.1 1.3 5 3.9",
  ],
  copy: [
    "M5.5 5.5h7v8h-7Z",
    "M3.5 10.5v-8h7",
  ],
  note: [
    "M10 2H4a1.2 1.2 0 0 0-1.2 1.2v9.6A1.2 1.2 0 0 0 4 14h8a1.2 1.2 0 0 0 1.2-1.2V5.2L10 2Z",
    "M9.8 2v3.2H13",
    "M5.5 8.5h5",
    "M5.5 11.2h3.2",
  ],
  key: [
    "M5.4 5.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 1 0 0-5.2Z",
    "M8 8h6",
    "M11.6 8v2",
    "M13.6 8v1.5",
  ],
  pane: [
    "M2.2 3.2A1.2 1.2 0 0 1 3.4 2h9.2a1.2 1.2 0 0 1 1.2 1.2v9.6a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2Z",
    "M9.8 2v12",
  ],
  trash: [
    "M2.5 4.5h11",
    "M6 4.5V2.8h4v1.7",
    "M4 4.5l.7 9h6.6l.7-9",
  ],
  caret: ["m5 6.5 3 3 3-3"],
  back: ["M10 3.5 5.5 8l4.5 4.5"],
  warn: [
    "M8 2.4 14 13.2H2Z",
    "M8 6.5v3.2",
    "M8 11.4v.4",
  ],
  check: ["m3.5 8.5 3 3 6-6.5"],
  info: [
    "M8 2a6 6 0 1 0 0 12A6 6 0 1 0 8 2Z",
    "M8 7.4v3.8",
    "M8 4.9v.2",
  ],
  lock: [
    "M3.4 8.2A1.2 1.2 0 0 1 4.6 7h6.8a1.2 1.2 0 0 1 1.2 1.2v4.6a1.2 1.2 0 0 1-1.2 1.2H4.6a1.2 1.2 0 0 1-1.2-1.2Z",
    "M5.5 7V5a2.5 2.5 0 0 1 5 0v2",
  ],
  lockOpen: [
    "M3.4 8.2A1.2 1.2 0 0 1 4.6 7h6.8a1.2 1.2 0 0 1 1.2 1.2v4.6a1.2 1.2 0 0 1-1.2 1.2H4.6a1.2 1.2 0 0 1-1.2-1.2Z",
    "M5.5 7V5a2.5 2.5 0 0 1 4.8-1",
  ],
  moreVertical: [
    "M8 2.4a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 1 0 0-2.4Z",
    "M8 6.8a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 1 0 0-2.4Z",
    "M8 11.2a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 1 0 0-2.4Z",
  ],
  expand: [
    "M5.5 5 2.5 8l3 3",
    "M10.5 5l3 3-3 3",
    "M2.5 8h11",
  ],
  collapse: [
    "M2.5 5 5.5 8l-3 3",
    "M13.5 5l-3 3 3 3",
    "M8 3.5v9",
  ],
};

function iconSvg(name) {
  return svgIcon(ICON_PATHS[name]);
}

function moreVerticalIcon() {
  const svg = iconSvg("moreVertical");
  svg.classList.add("more-v-svg");
  return svg;
}

function makeProfileDot(target) {
  const dotEl = el("span", "profile-dot");
  dotEl.setAttribute("aria-hidden", "true");
  const color = openTargetColor(target);
  if (color) dotEl.style.background = color;
  return dotEl;
}

function makeProfileBadge({ target, prefix = "", onClick }) {
  const available = isOpenTargetAvailable(
    target,
    state.browsers,
    state.browsersLoaded,
  );
  const shortLabel = formatOpenTargetShort(target, state.browsers);
  const fullLabel = formatOpenTarget(target, state.browsers);
  const btn = el("button", available ? "profile-badge" : "profile-badge warn");
  btn.type = "button";
  btn.dataset.tip = available
    ? `${
      prefix ? "Library default: " : "Opens in "
    }${fullLabel} · Click to edit`
    : `${shortLabel} isn't available · Click to edit`;
  btn.setAttribute(
    "aria-label",
    `Opens in ${fullLabel}${
      available ? "" : " (not found)"
    }. Edit where it opens.`,
  );
  btn.append(available ? makeProfileDot(target) : iconSvg("warn"));
  if (prefix) btn.append(el("span", "profile-badge-prefix", prefix));
  btn.append(
    el(
      "span",
      "profile-badge-text",
      available ? shortLabel : `${shortLabel} (not found)`,
    ),
  );
  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    hideIconTip();
    closeContextMenus();
    onClick();
  });
  return btn;
}

function renderOpenChain(container, steps) {
  if (!container) return;
  if (!steps?.length) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  container.hidden = false;
  const nodes = [];
  steps.forEach((step, idx) => {
    if (idx > 0) {
      const arrow = el("span", "open-chain-arrow", "›");
      arrow.setAttribute("aria-hidden", "true");
      nodes.push(arrow);
    }
    const cls = [
      "open-chain-step",
      step.active ? (step.warn ? "warn" : "active") : "",
    ].filter(Boolean).join(" ");
    const pill = el("span", cls);
    if (step.showDot) {
      pill.append(step.warn ? iconSvg("warn") : makeProfileDot(step.target));
    }
    pill.append(document.createTextNode(`${step.label}: ${step.value}`));
    nodes.push(pill);
  });
  container.replaceChildren(...nodes);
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
let ctxBackAction = null;

function closeContextMenus({ returnFocus = false } = {}) {
  ctxBackAction = null;
  hideIconTip();
  const menu = $("ctx-menu");
  if (!menu) return;
  menu.hidden = true;
  menu.classList.remove("is-above", "is-list", "is-compact");
  menu.replaceChildren();
  if (ctxAnchor) {
    const prev = ctxAnchor;
    prev.setAttribute("aria-expanded", "false");
    prev.closest(".row")?.classList.remove("is-menu-open");
    ctxAnchor = null;
    if (returnFocus && prev.isConnected) prev.focus();
  }
}

function bindContextMenuButton(button, buildItems, options = {}) {
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    const items = buildItems();
    if (!items.length) return;
    if (!$("ctx-menu").hidden && ctxAnchor === button) {
      closeContextMenus({ returnFocus: true });
      return;
    }
    openContextMenu(button, items, options);
  });
}

function makeContextAction(item, extraClass = "") {
  const btn = el(
    "button",
    [
      "ctx-act",
      extraClass,
      item.primary ? "primary" : "",
      item.active ? "is-active" : "",
      item.hasDropdown ? "has-dropdown" : "",
      item.danger ? "danger" : "",
    ].filter(Boolean).join(" "),
  );
  btn.type = "button";
  btn.setAttribute("role", "menuitem");
  if (item.id) btn.dataset.act = item.id;
  btn.disabled = Boolean(item.disabled);
  btn.setAttribute("aria-label", item.tip || item.label);
  if (item.hasDropdown) btn.setAttribute("aria-haspopup", "menu");
  if (!item.disabled) btn.dataset.tip = item.tip || item.label;
  if (item.glyph instanceof Node) btn.append(item.glyph.cloneNode(true));
  else if (item.glyph) btn.append(el("span", "", item.glyph));
  btn.append(el("span", "ctx-act-label", item.label));
  if (item.shortcut) {
    btn.append(el("kbd", "ctx-shortcut", item.shortcut));
  }
  if (item.hasDropdown) {
    const chev = iconSvg("caret");
    chev.classList.add("ctx-act-caret");
    btn.append(chev);
  }
  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    if (!item.hasDropdown) closeContextMenus();
    item.action();
  });
  return btn;
}

function openTargetLabelNodes(target) {
  const { profile, browser } = openTargetLabelParts(target, state.browsers);
  return profile
    ? [el("b", "", profile), ` ${browser}`]
    : [el("b", "", browser)];
}

function openTargetLabelText(target) {
  const { profile, browser } = openTargetLabelParts(target, state.browsers);
  return profile ? `${profile} ${browser}` : browser;
}

function renderContextDest(dest) {
  const wrap = el("div", dest.warn ? "ctx-dest warn" : "ctx-dest");
  if (dest.groups) {
    const inner = el("div");
    inner.append(
      el("div", "", `${dest.total} pages open in their saved profiles:`),
    );
    const chips = el("div", "ctx-dest-chips");
    for (const group of dest.groups) {
      const avail = isOpenTargetAvailable(
        group.target,
        state.browsers,
        state.browsersLoaded,
      );
      const chip = el("span", "ctx-dest-chip");
      chip.append(
        avail ? makeProfileDot(group.target) : iconSvg("warn"),
        document.createTextNode(
          `${group.tabs.length} ${
            formatOpenTargetShort(group.target, state.browsers)
          }${avail ? "" : " (not found)"}`,
        ),
      );
      chips.append(chip);
    }
    inner.append(chips);
    wrap.append(inner);
    return wrap;
  }
  if (dest.warn) {
    wrap.append(iconSvg("warn"));
  } else if ("target" in dest) {
    wrap.append(makeProfileDot(dest.target));
  }
  if (dest.nodes) {
    const span = el("span");
    for (const part of dest.nodes) {
      span.append(part instanceof Node ? part : document.createTextNode(part));
    }
    wrap.append(span);
  } else if (dest.text) {
    wrap.append(el("span", "", dest.text));
  }
  return wrap;
}

function openContextMenu(
  anchor,
  items,
  {
    align = "right",
    isList = false,
    isCompact = false,
    focusSel = null,
  } = {},
) {
  const menu = $("ctx-menu");
  if (!menu || !items.length) return;
  closeContextMenus();
  hideIconTip();
  closeSuggest();
  ctxAnchor = anchor;
  anchor.setAttribute("aria-expanded", "true");
  anchor.closest(".row")?.classList.add("is-menu-open");
  menu.classList.toggle("is-list", Boolean(isList));
  menu.classList.toggle("is-compact", Boolean(isCompact));

  const scroll = el("div", "ctx-scroll");
  for (const item of items) {
    if (item === "sep") {
      const sep = el("div", "menu-sep");
      sep.setAttribute("role", "separator");
      scroll.append(sep);
      continue;
    }
    if (item.subHead) {
      const head = el("div", "ctx-sub-head");
      if (item.onBack) {
        ctxBackAction = item.onBack;
        const back = el("button", "ctx-back");
        back.type = "button";
        back.dataset.act = "back";
        back.dataset.tip = "Back";
        back.setAttribute("aria-label", "Back");
        back.append(iconSvg("back"));
        back.addEventListener("click", (event) => {
          event.stopPropagation();
          item.onBack();
        });
        head.append(back);
      }
      const title = el("span", "", item.subHead);
      if (!item.onBack) title.style.padding = "4px 7px";
      head.append(title);
      scroll.append(head);
      continue;
    }
    if (item.windowToggle) {
      const wrap = el("label", "ctx-toggle");
      const input = el("input");
      input.type = "checkbox";
      input.checked = state.openInNewWindow;
      input.addEventListener("change", () => {
        saveOpenNewWindowPref(input.checked);
      });
      wrap.addEventListener("click", (event) => event.stopPropagation());
      const labelText = globalThis.chrome?.runtime?.sendMessage
        ? "Group tabs in a new window"
        : "Open in a new window";
      wrap.append(input, el("span", "", labelText));
      scroll.append(wrap);
      continue;
    }
    if (item.subWarn) {
      const warn = el("div", "ctx-sub-warn");
      warn.append(iconSvg("warn"), el("span", "", item.subWarn));
      scroll.append(warn);
      continue;
    }
    if (item.actions) {
      const row = el("div", "ctx-actions");
      for (const action of item.actions) {
        row.append(makeContextAction(action));
      }
      scroll.append(row);
      continue;
    }
    if (item.dest) {
      scroll.append(renderContextDest(item.dest));
      continue;
    }
    if (item.footer) {
      const foot = el("div", "ctx-foot");
      foot.append(el("span", "", item.footer.text));
      if (item.footer.linkLabel) {
        const link = el("button", "link-btn", item.footer.linkLabel);
        link.type = "button";
        link.addEventListener("click", (event) => {
          event.stopPropagation();
          closeContextMenus();
          item.footer.action();
        });
        foot.append(link);
      }
      scroll.append(foot);
      continue;
    }
    if (item.heading) {
      const heading = el("div", "ctx-heading", item.heading);
      heading.setAttribute("role", "presentation");
      scroll.append(heading);
      continue;
    }
    const className = [
      "ctx-item",
      item.danger ? "danger" : "",
      item.active ? "is-active" : "",
      item.workspace ? "ctx-ws" : "",
    ].filter(Boolean).join(" ");
    const btn = el("button", className);
    btn.type = "button";
    btn.setAttribute("role", "menuitem");
    if (item.id) btn.dataset.act = item.id;
    btn.disabled = Boolean(item.disabled);
    if (item.active) btn.setAttribute("aria-checked", "true");
    if (item.dot !== undefined) {
      btn.append(makeProfileDot(item.dot));
    } else if (item.glyph) {
      const glyphWrap = el("span", "ctx-glyph");
      if (item.glyph instanceof Node) {
        glyphWrap.append(item.glyph.cloneNode(true));
      } else glyphWrap.textContent = item.glyph;
      btn.append(glyphWrap);
    }
    if (item.detail) {
      const two = el("span", "ctx-two");
      two.append(
        el("span", "", item.label),
        el("span", "ctx-detail", item.detail),
      );
      btn.append(two);
    } else {
      btn.append(el("span", "ctx-label", item.label));
    }
    if (item.savedBadge) {
      const saved = el("span", "ctx-saved-badge");
      saved.append(iconSvg("check"), document.createTextNode("Saved"));
      btn.append(saved);
    }
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      closeContextMenus();
      item.action();
    });
    scroll.append(btn);
  }
  menu.replaceChildren(scroll);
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
  const flipAbove = anchorRect.bottom + 4 + menuRect.height >
      globalThis.innerHeight - 8 &&
    anchorRect.top - menuRect.height - 4 >= 8;
  const top = flipAbove
    ? Math.max(8, anchorRect.top - menuRect.height - 4)
    : Math.max(
      8,
      Math.min(
        anchorRect.bottom + 4,
        globalThis.innerHeight - menuRect.height - 8,
      ),
    );
  menu.classList.toggle("is-above", flipAbove);
  menu.style.setProperty("--ctx-left", `${left}px`);
  menu.style.setProperty("--ctx-top", `${top}px`);
  const focusTarget = (focusSel && menu.querySelector(focusSel)) ||
    menu.querySelector("button:not([disabled])");
  focusTarget?.focus();
}

function buildStatusMenuItems() {
  const openable = state.visibleTabs.filter((tab) => host(tab.url).openable);
  const pinned = openable.filter(isPinnedTab);
  const items = [];
  if (openable.length) {
    items.push({
      label: "Open all",
      glyph: iconSvg("openExternal"),
      action: () => openDisplayedPages({ pinnedOnly: false }),
    });
  }
  if (pinned.length && pinned.length < openable.length) {
    items.push({
      label: "Open pinned",
      glyph: iconSvg("openPinned"),
      action: () => openDisplayedPages({ pinnedOnly: true }),
    });
  }
  if (state.visibleTabs.length) {
    items.push({
      label: "Export JSON",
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
        glyph: iconSvg("edit"),
        action: () => openEditCategoryDialog(cat, catWsId),
      });
    }
  }
  return items;
}

function renderStatusActions() {
  if (isPageOrdering()) {
    $("status-actions").replaceChildren();
    $("status-actions").hidden = true;
    $("status-menu-btn").hidden = true;
    return;
  }
  const openable = state.visibleTabs.filter((tab) => host(tab.url).openable);
  const items = buildStatusMenuItems();
  const nodes = [];
  if (openable.length) {
    const groups = groupTabsByResolvedTarget(openable, workspaceById, {
      maxUrls: MAX_OPEN_TABS,
      browsers: state.browsers,
      browsersLoaded: state.browsersLoaded,
    });
    const uniqueCount = groups.reduce((n, g) => n + g.tabs.length, 0);
    const openBtn = el("button", "status-open-btn");
    openBtn.type = "button";
    openBtn.dataset.tip = "Open in…";
    openBtn.setAttribute("aria-label", "Open in…");
    openBtn.setAttribute("aria-haspopup", "menu");
    openBtn.setAttribute("aria-expanded", "false");
    const caretSvg = iconSvg("caret");
    caretSvg.classList.add("status-open-caret");
    openBtn.append(iconSvg("openExternal"), caretSvg);
    openBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      if (!$("ctx-menu").hidden && ctxAnchor === openBtn) {
        closeContextMenus({ returnFocus: true });
        return;
      }
      const ws = currentWorkspace();
      const title = hasSearchFilters()
        ? "displayed results"
        : ws
        ? ws.name
        : "All libraries";
      openContextMenu(
        openBtn,
        buildOpenInMenuItems([], null, {
          heading: "Open in",
          showWindowToggle: uniqueCount > 1,
          savedGroupsOption: {
            groups,
            onSelect: () => openDisplayedPages({ pinnedOnly: false }),
          },
          onPick: (pickedTarget) =>
            openUrlsInBrowser(title, openable, {
              presetTarget: pickedTarget,
            }),
        }),
        { isList: true, focusSel: ".ctx-item" },
      );
    });
    nodes.push(openBtn);
  }
  const remaining = items.filter((item) =>
    item !== "sep" && item.label !== "Open all"
  );
  for (const item of remaining) {
    nodes.push(makeIconAction(item.label, item.glyph, item.action));
  }
  $("status-actions").replaceChildren(...nodes);
  $("status-actions").hidden = !nodes.length;
  $("status-menu-btn").hidden = !items.length;
}

const ctxMenuEl = $("ctx-menu");
ctxMenuEl.addEventListener("click", (event) => event.stopPropagation());
ctxMenuEl.addEventListener("keydown", (event) => {
  const buttons = [...ctxMenuEl.querySelectorAll("button:not([disabled])")];
  if (!buttons.length) return;
  const idx = buttons.indexOf(document.activeElement);
  const move = (nextIdx) => {
    event.preventDefault();
    buttons[(nextIdx + buttons.length) % buttons.length].focus();
  };
  if (event.key === "ArrowRight" || event.key === "ArrowDown") {
    move(idx + 1);
  } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
    move(idx < 0 ? buttons.length - 1 : idx - 1);
  } else if (event.key === "Home") {
    move(0);
  } else if (event.key === "End") {
    move(buttons.length - 1);
  } else if (event.key === "Backspace" && ctxBackAction) {
    event.preventDefault();
    ctxBackAction();
  } else if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    if (ctxBackAction) ctxBackAction();
    else closeContextMenus({ returnFocus: true });
  } else if (event.key === "Tab") {
    event.preventDefault();
    closeContextMenus({ returnFocus: true });
  }
});
bindContextMenuButton($("status-menu-btn"), () => buildStatusMenuItems(), {
  align: "right",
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

$("search-box").addEventListener("click", (event) => {
  event.stopPropagation();
  if (event.target.closest("button")) {
    return;
  }
  focusSearch();
  openSuggest({
    forceMenu: true,
    mode: isCommandMode() ? "commands" : "filters",
  });
});
$("q").addEventListener("click", (event) => {
  event.stopPropagation();
  openSuggest({
    forceMenu: true,
    mode: isCommandMode() ? "commands" : "filters",
  });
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
document.addEventListener("click", (event) => {
  if (
    event.target instanceof Element &&
    (event.target.closest("#search-wrap") ||
      event.target.closest("#lib-chips"))
  ) {
    return;
  }
  closeSuggest();
});
$("vault-lock-btn").addEventListener("click", () => {
  hideIconTip();
  toggleVaultLockInApp();
});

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
    ({ catAdded, libAdded } = promoteQueryTokens({
      preserveTrailingSpace: true,
    }));
  }
  if (libAdded) {
    syncWorkspaceSelection({ pushHistory: true });
    loadStagedPlans().catch((err) => console.error(err));
  }
  syncQueryParam();
  render();
  if (catAdded && !libAdded) syncUrl({ pushHistory: true });
  openSuggest({ forceMenu: !$("suggest").hidden });
});

document.addEventListener("keydown", (event) => {
  if (!$("notes-backdrop").hidden) {
    if (event.key === "Escape" && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      closeNotesDrawer();
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    if (notesState.panel === "secure" && !$("secure-seg").hidden) {
      if (
        mod && !event.altKey && !event.shiftKey &&
        event.key.toLowerCase() === "e"
      ) {
        event.preventDefault();
        setSecureMode(secureState.mode === "read" ? "edit" : "read", {
          focus: true,
        });
        return;
      }
      if (
        mod && !event.altKey && !event.shiftKey &&
        event.key.toLowerCase() === "s"
      ) {
        event.preventDefault();
        flushSecureSave();
        return;
      }
    }
    if (notesState.panel === "notes") {
      if (
        mod && !event.altKey && !event.shiftKey &&
        event.key.toLowerCase() === "e"
      ) {
        event.preventDefault();
        setNotesMode(notesState.mode === "read" ? "edit" : "read");
        return;
      }
      if (
        mod && !event.altKey && !event.shiftKey &&
        event.key.toLowerCase() === "s"
      ) {
        event.preventDefault();
        saveActiveNote({ immediate: true });
        return;
      }
    }
    return;
  }
  if (event.key === "Escape" && !event.isComposing) {
    const openDialogs = [...document.querySelectorAll("dialog[open]")];
    if (openDialogs.length) {
      const top = openDialogs[openDialogs.length - 1];
      if (top.id === "editor" && editorCombo.open) {
        event.preventDefault();
        event.stopPropagation();
        closeEditorCategoryPopover(true);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      top.close();
      return;
    }
    if (!$("ctx-menu").hidden) {
      event.preventDefault();
      if (ctxBackAction) ctxBackAction();
      else closeContextMenus({ returnFocus: true });
      return;
    }
    if (!$("suggest").hidden) {
      event.preventDefault();
      closeSuggest();
      return;
    }
  }
  const isCmdShiftL = (event.metaKey || event.ctrlKey) &&
    event.shiftKey &&
    !event.altKey &&
    !event.repeat &&
    event.key.toLowerCase() === "l";
  if (isCmdShiftL) {
    if (document.querySelector("dialog[open]")) return;
    if (
      state.credStatus?.provider !== "external" &&
      state.credStatus?.vaultInitialized
    ) {
      event.preventDefault();
      toggleVaultLockInApp();
    }
    return;
  }
  const isCmdGreater = (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    (event.key === ">" || (event.shiftKey && event.code === "Period"));
  if (isCmdGreater) {
    if (document.querySelector("dialog[open]")) return;
    event.preventDefault();
    openCommandPalette();
    return;
  }
  const isCmdSemicolon = (event.metaKey || event.ctrlKey) &&
    !event.shiftKey &&
    !event.altKey &&
    (event.key === ";" || event.code === "Semicolon");
  if (isCmdSemicolon) {
    if (document.querySelector("dialog[open]")) return;
    event.preventDefault();
    openLibraryPalette();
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
  const mod = event.metaKey || event.ctrlKey;
  const rowActionKey = mod && !event.altKey && !event.shiftKey &&
      !event.repeat && (!inSearch || !isCommandMode())
    ? event.key.toLowerCase()
    : "";
  if (
    rowActionKey === "enter" ||
    rowActionKey === "i" ||
    rowActionKey === "k"
  ) {
    const tab = state.rows[state.selected];
    if (tab) {
      event.preventDefault();
      closeSuggest();
      const selectedRow = $("results").querySelector(
        `.row[data-index="${state.selected}"]`,
      );
      if (rowActionKey === "enter") {
        if (host(tab.url).openable) {
          openBackgroundTab(tab).catch((error) => {
            console.error(
              "Could not open the page in a background tab:",
              error,
            );
            toast(error.message);
          });
        } else {
          copy(tab.url);
        }
      } else if (rowActionKey === "i") {
        openPageDetails(tab, {
          panel: defaultPagePanel(tab),
          opener: selectedRow?.querySelector(".row-page-btn") || null,
        });
      } else {
        selectedRow?.querySelector(".row-menu-btn")?.click();
      }
      return;
    }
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
          const picked = options[
            Math.max(
              0,
              Math.min(state.suggestIndex, options.length - 1),
            )
          ];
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
  loadCredentialStatus().catch(() => {});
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
      label = `${ws.name} (${count} ${
        count === 1 ? "category" : "categories"
      })`;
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
  const pinnedOrder = workspacePinnedCategories(workspaceById(workspaceId));
  const pinRank = new Map(pinnedOrder.map((name, idx) => [name, idx]));
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => {
      const ra = pinRank.has(a.name)
        ? pinRank.get(a.name)
        : Number.MAX_SAFE_INTEGER;
      const rb = pinRank.has(b.name)
        ? pinRank.get(b.name)
        : Number.MAX_SAFE_INTEGER;
      return ra - rb || a.name.localeCompare(b.name);
    });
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
  const spaceBelow = globalThis.innerHeight - rect.bottom - 12;
  const spaceAbove = rect.top - 12;
  const openAbove = spaceBelow < 200 && spaceAbove > spaceBelow;
  const avail = openAbove ? spaceAbove : spaceBelow;
  const maxListH = Math.max(110, Math.min(256, Math.floor(avail - 64)));
  const left = Math.max(
    8,
    Math.min(rect.left, globalThis.innerWidth - rect.width - 8),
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
  updateEditorOpenTargetState();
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
function updateEditorOpenTargetState() {
  const wrap = $("page-open-target-wrap");
  if (!wrap) return;
  const select = $("page-open-target");
  const wsId = $("page-workspace").value || defaultTargetWorkspaceId();
  const ws = workspaceById(wsId);
  const catName = canonicalEditorCategory(wsId, $("page-category").value);
  const catResolved = resolveCategoryOpenTarget(ws, catName);
  const inheritSummary = `${
    formatOpenTargetShort(catResolved.target, state.browsers)
  } (${catResolved.from === "library" ? "from library" : "from category"})`;
  const inheritOpt = select.querySelector(
    `option[value="${INHERIT_TARGET_VALUE}"]`,
  );
  if (inheritOpt) inheritOpt.textContent = `Inherit · ${inheritSummary}`;

  const setting = decodeOpenSetting(select.value);
  const libTarget = normalizeOpenTarget(ws?.openTarget);
  const catOwn = getCategoryOpenSetting(ws, catName);
  const catTarget = catOwn === SYSTEM_TARGET_VALUE ? null : catOwn;
  const pageTarget = setting === SYSTEM_TARGET_VALUE ? null : setting;

  const fromPage = setting !== null;
  const fromCat = !fromPage && catOwn !== null;
  const fromLib = !fromPage && !fromCat;

  const libMissing = !isOpenTargetAvailable(
    libTarget,
    state.browsers,
    state.browsersLoaded,
  );
  const catMissing = catOwn !== null &&
    !isOpenTargetAvailable(catTarget, state.browsers, state.browsersLoaded);
  const pageMissing = setting !== null &&
    !isOpenTargetAvailable(pageTarget, state.browsers, state.browsersLoaded);

  renderOpenChain($("page-open-chain"), [
    {
      label: "Library",
      value: formatOpenTargetShort(libTarget, state.browsers) +
        (libMissing ? " (not found)" : ""),
      target: libTarget,
      showDot: true,
      active: fromLib,
      warn: libMissing,
    },
    {
      label: "Category",
      value: catOwn === null
        ? "Inherit"
        : formatOpenTargetShort(catTarget, state.browsers) +
          (catMissing ? " (not found)" : ""),
      target: catTarget,
      showDot: catOwn !== null,
      active: fromCat,
      warn: catMissing,
    },
    {
      label: "Page",
      value: setting === null
        ? "Inherit"
        : formatOpenTargetShort(pageTarget, state.browsers) +
          (pageMissing ? " (not found)" : ""),
      target: pageTarget,
      showDot: setting !== null,
      active: fromPage,
      warn: pageMissing,
    },
  ]);

  wrap.classList.toggle("is-warn", pageMissing);
  const help = $("page-open-help");
  if (setting === null) {
    help.textContent =
      `Follows the category, then the library. Opens in ${inheritSummary}.`;
  } else if (pageMissing) {
    help.textContent = `${
      formatOpenTargetShort(pageTarget, state.browsers)
    } isn't available. Choose another profile or Inherit.`;
  } else {
    help.textContent = `Always opens in ${
      formatOpenTarget(pageTarget, state.browsers)
    }, regardless of category or library setting.`;
  }
}

function openEditor(tab = null, prefill = null, { focusOpensIn = false } = {}) {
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
  const pageSetting = normalizeOpenSetting(tab?.openTarget);
  populateOpenSettingSelect($("page-open-target"), pageSetting, {
    inheritLabel: "Inherit",
  });
  const wsTarget = normalizeOpenTarget(workspaceById(targetWsId)?.openTarget);
  const catOwn = getCategoryOpenSetting(workspaceById(targetWsId), initialCat);
  $("page-open-target-wrap").hidden = !state.browsers.length &&
    pageSetting === null && !wsTarget && catOwn === null;
  renderBrowserPermissionNote($("page-open-target-note"));
  $("page-remove-btn").hidden = !tab;
  const existingNote = typeof tab?.notesMarkdown === "string"
    ? tab.notesMarkdown
    : "";
  $("page-note-input").value = existingNote;
  $("page-note-details").open = false;
  $("page-note-summary").textContent = existingNote.trim()
    ? `Running note (${formatByteSize(noteByteLength(existingNote))})`
    : "Add a running note… (optional)";
  $("editor-error").textContent = "";
  closeEditorCategoryPopover(false);
  updateEditorCategoryField();
  updateEditorOpenTargetState();
  showDialog("editor");
  if (focusOpensIn && !$("page-open-target-wrap").hidden) {
    $("page-open-target").focus();
  }
}

$("page-workspace").addEventListener("change", () => {
  if (editorCombo.open) renderEditorCategoryPopover();
  updateEditorCategoryField();
  updateEditorOpenTargetState();
});
$("page-open-target").addEventListener("change", () => {
  $("editor-error").textContent = "";
  updateEditorOpenTargetState();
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
  updateEditorOpenTargetState();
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
      updateEditorOpenTargetState();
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
globalThis.addEventListener("resize", positionEditorCategoryPopover);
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
  const nextPageSetting = !$("page-open-target-wrap").hidden
    ? decodeOpenSetting($("page-open-target").value)
    : normalizeOpenSetting(existing?.openTarget);
  if (
    nextPageSetting !== null &&
    nextPageSetting !== SYSTEM_TARGET_VALUE &&
    !isOpenTargetAvailable(
      nextPageSetting,
      state.browsers,
      state.browsersLoaded,
    )
  ) {
    $("page-open-target").focus();
    throw new Error(
      "Choose an available profile or switch to Inherit before saving.",
    );
  }
  Object.assign(page, {
    workspaceId,
    title,
    url,
    category,
    tags: [...new Set([...(alreadySaved ? page.tags || [] : []), ...formTags])],
  });
  if (nextPageSetting === null) delete page.openTarget;
  else page.openTarget = nextPageSetting;
  const rawNote = $("page-note-input").value;
  if (noteByteLength(rawNote) > MAX_NOTE_BYTES) {
    $("page-note-details").open = true;
    $("page-note-input").focus();
    throw new Error(
      `Page note exceeds the ${MAX_NOTE_BYTES / 1024} KiB limit.`,
    );
  }
  const prevNote = typeof existing?.notesMarkdown === "string"
    ? existing.notesMarkdown
    : "";
  if (rawNote !== prevNote) {
    if (rawNote.trim()) {
      page.notesMarkdown = rawNote;
      page.noteUpdatedAt = new Date().toISOString();
    } else {
      delete page.notesMarkdown;
      delete page.noteUpdatedAt;
    }
  }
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
  const removedId = state.removing;
  next.tabs.splice(findIndex(next, removedId), 1);
  await save(next, "Page removed");
  if (notesState.pageId === removedId) {
    clearTimeout(notesState.autosaveTimer);
    notesState.autosaveTimer = null;
    notesState.generation += 1;
    $("notes-backdrop").hidden = true;
    notesState.pageId = null;
    notesState.workspaceId = null;
    clearSecureNote();
  }
});

// Running Notes & Linked Logins Page Details drawer
const notesState = {
  pageId: null,
  generation: 0,
  workspaceId: null,
  opener: null,
  panel: "logins", // "logins" | "notes" | "page"
  mode: "read", // "read" | "edit" | "split"
  wide: false,
  lastSavedText: "",
  updatedAt: null,
  autosaveTimer: null,
  saving: false,
  sessionSnapshotRecorded: false,
  editCount: 0,
  nudgeDismissed: false,
  conflict: false,
  latestServerVersion: null,
  latestServerNote: null,
  externalLinks: [],
  profileOverride: null,
};

function loginPageIdsSet() {
  const counts = state.credStatus?.pageCounts || {};
  const set = new Set();
  for (const [pageId, entry] of Object.entries(counts)) {
    if (entry && entry.loginCount > 0) set.add(pageId);
  }
  return set;
}

function securePageIdsSet() {
  const counts = state.credStatus?.pageCounts || {};
  const set = new Set();
  for (const [pageId, entry] of Object.entries(counts)) {
    if (entry && entry.hasSensitiveNote) set.add(pageId);
  }
  return set;
}

function openPageIdsSet() {
  const set = new Set();
  if (!state.openUrlKeys.size) return set;
  for (const tab of state.allTabs) {
    if (state.openUrlKeys.has(canonicalUrlKey(tab.url))) {
      set.add(tab.libraryId);
    }
  }
  return set;
}

function renderVaultLockButton() {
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

function toggleVaultLockInApp() {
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

async function loadCredentialStatus() {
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

async function loadPageExternalLinks(pageId) {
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

const PAGE_PANELS = ["logins", "notes", "secure", "page"];

function setDetailsPanel(panel) {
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

function loginProfileTargetState(tab) {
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

async function focusOpenTab(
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

async function openLoginDestination(url) {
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

// In-App Local Vault Session State (token held strictly in JS memory, never in storage/cookies)
const vaultUiState = {
  token: "",
  unlocked: false,
  entries: [],
  unlockMode: "passphrase",
  onAfterUnlock: null,
  pendingTotpSecret: "",
  confirmDeleteArmed: false,
  idleTimer: null,
};

function clearVaultUiSecrets() {
  vaultUiState.token = "";
  vaultUiState.unlocked = false;
  vaultUiState.entries = [];
  clearTimeout(vaultUiState.idleTimer);
  const securePageId = secureState.pageId;
  clearSecureNote();
  secureState.pageId = securePageId;
  $("ve-pass").value = "";
  $("ve-note").value = "";
  $("vault-entry-dialog").close();
  renderVaultLockButton();
}

async function reconcileVaultSession() {
  const token = vaultUiState.token;
  if (!token || document.hidden) return;
  try {
    const status = await vaultApi("/api/vault/status", {});
    if (!status?.unlocked && token === vaultUiState.token) {
      clearVaultUiSecrets();
      renderPageCredentialPanels();
    }
  } catch (error) {
    console.warn("Could not check the local vault session:", error.message);
  }
}

globalThis.addEventListener("focus", reconcileVaultSession);
document.addEventListener("visibilitychange", reconcileVaultSession);

function resetVaultIdleTimer() {
  clearTimeout(vaultUiState.idleTimer);
  const seconds = Number(state.credStatus?.idleLockSeconds) || 300;
  vaultUiState.idleTimer = setTimeout(() => {
    if (!vaultUiState.unlocked) return;
    lockVaultInApp({ quiet: true });
    toast("Local Vault locked after inactivity");
  }, seconds * 1000);
}

function setAppPwVisible(inputEl, btnEl, visible, noun) {
  inputEl.type = visible ? "text" : "password";
  setEyeToggleState(btnEl, visible, noun);
}

function setEyeToggleState(btnEl, visible, noun) {
  const open = btnEl.querySelector(".eye-open");
  const off = btnEl.querySelector(".eye-off");
  if (open) open.hidden = visible;
  if (off) off.hidden = !visible;
  const label = visible ? `Hide ${noun}` : `Show ${noun}`;
  btnEl.removeAttribute("title");
  btnEl.dataset.tip = label;
  if (tipAnchor === btnEl) showIconTip(btnEl);
  btnEl.setAttribute("aria-label", label);
}

async function vaultApi(path, body = {}, { requireToken = true } = {}) {
  const headers = { "Content-Type": "application/json" };
  const token = vaultUiState.token;
  if (requireToken && token) {
    headers["X-Vault-Token"] = token;
  }
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers,
    body: JSON.stringify(body),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (response.status === 401 && requireToken && token === vaultUiState.token) {
    clearVaultUiSecrets();
    renderPageCredentialPanels();
    throw new Error(data?.error || "Vault is locked. Unlock to continue.");
  }
  if (!response.ok) {
    throw new Error(
      data?.error || `Vault request failed (${response.status}).`,
    );
  }
  if (requireToken && path !== "/api/vault/lock") {
    if (token !== vaultUiState.token) {
      throw new Error("Vault session changed. Try again.");
    }
    if (token && path !== "/api/vault/status") resetVaultIdleTimer();
  }
  if (data?.warning) console.warn(data.warning);
  return data;
}

async function refreshVaultEntriesInApp() {
  if (!vaultUiState.unlocked || !vaultUiState.token) return [];
  const token = vaultUiState.token;
  const res = await vaultApi("/api/vault/entries/list", {});
  if (token !== vaultUiState.token) return [];
  vaultUiState.entries = Array.isArray(res?.entries) ? res.entries : [];
  return vaultUiState.entries;
}

async function lockVaultInApp({ quiet = false } = {}) {
  if (!quiet && !await flushSecureSave()) {
    setDetailsPanel("secure");
    toast("Save your secure note before locking.");
    return;
  }
  const lock = vaultUiState.token ? vaultApi("/api/vault/lock", {}) : null;
  clearVaultUiSecrets();
  renderPageCredentialPanels();
  try {
    await lock;
    if (!quiet && !vaultUiState.unlocked) toast("Local Vault locked");
  } catch (error) {
    toast(
      `Cleared vault data from this page, but could not confirm lock: ${error.message}`,
    );
  }
}

function openVaultUnlockDialog({ onAfterUnlock = null } = {}) {
  vaultUiState.onAfterUnlock = onAfterUnlock;
  vaultUiState.unlockMode = "passphrase";
  $("vu-error").textContent = "";
  $("vu-init-error").textContent = "";
  $("vu-passphrase").value = "";
  $("vu-totp").value = "";
  $("vu-recovery").value = "";
  $("vu-init-pass").value = "";
  $("vu-init-confirm").value = "";
  setAppPwVisible($("vu-passphrase"), $("vu-toggle-pw"), false, "passphrase");
  setAppPwVisible(
    $("vu-init-pass"),
    $("vu-init-toggle-pw"),
    false,
    "passphrase",
  );

  const initialized = Boolean(state.credStatus?.vaultInitialized);
  if (initialized && quickUnlockReady()) vaultUiState.unlockMode = "quick";
  $("vu-title").textContent = initialized
    ? "Unlock Local Vault"
    : "Create Local Vault";
  $("vu-unlock-form").hidden = !initialized;
  $("vu-init-form").hidden = initialized;
  $("vu-recovery-created").hidden = true;
  updateVaultUnlockMode();

  const dlg = $("vault-unlock-dialog");
  if (!dlg.open) dlg.showModal();
  if (!initialized) $("vu-init-pass").focus();
  else if (vaultUiState.unlockMode === "quick") {
    $("vu-unlock-form").requestSubmit();
  } else $("vu-passphrase").focus();
}

function quickUnlockReady() {
  const expiresAt = Number(state.credStatus?.quickUnlockExpiresAt || 0);
  return Boolean(state.credStatus?.touchIdEnabled) &&
    expiresAt * 1000 > Date.now();
}

function isoDateFromEpoch(seconds) {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

const VU_TOTP_HINT =
  "After your passphrase, enter the 6-digit code from your authenticator app. Unlocks when the 6th digit is entered.";
const VU_TOUCHID_HINT =
  `After your passphrase, approve with ${PRESENCE_METHODS}, or type the 6-digit code from your authenticator app.`;

function vaultUnlockUsesTouchId() {
  const mode = vaultUiState.unlockMode;
  return mode === "quick" ||
    (mode === "passphrase" &&
      Boolean(
        state.credStatus?.totpEnabled && state.credStatus?.touchIdEnabled,
      ) &&
      !$("vu-totp").value);
}

function updateVaultUnlockMode() {
  const mode = vaultUiState.unlockMode;
  const touchId = Boolean(
    state.credStatus?.totpEnabled && state.credStatus?.touchIdEnabled,
  );
  $("vu-quick-wrap").hidden = mode !== "quick";
  if (mode === "quick") {
    $("vu-quick-hint").textContent =
      `Approve with ${PRESENCE_METHODS}. Your master passphrase is needed again after ${
        isoDateFromEpoch(state.credStatus.quickUnlockExpiresAt)
      }.`;
  }
  $("vu-pass-wrap").hidden = mode !== "passphrase";
  $("vu-totp-wrap").hidden = mode !== "passphrase" ||
    !state.credStatus?.totpEnabled;
  $("vu-recovery-wrap").hidden = mode !== "recovery";
  $("vu-toggle-recovery").textContent = mode === "passphrase"
    ? "Use offline recovery key"
    : "Use master passphrase";
  $("vu-totp-label").textContent = touchId
    ? "Authenticator code (optional)"
    : "Authenticator code";
  $("vu-totp-hint").textContent = touchId ? VU_TOUCHID_HINT : VU_TOTP_HINT;
  $("vu-submit").textContent = vaultUnlockUsesTouchId()
    ? `Unlock with ${PRESENCE_NAME}`
    : "Unlock Vault";
}

function ensureVaultUnlockedThen(fn) {
  if (vaultUiState.unlocked && vaultUiState.token) {
    fn();
  } else {
    openVaultUnlockDialog({ onAfterUnlock: fn });
  }
}

function allPagesFlatForVaultSelect() {
  const wsNameById = new Map(
    (state.workspaces || []).map((ws) => [ws.id, ws.name || ""]),
  );
  const source = Array.isArray(state.allTabs) && state.allTabs.length
    ? state.allTabs
    : (state.tabs || []);
  const out = [];
  for (const tab of source) {
    if (tab?.libraryId) {
      out.push({
        libraryId: tab.libraryId,
        title: tab.title || tab.url || "Untitled",
        url: tab.url || "",
        workspaceName: wsNameById.get(tab.workspaceId) || "",
      });
    }
  }
  return out;
}

function populateVaultEntryPageSelect(selectedPageId = "") {
  const select = $("ve-page");
  const pages = allPagesFlatForVaultSelect();
  const opts = [el("option", "", "Don't link to a specific page")];
  opts[0].value = "";
  for (const p of pages) {
    const label = p.workspaceName
      ? `${p.title.slice(0, 52)} (${p.workspaceName})`
      : p.title.slice(0, 60);
    const o = el("option", "", label);
    o.value = p.libraryId;
    opts.push(o);
  }
  select.replaceChildren(...opts);
  select.value = selectedPageId || "";
}

function setVeAdvOpen(open) {
  const isNote = $("ve-kind").value === "sensitive-note";
  $("ve-adv-toggle").hidden = isNote;
  $("ve-adv-box").hidden = isNote || !open;
  $("ve-adv-toggle").textContent = (open ? "▾ " : "▸ ") +
    "Label, URL & path scope (optional)";
}

function updateVePageDisplay(pageId, { pageContextLocked = false } = {}) {
  const page = pageId
    ? allPagesFlatForVaultSelect().find((p) => p.libraryId === pageId)
    : null;
  if (pageContextLocked && page) {
    $("ve-context-sub").textContent = `For ${page.title.slice(0, 56)}`;
    $("ve-context-sub").hidden = false;
    $("ve-page-wrap").hidden = true;
  } else {
    $("ve-context-sub").hidden = true;
    $("ve-page-wrap").hidden = false;
  }
}

function defaultVeLabel(kind, rawUrl, pageId) {
  const page = pageId
    ? allPagesFlatForVaultSelect().find((p) => p.libraryId === pageId)
    : null;
  if (kind === "sensitive-note") {
    return page ? `Secure note — ${page.title.slice(0, 120)}` : "Secure note";
  }
  if (page?.title) return page.title.slice(0, 160);
  if (rawUrl) {
    try {
      return new URL(rawUrl).hostname;
    } catch {
      // fall through
    }
  }
  return kind === "sso" ? "SSO login" : "Saved login";
}

function updateVeFormFields() {
  const kind = $("ve-kind").value;
  const isNote = kind === "sensitive-note";
  const isSso = kind === "sso";
  $("ve-kind-row").hidden = isNote;
  for (const b of $("ve-kind-row").querySelectorAll("[data-ve-kind]")) {
    b.setAttribute("aria-pressed", String(b.dataset.veKind === kind));
  }
  $("ve-user-wrap").hidden = isNote;
  $("ve-pass-wrap").hidden = isNote || isSso;
  $("ve-url-wrap").hidden = isNote;
  $("ve-path-wrap").hidden = isNote;
  $("ve-note-label-wrap").hidden = !isNote;
  $("ve-note-wrap").hidden = !isNote;
  setVeAdvOpen(!isNote && !$("ve-adv-box").hidden);
  const fallback = defaultVeLabel(kind, $("ve-url").value, $("ve-page").value);
  $("ve-label").placeholder = `Optional — defaults to "${fallback}"`;
  $("ve-note-label").placeholder = `Optional — defaults to "${fallback}"`;
}

async function openVaultEntryDialog({
  kind = "login",
  entryId = null,
  defaultPageId = "",
  defaultUrl = "",
} = {}) {
  if (!vaultUiState.unlocked) {
    openVaultUnlockDialog({
      onAfterUnlock: () =>
        openVaultEntryDialog({ kind, entryId, defaultPageId, defaultUrl }),
    });
    return;
  }
  delete $("ve-form").dataset.draftId;
  $("ve-error").textContent = "";
  $("ve-entropy").hidden = true;
  vaultUiState.confirmDeleteArmed = false;
  $("ve-delete-btn").textContent = "Delete";
  setAppPwVisible($("ve-pass"), $("ve-toggle-pw"), false, "password");

  if (entryId) {
    try {
      const res = await vaultApi(
        `/api/vault/entries/${encodeURIComponent(entryId)}/reveal`,
        {},
      );
      const full = res.entry;
      const summary = vaultUiState.entries.find((e) => e.id === entryId);
      const resolvedPageId = defaultPageId || summary?.linkedPageIds?.[0] || "";
      $("ve-id").value = full.id;
      $("ve-kind").value = full.kind || "login";
      $("ve-label").value = full.label || "";
      $("ve-note-label").value = full.label || "";
      $("ve-user").value = full.username || "";
      $("ve-pass").value = full.password || "";
      $("ve-note").value = full.secureNote || "";
      $("ve-url").value = full.loginUrl || full.approvedOrigins?.[0] || "";
      $("ve-path").value = full.matchPathPrefix || "";
      populateVaultEntryPageSelect(resolvedPageId);
      updateVePageDisplay(resolvedPageId, {
        pageContextLocked: Boolean(defaultPageId),
      });
      $("ve-title").textContent = `Edit ${full.label}`;
      $("ve-submit").textContent = "Save changes";
      $("ve-delete-btn").hidden = false;
      setVeAdvOpen(false);
      updateVeFormFields();
    } catch (error) {
      toast(error.message);
      return;
    }
  } else {
    $("ve-id").value = "";
    $("ve-kind").value = kind;
    $("ve-label").value = "";
    $("ve-note-label").value = "";
    $("ve-user").value = "";
    $("ve-pass").value = "";
    $("ve-note").value = "";
    const httpsDefault = defaultUrl && defaultUrl.startsWith("https://")
      ? defaultUrl
      : "";
    $("ve-url").value = httpsDefault;
    $("ve-path").value = "";
    populateVaultEntryPageSelect(defaultPageId);
    updateVePageDisplay(defaultPageId, {
      pageContextLocked: Boolean(defaultPageId),
    });
    $("ve-title").textContent = kind === "sensitive-note"
      ? "New secure note"
      : "New login";
    $("ve-submit").textContent = "Save";
    $("ve-delete-btn").hidden = true;
    setVeAdvOpen(kind !== "sensitive-note" && !httpsDefault);
    updateVeFormFields();
  }

  const dlg = $("vault-entry-dialog");
  if (!dlg.open) dlg.showModal();
  if ($("ve-kind").value === "sensitive-note") $("ve-note").focus();
  else $("ve-user").focus();
}

async function copyVaultEntrySecret(entryId, field) {
  try {
    const res = await vaultApi(
      `/api/vault/entries/${encodeURIComponent(entryId)}/reveal`,
      {},
    );
    const val = field === "password"
      ? res.entry?.password
      : field === "note"
      ? res.entry?.secureNote
      : res.entry?.username;
    if (!val) {
      toast(`No ${field} stored on this entry`);
      return;
    }
    await navigator.clipboard.writeText(val);
    toast(
      field === "username"
        ? "Copied username"
        : `Copied ${field} (clear clipboard when done)`,
    );
  } catch (error) {
    toast(error.message);
  }
}

function isRedundantPageLabel(label, pageTitle, pageHost, loginHost) {
  const norm = String(label || "").trim().toLowerCase();
  if (!norm) return true;
  if (pageTitle && norm === String(pageTitle).trim().toLowerCase()) {
    return true;
  }
  if (pageHost && norm === pageHost.toLowerCase()) return true;
  if (loginHost && norm === loginHost.toLowerCase()) return true;
  return false;
}

function buildAppVaultCard(
  entry,
  { pageTab = null, allowUnlink = false } = {},
) {
  const host = shortHostDisplay(
    entry.loginUrl || entry.approvedOrigins?.[0] || "",
  );
  const pageHost = pageTab ? shortHostDisplay(pageTab.url || "") : "";
  const username = String(entry.username || "").trim();
  const rawLabel = String(entry.label || "").trim();

  const customLabel = rawLabel && rawLabel !== username &&
      !isRedundantPageLabel(rawLabel, pageTab?.title, pageHost, host)
    ? rawLabel
    : "";
  const diffHost = host && host.toLowerCase() !== pageHost.toLowerCase()
    ? host
    : "";
  const primaryText = username || customLabel ||
    (entry.kind === "sso" ? "SSO login" : "Saved login");
  const subParts = [
    username ? customLabel : "",
    diffHost,
    entry.matchPathPrefix || "",
  ].filter(Boolean);

  const card = el("div", "external-link-card");
  const row = el("div", "login-card-row");
  const meta = el("div", "login-card-meta");
  const title = el("span", "login-card-title");
  title.append(el("span", "login-card-title-text", primaryText));
  if (entry.kind === "sso") {
    title.append(el("span", "notes-meta-pill", "SSO"));
  }
  meta.append(title);
  if (subParts.length) {
    meta.append(el("span", "login-card-sub", subParts.join(" · ")));
  }

  const actions = el("div", "login-card-actions");
  const iconAct = (svg, label, onClick, { danger = false } = {}) => {
    const btn = el(
      "button",
      danger ? "app-pw-icon is-danger" : "app-pw-icon",
    );
    btn.type = "button";
    btn.dataset.tip = label;
    btn.setAttribute("aria-label", label);
    btn.append(svg);
    btn.addEventListener("click", onClick);
    return btn;
  };
  if (entry.username) {
    actions.append(
      iconAct(
        iconSvg("copy"),
        "Copy username",
        () => copyVaultEntrySecret(entry.id, "username"),
      ),
    );
  }
  if (entry.kind === "login") {
    actions.append(
      iconAct(
        iconSvg("key"),
        "Copy password",
        () => copyVaultEntrySecret(entry.id, "password"),
      ),
    );
  }
  actions.append(
    iconAct(
      iconSvg("edit"),
      "Edit login",
      () =>
        openVaultEntryDialog({
          kind: entry.kind,
          entryId: entry.id,
          defaultPageId: pageTab?.libraryId || "",
        }),
    ),
  );
  if (allowUnlink && pageTab) {
    actions.append(
      iconAct(
        iconSvg("clear"),
        "Unlink from page",
        async () => {
          try {
            const res = await vaultApi("/api/vault/bindings/unbind", {
              pageId: pageTab.libraryId,
              entryId: entry.id,
            });
            if (res?.status) state.credStatus = res.status;
            await refreshVaultEntriesInApp();
            render();
            renderPageCredentialPanels();
            toast("Unlinked from this page");
          } catch (error) {
            toast(error.message);
          }
        },
        { danger: true },
      ),
    );
  }
  row.append(meta, actions);
  card.append(row);
  return card;
}

function renderVaultSettingsDialog() {
  const status = state.credStatus || {
    provider: "built-in",
    externalManager: "keepassxc",
    externalManagerName: "KeePassXC",
    vaultInitialized: false,
    totpEnabled: false,
    nativeHostInstalled: false,
  };
  const isBuiltIn = status.provider !== "external";
  $("cred-provider-builtin").setAttribute("aria-pressed", String(isBuiltIn));
  $("cred-provider-external").setAttribute("aria-pressed", String(!isBuiltIn));
  $("cred-manager-row").hidden = isBuiltIn;
  $("cred-manager-select").value = status.externalManager || "keepassxc";
  $("vault-settings-builtin-box").hidden = !isBuiltIn;
  const setupReady = Boolean(
    status.vaultInitialized && status.nativeHostInstalled,
  );
  $("vault-cli-setup-box").hidden = setupReady;
  const initPill = $("vault-status-init");
  initPill.textContent = status.vaultInitialized
    ? "Initialized"
    : "Not initialized yet";
  initPill.classList.toggle("is-ok", Boolean(status.vaultInitialized));
  const totpPill = $("vault-status-totp");
  totpPill.textContent = status.totpEnabled ? "Enabled" : "Off";
  totpPill.classList.toggle("is-ok", Boolean(status.totpEnabled));
  $("vault-totp-setup-btn").hidden = !status.vaultInitialized ||
    Boolean(status.totpEnabled) || !$("vault-totp-setup-box").hidden;
  $("vault-totp-disable-btn").hidden = !status.totpEnabled;
  $("vault-touchid-row").hidden = !status.vaultInitialized ||
    !(status.touchIdAvailable || status.touchIdEnabled);
  $("vault-touchid-note").textContent = !status.touchIdEnabled
    ? "Master passphrase needed at least every 30 days."
    : status.quickUnlockExpiresAt
    ? `Master passphrase needed again after ${
      isoDateFromEpoch(status.quickUnlockExpiresAt)
    }.`
    : "Unlock once with your master passphrase to resume.";
  const touchIdPill = $("vault-status-touchid");
  touchIdPill.textContent = status.touchIdEnabled ? "On" : "Off";
  touchIdPill.classList.toggle("is-ok", Boolean(status.touchIdEnabled));
  $("vault-touchid-btn").textContent = status.touchIdEnabled
    ? "Turn off"
    : "Turn on";
  const hostPill = $("vault-status-host");
  hostPill.textContent = status.nativeHostInstalled
    ? "Installed"
    : "Not installed yet";
  hostPill.classList.toggle("is-ok", Boolean(status.nativeHostInstalled));
}

function shortHostDisplay(rawUrl) {
  if (!rawUrl) return "";
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return rawUrl;
  }
}

function openVaultSettingsDialog() {
  renderVaultSettingsDialog();
  loadCredentialStatus().then(() => renderVaultSettingsDialog()).catch(
    () => {},
  );
  const dlg = $("vault-settings-dialog");
  if (!dlg.open) dlg.showModal();
}

function renderPageCredentialPanels() {
  const tab = activeNoteTab();
  if (!tab) return;
  const status = state.credStatus || {
    provider: "built-in",
    externalManager: "keepassxc",
    externalManagerName: "KeePassXC",
    vaultInitialized: false,
    totpEnabled: false,
    nativeHostInstalled: false,
    pageCounts: {},
    pageEntries: {},
  };
  renderVaultSettingsDialog();
  const isBuiltIn = status.provider !== "external";
  const pageCount = status.pageCounts?.[tab.libraryId] || {
    loginCount: 0,
    hasSensitiveNote: false,
  };
  const linkedEntries = Array.isArray(status.pageEntries?.[tab.libraryId])
    ? status.pageEntries[tab.libraryId]
    : [];
  const linkedLogins = linkedEntries.filter(
    (e) => e.kind === "login" || e.kind === "sso",
  );
  const linkedNotes = linkedEntries.filter((e) => e.kind === "sensitive-note");
  const pill = $("page-tab-logins-count");
  if (pageCount.loginCount > 0) {
    pill.hidden = false;
    pill.textContent = String(pageCount.loginCount);
  } else {
    pill.hidden = true;
  }

  $("logins-builtin-view").hidden = !isBuiltIn;
  $("logins-external-view").hidden = isBuiltIn;
  $("vault-setup-banner").hidden = true;

  const { intended, available } = loginProfileTargetState(tab);
  const profileDisplay = openTargetLabelText(intended);
  const warnBox = $("logins-profile-warn");
  if (!available) {
    warnBox.hidden = false;
    $("logins-profile-warn-title").textContent =
      `Intended profile unavailable: ${profileDisplay}.`;
    const select = $("logins-override-select");
    const opts = [el("option", "", "Choose an available profile…")];
    opts[0].value = "";
    const sysOpt = el("option", "", "System default browser");
    sysOpt.value = SYSTEM_TARGET_VALUE;
    opts.push(sysOpt);
    for (const browser of state.browsers) {
      if (browser.profiles?.length) {
        for (const p of browser.profiles) {
          const t = { browserId: browser.id, profileId: p.id };
          const o = el("option", "", formatOpenTarget(t, state.browsers));
          o.value = encodeOpenTarget(t);
          opts.push(o);
        }
      } else {
        const t = { browserId: browser.id };
        const o = el("option", "", formatOpenTarget(t, state.browsers));
        o.value = encodeOpenTarget(t);
        opts.push(o);
      }
    }
    select.replaceChildren(...opts);
    select.value = notesState.profileOverride ?? "";
  } else {
    warnBox.hidden = true;
    notesState.profileOverride = null;
  }

  // Built-in Local Vault Logins tab — Add login template + linked logins
  if (isBuiltIn) {
    const list = $("builtin-links-list");
    const nodes = [];
    const addCard = el("button", "login-add-card");
    addCard.id = "logins-add-btn";
    addCard.type = "button";
    addCard.append(iconSvg("plus"), el("span", "", "Add login"));
    addCard.addEventListener("click", () =>
      openVaultEntryDialog({
        kind: "login",
        defaultPageId: tab.libraryId,
        defaultUrl: tab.url || "",
      }));
    nodes.push(addCard);

    const unlockedLogins = vaultUiState.unlocked
      ? vaultUiState.entries.filter((e) =>
        e.kind !== "sensitive-note" &&
        Array.isArray(e.linkedPageIds) &&
        e.linkedPageIds.includes(tab.libraryId)
      )
      : [];

    if (vaultUiState.unlocked) {
      if (!unlockedLogins.length) {
        nodes.push(
          el("p", "logins-empty-inline", "No logins saved for this page yet."),
        );
      } else {
        for (const entry of unlockedLogins) {
          nodes.push(
            buildAppVaultCard(entry, { pageTab: tab, allowUnlink: false }),
          );
        }
      }
    } else if (!linkedLogins.length) {
      const msg = pageCount.loginCount > 0
        ? `${pageCount.loginCount} ${
          pageCount.loginCount === 1 ? "login" : "logins"
        } saved. Unlock to view or manage.`
        : "No logins saved for this page yet.";
      nodes.push(el("p", "logins-empty-inline", msg));
    } else {
      const pageHost = shortHostDisplay(tab.url || "");
      for (const item of linkedLogins) {
        const card = el("div", "external-link-card");
        const row = el("div", "login-card-row");
        const host = shortHostDisplay(
          item.loginUrl || item.approvedOrigins?.[0] || "",
        );
        const rawLabel = String(item.label || "").trim();
        const customLabel = rawLabel &&
            !isRedundantPageLabel(rawLabel, tab.title, pageHost, host)
          ? rawLabel
          : "";
        const diffHost = host && host.toLowerCase() !== pageHost.toLowerCase()
          ? host
          : "";
        const primaryText = customLabel ||
          (item.kind === "sso" ? "SSO login" : "Saved login");
        const meta = el("div", "login-card-meta");
        const title = el("span", "login-card-title");
        title.append(el("span", "login-card-title-text", primaryText));
        if (item.kind === "sso") {
          title.append(el("span", "notes-meta-pill", "SSO"));
        }
        const subParts = [
          diffHost,
          item.matchPathPrefix || "",
          "Locked",
        ].filter(Boolean);
        meta.append(title, el("span", "login-card-sub", subParts.join(" · ")));
        const actions = el("div", "login-card-actions");
        const unlockBtn = el("button", "app-pw-icon");
        unlockBtn.type = "button";
        unlockBtn.dataset.tip = "Vault unlock";
        unlockBtn.setAttribute("aria-label", "Vault unlock");
        unlockBtn.append(iconSvg("lock"));
        unlockBtn.addEventListener("click", () => openVaultUnlockDialog());
        actions.append(unlockBtn);
        row.append(meta, actions);
        card.append(row);
        nodes.push(card);
      }
    }
    list.replaceChildren(...nodes);
  }

  renderSecureNote({ tab, status, linkedNotes, pageCount });

  // External manager links list inside Logins panel
  if (!isBuiltIn) {
    const list = $("external-links-list");
    const loginLinks = notesState.externalLinks.filter(
      (l) => l.kind === "login" || l.kind === "sso",
    );
    if (!loginLinks.length) {
      const empty = el(
        "p",
        "field-note",
        `No ${
          status.externalManagerName || "manager"
        } logins linked to this page yet. Add an association below to open the approved login page in the right profile.`,
      );
      list.replaceChildren(empty);
    } else {
      const pageHost = shortHostDisplay(tab.url || "");
      list.replaceChildren(
        ...loginLinks.map((link) => {
          const card = el("div", "external-link-card");
          const row = el("div", "login-card-row");
          const meta = el("div", "login-card-meta");
          const title = el("span", "login-card-title");
          if (link.loginUrl) {
            const titleBtn = el("button", "login-card-title-btn");
            titleBtn.type = "button";
            titleBtn.dataset.tip = "Open login";
            titleBtn.append(el("span", "login-card-title-text", link.label));
            titleBtn.addEventListener(
              "click",
              () => openLoginDestination(link.loginUrl),
            );
            title.append(titleBtn);
          } else {
            title.append(el("span", "login-card-title-text", link.label));
          }
          if (link.kind === "sso") {
            title.append(el("span", "notes-meta-pill", "SSO"));
          }
          const host = shortHostDisplay(link.loginUrl || "");
          const diffHost = host && host.toLowerCase() !== pageHost.toLowerCase()
            ? host
            : "";
          const subParts = [
            diffHost,
            status.externalManagerName || "Manager",
          ].filter(Boolean);
          meta.append(
            title,
            el("span", "login-card-sub", subParts.join(" · ")),
          );
          const actions = el("div", "login-card-actions");
          if (link.managerItemUri) {
            const copyRef = el("button", "app-pw-icon");
            copyRef.type = "button";
            copyRef.dataset.tip = "Copy manager link";
            copyRef.setAttribute("aria-label", "Copy manager link");
            copyRef.append(iconSvg("copy"));
            copyRef.addEventListener(
              "click",
              () => copy(link.managerItemUri, "Manager item link copied"),
            );
            actions.append(copyRef);
          }
          const unlinkBtn = el("button", "app-pw-icon is-danger");
          unlinkBtn.type = "button";
          unlinkBtn.dataset.tip = "Unlink login";
          unlinkBtn.setAttribute("aria-label", "Unlink login");
          unlinkBtn.append(iconSvg("trash"));
          unlinkBtn.addEventListener(
            "click",
            () => deleteExternalLinkById(link.id),
          );
          actions.append(unlinkBtn);
          row.append(meta, actions);
          card.append(row);
          return card;
        }),
      );
    }
  }
}

async function updateCredentialConfig(patch) {
  $("logins-error").textContent = "";
  try {
    const status = await apiRequest("/api/credentials/config", {
      method: "PUT",
      auth: true,
      body: patch,
      fallbackError: "Could not update credential settings.",
    });
    state.credStatus = status;
    if (notesState.pageId && status.provider === "external") {
      notesState.externalLinks = await loadPageExternalLinks(notesState.pageId);
    }
    render();
    renderVaultSettingsDialog();
    renderPageCredentialPanels();
    toast(
      status.provider === "built-in"
        ? "Switched to Built-in Local Vault"
        : `Switched to ${status.externalManagerName}`,
    );
  } catch (error) {
    $("logins-error").textContent = error.message;
  }
}

async function deleteExternalLinkById(linkId) {
  $("logins-error").textContent = "";
  try {
    const res = await apiRequest(
      `/api/credentials/external-links/${encodeURIComponent(linkId)}`,
      {
        method: "DELETE",
        auth: true,
        fallbackError: "Could not unlink entry.",
      },
    );
    if (res?.status) state.credStatus = res.status;
    notesState.externalLinks = notesState.externalLinks.filter(
      (l) => l.id !== linkId,
    );
    render();
    renderPageCredentialPanels();
    toast("Unlinked association (manager entry untouched)");
  } catch (error) {
    $("logins-error").textContent = error.message;
  }
}

// Secure notes tab: one encrypted Markdown note per page (Local Vault entry of kind "sensitive-note").
const MAX_SECURE_NOTE_BYTES = 64 * 1024;
const secureState = {
  pageId: null,
  generation: 0,
  entryId: null,
  draftId: null,
  revealed: false,
  lastSavedText: "",
  saving: false,
  timer: null,
  mode: "read",
};

function pageSecureEntry(pageId) {
  if (!vaultUiState.unlocked || !pageId) return null;
  return vaultUiState.entries.find((e) =>
    e.kind === "sensitive-note" &&
    Array.isArray(e.linkedPageIds) &&
    e.linkedPageIds.includes(pageId)
  ) || null;
}

function clearSecureNote() {
  secureState.generation += 1;
  clearTimeout(secureState.timer);
  secureState.timer = null;
  secureState.pageId = null;
  secureState.entryId = null;
  secureState.draftId = null;
  secureState.saving = false;
  secureState.revealed = false;
  secureState.lastSavedText = "";
  $("secure-editor").value = "";
  $("secure-preview").replaceChildren();
  $("secure-error").textContent = "";
}

function setSecureStateText(text, dirty = false) {
  const stateEl = $("secure-state");
  stateEl.textContent = text;
  stateEl.classList.toggle("is-dirty", dirty);
}

function updateSecureBytes() {
  const bytes = noteByteLength($("secure-editor").value);
  const bytesEl = $("secure-bytes");
  bytesEl.textContent = `${formatByteSize(bytes)} / ${
    MAX_SECURE_NOTE_BYTES / 1024
  } KiB`;
  bytesEl.classList.toggle("is-over", bytes > MAX_SECURE_NOTE_BYTES);
}

function renderSecurePreview() {
  const preview = $("secure-preview");
  const text = $("secure-editor").value;
  if (!text.trim()) {
    preview.innerHTML =
      '<p class="notes-empty-hint">No secure note yet. Click <strong>Edit</strong> or double-click here to start writing.</p>';
    return;
  }
  preview.innerHTML = renderSafeMarkdown(text).html;
  for (const cb of preview.querySelectorAll("input[data-task-line]")) {
    cb.addEventListener("change", () => {
      const editor = $("secure-editor");
      const next = toggleTaskLine(
        editor.value,
        Number(cb.dataset.taskLine),
        cb.checked,
      );
      if (next !== editor.value) {
        editor.value = next;
        secureEdited();
        renderSecurePreview();
      }
    });
  }
  for (const btn of preview.querySelectorAll(".note-code-copy")) {
    btn.addEventListener(
      "click",
      () => copy(btn.dataset.copyCode || "", "Copied code snippet"),
    );
  }
}

function setSecureMode(mode, { focus = false } = {}) {
  secureState.mode = mode;
  $("secure-mode-read").setAttribute("aria-pressed", String(mode === "read"));
  $("secure-mode-edit").setAttribute("aria-pressed", String(mode === "edit"));
  $("secure-mode-split").setAttribute("aria-pressed", String(mode === "split"));
  $("secure-workspace").classList.toggle("is-split", mode === "split");
  $("secure-editor").hidden = mode === "read";
  $("secure-preview").hidden = mode === "edit";
  $("secure-md-toolbar").hidden = mode === "read";
  if (mode === "split" && !notesState.wide) setNotesWide(true);
  if (mode !== "edit") renderSecurePreview();
  if (focus && mode !== "read") $("secure-editor").focus();
}

function secureEdited() {
  scheduleSecureSave();
  updateSecureBytes();
  if (secureState.mode === "split") renderSecurePreview();
}

function eyeIcon(off = false) {
  const svg = $("secure-toggle").querySelector(off ? ".eye-off" : ".eye-open")
    .cloneNode(true);
  svg.removeAttribute("hidden");
  svg.setAttribute("aria-hidden", "true");
  return svg;
}

function showSecureCover(text, buttonLabel, action) {
  $("secure-cover").hidden = false;
  $("secure-cover-text").textContent = text;
  $("secure-cover-btn").textContent = buttonLabel;
  if (action === "reveal") $("secure-cover-btn").prepend(eyeIcon());
  $("secure-cover-btn").dataset.action = action;
  $("secure-workspace").hidden = true;
  $("secure-seg").hidden = true;
  $("secure-md-toolbar").hidden = true;
  $("secure-bytes").hidden = true;
  $("secure-copy").hidden = true;
}

function renderSecureNote({ tab, status, linkedNotes, pageCount }) {
  const isBuiltIn = status.provider !== "external";
  const unlocked = isBuiltIn && vaultUiState.unlocked;
  const toggle = $("secure-toggle");
  const links = $("secure-links");
  links.hidden = true;
  links.replaceChildren();
  $("page-tab-secure").querySelector(".lock-closed").hidden = unlocked;
  $("page-tab-secure").querySelector(".lock-open").hidden = !unlocked;

  if (!isBuiltIn) {
    const mgrName = status.externalManagerName || "Password Manager";
    const secureLinks = notesState.externalLinks.filter((l) =>
      l.kind === "sensitive-note"
    );
    $("page-tab-secure-dot").hidden = !secureLinks.length;
    toggle.hidden = true;
    setSecureStateText(`Stored in ${mgrName}`);
    showSecureCover(
      secureLinks.length
        ? `Secure note kept in ${mgrName}.`
        : `Link a secure note from ${mgrName} to this page.`,
      secureLinks.length ? "Change link" : "+ Link item",
      "external-link",
    );
    if (secureLinks.length) {
      links.hidden = false;
      links.replaceChildren(
        ...secureLinks.map((link) => {
          const row = el("div", "cred-kv-row");
          row.append(el("span", "cred-kv-val", link.label));
          const unlink = el("button", "button small", "Unlink");
          unlink.type = "button";
          unlink.addEventListener(
            "click",
            () => deleteExternalLinkById(link.id),
          );
          row.append(unlink);
          return row;
        }),
      );
    }
    return;
  }

  if (secureState.pageId !== tab.libraryId) {
    clearSecureNote();
    secureState.pageId = tab.libraryId;
  }

  if (!unlocked) {
    if (secureState.entryId || secureState.revealed) {
      clearSecureNote();
      secureState.pageId = tab.libraryId;
    }
    const saved = linkedNotes.length > 0 || Boolean(pageCount.hasSensitiveNote);
    $("page-tab-secure-dot").hidden = !saved;
    toggle.hidden = true;
    setSecureStateText("Encrypted");
    showSecureCover(
      saved
        ? "This page has an encrypted note. Unlock your vault to read or edit it."
        : "Add a secure note for recovery codes, keys, or other secrets. It will be encrypted in your Local Vault.",
      saved ? "Unlock" : "Add secure note",
      "unlock",
    );
    return;
  }

  if (!secureState.saving && !secureState.entryId && !secureState.revealed) {
    secureState.entryId = pageSecureEntry(tab.libraryId)?.id || null;
  }
  const hasEntry = Boolean(secureState.entryId);
  $("page-tab-secure-dot").hidden = !hasEntry;
  toggle.hidden = !hasEntry;
  setEyeToggleState(toggle, secureState.revealed, "secure note");
  if (hasEntry && !secureState.revealed) {
    setSecureStateText("Encrypted · Hidden");
    showSecureCover(
      "Your secure note is hidden.",
      "Show secure note",
      "reveal",
    );
    return;
  }
  $("secure-cover").hidden = true;
  $("secure-workspace").hidden = false;
  $("secure-seg").hidden = false;
  $("secure-bytes").hidden = false;
  $("secure-copy").hidden = !hasEntry;
  if (!secureState.saving && !secureState.timer) {
    setSecureStateText(
      hasEntry ? "Encrypted · Saved" : "Encrypted as you type",
    );
  }
  updateSecureBytes();
  const mode = $("secure-editor").value.trim() ? secureState.mode : "edit";
  setSecureMode(mode);
}

async function revealSecureNote() {
  const entryId = secureState.entryId;
  if (!entryId) return;
  const generation = secureState.generation;
  $("secure-error").textContent = "";
  try {
    const res = await vaultApi(
      `/api/vault/entries/${encodeURIComponent(entryId)}/reveal`,
      {},
    );
    if (
      secureState.generation !== generation || secureState.entryId !== entryId
    ) return;
    const text = res.entry?.secureNote || "";
    $("secure-editor").value = text;
    secureState.lastSavedText = text;
    secureState.revealed = true;
    secureState.mode = text.trim() ? "read" : "edit";
    renderPageCredentialPanels();
  } catch (error) {
    if (secureState.generation === generation) {
      $("secure-error").textContent = error.message;
    }
  }
}

async function hideSecureNote() {
  const generation = secureState.generation;
  if (!await flushSecureSave() || generation !== secureState.generation) return;
  const pageId = secureState.pageId;
  const entryId = secureState.entryId;
  clearSecureNote();
  secureState.pageId = pageId;
  secureState.entryId = entryId;
  renderPageCredentialPanels();
}

function activateSecureNote() {
  if (state.credStatus?.provider === "external") {
    setDetailsPanel("logins");
    $("external-link-details").open = true;
    $("ext-link-kind").value = "sensitive-note";
    $("ext-link-url-wrap").hidden = true;
    $("ext-link-label").focus();
    return;
  }
  setDetailsPanel("secure");
  const focusEditor = () => {
    if (!$("secure-workspace").hidden && !$("secure-editor").hidden) {
      $("secure-editor").focus();
    }
  };
  if (!vaultUiState.unlocked) {
    openVaultUnlockDialog({
      onAfterUnlock: async () => {
        renderPageCredentialPanels();
        if (secureState.entryId) await revealSecureNote();
        focusEditor();
      },
    });
  } else if (secureState.entryId && !secureState.revealed) {
    revealSecureNote().then(focusEditor);
  } else {
    focusEditor();
  }
}

function scheduleSecureSave() {
  clearTimeout(secureState.timer);
  const text = $("secure-editor").value;
  if (noteByteLength(text) > MAX_SECURE_NOTE_BYTES) {
    secureState.timer = null;
    setSecureStateText(
      `Too large (max ${MAX_SECURE_NOTE_BYTES / 1024} KiB)`,
      true,
    );
    return;
  }
  setSecureStateText("Unsaved changes…", true);
  secureState.timer = setTimeout(() => {
    secureState.timer = null;
    flushSecureSave();
  }, 1200);
}

const queueSecureSave = serializeNoteSave(persistSecureNote);

async function flushSecureSave() {
  clearTimeout(secureState.timer);
  secureState.timer = null;
  const generation = secureState.generation;
  do {
    if (!await queueSecureSave(generation)) return false;
  } while (
    generation === secureState.generation &&
    secureState.pageId && vaultUiState.unlocked &&
    $("secure-editor").value !== secureState.lastSavedText
  );
  return true;
}

async function persistSecureNote(generation) {
  const isCurrent = () => generation === secureState.generation;
  const { pageId, entryId } = secureState;
  if (!isCurrent() || !pageId || !vaultUiState.unlocked) return true;
  const text = $("secure-editor").value;
  if (text === secureState.lastSavedText) return true;
  if (noteByteLength(text) > MAX_SECURE_NOTE_BYTES) {
    setSecureStateText(
      `Too large (max ${MAX_SECURE_NOTE_BYTES / 1024} KiB)`,
      true,
    );
    return false;
  }
  if (!entryId && !text.trim()) {
    secureState.lastSavedText = text;
    setSecureStateText("Encrypted as you type");
    return true;
  }
  const existing = vaultUiState.entries.find((e) => e.id === entryId);
  const onlyThisPage = !existing?.linkedPageIds?.length ||
    (existing.linkedPageIds.length === 1 &&
      existing.linkedPageIds[0] === pageId);
  secureState.saving = true;
  setSecureStateText("Encrypting…", true);
  try {
    let res;
    let savedId = null;
    if (entryId && !text.trim() && onlyThisPage) {
      res = await vaultApi(
        `/api/vault/entries/${encodeURIComponent(entryId)}/delete`,
        {},
      );
    } else {
      const id = entryId || (secureState.draftId ??= crypto.randomUUID());
      res = await vaultApi("/api/vault/entries/upsert", {
        entry: {
          id,
          kind: "sensitive-note",
          label: existing?.label ||
            defaultVeLabel("sensitive-note", "", pageId),
          username: null,
          password: null,
          secureNote: text,
          loginUrl: null,
          approvedOrigins: [],
          matchPathPrefix: null,
          createdAt: "",
          updatedAt: "",
        },
        bindPageId: entryId ? null : pageId,
        preferred: false,
      });
      savedId = id;
    }
    if (!isCurrent()) return true;
    if (res?.status) state.credStatus = res.status;
    secureState.entryId = savedId;
    secureState.draftId = null;
    secureState.revealed = Boolean(savedId);
    secureState.lastSavedText = text;
    $("secure-error").textContent = "";
    await refreshVaultEntriesInApp().catch((error) => {
      if (isCurrent()) {
        $("secure-error").textContent =
          `Saved; refresh failed: ${error.message}`;
      }
    });
    if (!isCurrent()) return true;
    render();
    renderPageCredentialPanels();
    return true;
  } catch (error) {
    if (isCurrent()) {
      $("secure-error").textContent = error.message;
      setSecureStateText("Not saved", true);
    } else if (!vaultUiState.unlocked) {
      toast("The vault locked before your secure note could be saved.");
    }
    return false;
  } finally {
    if (isCurrent()) {
      secureState.saving = false;
      if (text === secureState.lastSavedText) {
        setSecureStateText(
          $("secure-editor").value !== text
            ? "Unsaved changes…"
            : secureState.entryId
            ? "Encrypted · Saved"
            : "Encrypted as you type",
          $("secure-editor").value !== text,
        );
      }
    }
  }
}

$("secure-editor").addEventListener("input", secureEdited);
$("secure-editor").addEventListener("blur", () => flushSecureSave());
$("secure-preview").addEventListener(
  "dblclick",
  () => setSecureMode("edit", { focus: true }),
);
$("secure-mode-read").addEventListener("click", () => setSecureMode("read"));
$("secure-mode-edit").addEventListener(
  "click",
  () => setSecureMode("edit", { focus: true }),
);
$("secure-mode-split").addEventListener(
  "click",
  () => setSecureMode("split", { focus: true }),
);
$("secure-cover-btn").addEventListener("click", () => {
  if ($("secure-cover-btn").dataset.action === "reveal") {
    revealSecureNote();
  } else {
    activateSecureNote();
  }
});
$("secure-toggle").addEventListener("click", () => {
  if (secureState.revealed) hideSecureNote();
  else revealSecureNote();
});
$("secure-copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("secure-editor").value);
    toast("Copied secure note (clear clipboard when done)");
  } catch (error) {
    toast(error.message);
  }
});

function activeNoteTab() {
  if (!notesState.pageId) return null;
  return state.allTabs.find((t) => t.libraryId === notesState.pageId) || null;
}

function setNotesWide(wide) {
  notesState.wide = Boolean(wide);
  $("notes-drawer").classList.toggle("is-wide", notesState.wide);
  const btn = $("notes-expand-btn");
  const label = notesState.wide ? "Compact" : "Expand";
  btn.replaceChildren(iconSvg(notesState.wide ? "collapse" : "expand"));
  btn.dataset.tip = label;
  btn.setAttribute("aria-label", label);
  btn.setAttribute("aria-pressed", String(notesState.wide));
  if (tipAnchor === btn) showIconTip(btn);
}

function setNotesMode(mode) {
  notesState.mode = mode;
  $("notes-mode-read").setAttribute("aria-pressed", String(mode === "read"));
  $("notes-mode-edit").setAttribute("aria-pressed", String(mode === "edit"));
  $("notes-mode-split").setAttribute("aria-pressed", String(mode === "split"));
  $("notes-workspace").classList.toggle("is-split", mode === "split");
  $("notes-editor").hidden = mode === "read";
  $("notes-preview").hidden = mode === "edit";
  $("notes-md-toolbar").hidden = mode === "read";
  if (mode === "split" && !notesState.wide) {
    setNotesWide(true);
  }
  if (mode === "read" || mode === "split") {
    renderNotesPreviewAndOutline();
  }
  if (mode === "edit" || mode === "split") {
    $("notes-editor").focus();
  }
}

function updateNotesSecretNudge(text) {
  if (notesState.nudgeDismissed) {
    $("notes-secret-nudge").hidden = true;
    return;
  }
  $("notes-secret-nudge").hidden = !detectLikelySecret(text);
}

function updateNotesFooter({ dirty = false } = {}) {
  const text = $("notes-editor").value;
  const bytes = noteByteLength(text);
  const overLimit = bytes > MAX_NOTE_BYTES;
  const bytesEl = $("notes-bytes");
  bytesEl.textContent = `${formatByteSize(bytes)} / ${
    MAX_NOTE_BYTES / 1024
  } KiB`;
  bytesEl.classList.toggle("is-over", overLimit);
  updateNotesSecretNudge(text);

  const stateEl = $("notes-save-state");
  if (overLimit) {
    stateEl.className = "notes-save-state is-dirty";
    stateEl.textContent = `Too large (max ${MAX_NOTE_BYTES / 1024} KiB)`;
  } else if (notesState.conflict) {
    stateEl.className = "notes-save-state is-dirty";
    stateEl.textContent = "Conflict · draft preserved";
  } else if (notesState.saving) {
    stateEl.className = "notes-save-state is-dirty";
    stateEl.textContent = "Saving…";
  } else if (dirty || text !== notesState.lastSavedText) {
    stateEl.className = "notes-save-state is-dirty";
    stateEl.textContent = "Unsaved changes…";
  } else {
    stateEl.className = "notes-save-state";
    const rel = formatRelativeNoteTime(notesState.updatedAt);
    stateEl.textContent = rel ? `Saved · Updated ${rel}` : "Saved";
  }

  const snapPill = $("notes-snapshot-pill");
  if (notesState.editCount > 0) {
    snapPill.hidden = false;
    snapPill.textContent = notesState.editCount > 1
      ? `1 snapshot (${notesState.editCount} edits coalesced)`
      : "1 snapshot";
  } else {
    snapPill.hidden = true;
  }

  $("notes-save-now").disabled = notesState.saving || overLimit ||
    (!notesState.conflict && text === notesState.lastSavedText);
}

function renderNotesPreviewAndOutline() {
  const text = $("notes-editor").value;
  const preview = $("notes-preview");
  const { html, headings } = renderSafeMarkdown(text);
  if (text.trim()) {
    preview.innerHTML = html;
  } else {
    preview.innerHTML =
      '<p class="notes-empty-hint">No note yet. Click <strong>Edit</strong> or double-click here to start writing.</p>';
  }

  for (const cb of preview.querySelectorAll("input[data-task-line]")) {
    cb.addEventListener("change", () => {
      const idx = Number(cb.dataset.taskLine);
      const next = toggleTaskLine($("notes-editor").value, idx, cb.checked);
      if (next !== $("notes-editor").value) {
        $("notes-editor").value = next;
        renderNotesPreviewAndOutline();
        scheduleNoteAutosave();
      }
    });
  }

  for (const btn of preview.querySelectorAll(".note-code-copy")) {
    btn.addEventListener("click", () => {
      const snippet = btn.dataset.copyCode || "";
      copy(snippet, "Copied code snippet");
      const prev = btn.textContent;
      btn.textContent = "Copied ✓";
      setTimeout(() => {
        btn.textContent = prev;
      }, 1200);
    });
  }

  const outline = $("notes-outline");
  if (headings.length >= 3) {
    outline.hidden = false;
    const label = el("span", "notes-outline-label", "Outline");
    const chips = headings.map((h) => {
      const btn = el("button", "notes-outline-chip", h.text);
      btn.type = "button";
      btn.addEventListener("click", () => {
        if (notesState.mode === "edit") setNotesMode("read");
        const target = document.getElementById(h.id);
        target?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      return btn;
    });
    outline.replaceChildren(label, ...chips);
  } else {
    outline.hidden = true;
    outline.replaceChildren();
  }
}

function scheduleNoteAutosave() {
  updateNotesFooter({ dirty: true });
  if (notesState.conflict) return;
  clearTimeout(notesState.autosaveTimer);
  notesState.autosaveTimer = setTimeout(() => {
    notesState.autosaveTimer = null;
    saveActiveNote({ immediate: false });
  }, 1200);
}

const queuePlainNoteSave = serializeNoteSave(persistActiveNote);

function saveActiveNote({ immediate = false } = {}) {
  clearTimeout(notesState.autosaveTimer);
  notesState.autosaveTimer = null;
  return queuePlainNoteSave(notesState.generation, immediate);
}

async function persistActiveNote(generation, immediate) {
  const { pageId, workspaceId } = notesState;
  const isCurrent = () => notesState.generation === generation;
  if (!isCurrent() || !pageId || !workspaceId) return true;
  if (notesState.conflict && !immediate) return false;
  const text = $("notes-editor").value;
  if (!notesState.conflict && text === notesState.lastSavedText) {
    updateNotesFooter({ dirty: false });
    return true;
  }
  if (noteByteLength(text) > MAX_NOTE_BYTES) {
    $("notes-error").textContent = `Page note exceeds the ${
      MAX_NOTE_BYTES / 1024
    } KiB limit.`;
    updateNotesFooter({ dirty: true });
    return false;
  }

  notesState.saving = true;
  $("notes-error").textContent = "";
  updateNotesFooter({ dirty: true });

  const expectedVersion = notesState.conflict && notesState.latestServerVersion
    ? notesState.latestServerVersion
    : state.version;
  const recordSnapshot = !notesState.sessionSnapshotRecorded;
  const endpoint = `/api/ws/${encodeURIComponent(workspaceId)}/pages/${
    encodeURIComponent(pageId)
  }`;

  try {
    const result = await apiRequest(
      endpoint,
      {
        method: "PATCH",
        auth: true,
        body: {
          version: expectedVersion,
          notesMarkdown: text,
          recordSnapshot,
        },
        fallbackError: "Could not save note.",
      },
    );

    if (!isCurrent()) return true;
    const savedPage = result.page;
    if (
      result.version &&
      (state.version === expectedVersion || notesState.conflict)
    ) {
      state.version = result.version;
    }
    const idx = findIndex(state.data, pageId);
    if (idx !== -1 && savedPage) {
      const localPage = state.data.tabs[idx];
      if (savedPage.notesMarkdown) {
        localPage.notesMarkdown = savedPage.notesMarkdown;
        localPage.noteUpdatedAt = savedPage.noteUpdatedAt;
      } else {
        delete localPage.notesMarkdown;
        delete localPage.noteUpdatedAt;
      }
      state.allTabs = state.data.tabs;
      syncWorkspaceSelection({ pushHistory: false });
    }
    const hadNoteBefore = notesState.lastSavedText.trim().length > 0;
    const hasNoteNow = text.trim().length > 0;
    notesState.lastSavedText = typeof savedPage?.notesMarkdown === "string"
      ? savedPage.notesMarkdown
      : "";
    notesState.updatedAt = savedPage?.noteUpdatedAt || null;
    notesState.sessionSnapshotRecorded = true;
    notesState.editCount += 1;
    notesState.conflict = false;
    notesState.latestServerVersion = null;
    notesState.latestServerNote = null;
    $("notes-conflict-banner").hidden = true;

    if (hadNoteBefore !== hasNoteNow) {
      render();
    }
    if (immediate) toast("Note saved");
    return true;
  } catch (error) {
    if (!isCurrent()) return true;
    if (error.status === 409) {
      notesState.conflict = true;
      $("notes-conflict-banner").hidden = false;
      try {
        const latest = await apiRequest(endpoint);
        if (!isCurrent()) return true;
        notesState.latestServerVersion = latest.version || null;
        notesState.latestServerNote =
          typeof latest.page?.notesMarkdown === "string"
            ? latest.page.notesMarkdown
            : "";
      } catch (fetchError) {
        if (isCurrent()) $("notes-error").textContent = fetchError.message;
      }
    } else {
      $("notes-error").textContent = error.message;
    }
    return false;
  } finally {
    if (isCurrent()) {
      notesState.saving = false;
      updateNotesFooter({
        dirty: $("notes-editor").value !== notesState.lastSavedText,
      });
    }
  }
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

async function openPageDetails(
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
  $("notes-drawer-url").textContent = tab.url || "";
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
function defaultPagePanel(tab) {
  const counts = state.credStatus?.pageCounts?.[tab.libraryId];
  if (counts?.loginCount) return "logins";
  if (hasNote(tab)) return "notes";
  return counts?.hasSensitiveNote ? "secure" : "logins";
}

async function closeNotesDrawer() {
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

$("notes-close-btn").addEventListener("click", () => closeNotesDrawer());
$("notes-backdrop").addEventListener("click", (event) => {
  if (event.target === $("notes-backdrop")) closeNotesDrawer();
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
let vuUnlockInFlight = false;
$("vu-unlock-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("vu-error").textContent = "";
  const mode = vaultUiState.unlockMode;
  const useTouchId = vaultUnlockUsesTouchId();
  if (mode === "passphrase" && !$("vu-totp-wrap").hidden) {
    if (!$("vu-passphrase").value) {
      $("vu-passphrase").focus();
      return;
    }
    if (!useTouchId && !/^\d{6}$/.test($("vu-totp").value)) {
      $("vu-totp").focus();
      return;
    }
  }
  if (vuUnlockInFlight) return;
  vuUnlockInFlight = true;
  if (useTouchId) {
    $("vu-submit").disabled = true;
    $("vu-submit").textContent = `Approve with ${PRESENCE_NAME}…`;
  }
  try {
    const payload = mode === "quick"
      ? { quickUnlock: true }
      : mode === "recovery"
      ? { recoveryKey: $("vu-recovery").value.trim() }
      : useTouchId
      ? { passphrase: $("vu-passphrase").value, userPresence: true }
      : {
        passphrase: $("vu-passphrase").value,
        totpCode: $("vu-totp").value.trim() || undefined,
      };
    const res = await vaultApi("/api/vault/unlock", payload, {
      requireToken: false,
    });
    vaultUiState.token = res.vaultToken;
    vaultUiState.unlocked = true;
    resetVaultIdleTimer();
    renderVaultLockButton();
    $("vu-passphrase").value = "";
    $("vu-totp").value = "";
    $("vu-recovery").value = "";
    await refreshVaultEntriesInApp();
    $("vault-unlock-dialog").close();
    renderPageCredentialPanels();
    toast("Local Vault unlocked");
    const cb = vaultUiState.onAfterUnlock;
    vaultUiState.onAfterUnlock = null;
    if (typeof cb === "function") cb();
  } catch (error) {
    $("vu-error").textContent = error.message;
    if (mode === "quick") {
      if (/passphrase/i.test(error.message) && state.credStatus) {
        state.credStatus.quickUnlockExpiresAt = null;
      }
      vaultUiState.unlockMode = "passphrase";
      updateVaultUnlockMode();
      $("vu-passphrase").focus();
    }
  } finally {
    vuUnlockInFlight = false;
    $("vu-submit").disabled = false;
    updateVaultUnlockMode();
  }
});
$("vu-init-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("vu-init-error").textContent = "";
  const pass = $("vu-init-pass").value;
  const confirm = $("vu-init-confirm").value;
  if (pass.length < 8) {
    $("vu-init-error").textContent =
      "Master passphrase must be at least 8 characters.";
    return;
  }
  if (pass !== confirm) {
    $("vu-init-error").textContent = "Passphrases do not match.";
    return;
  }
  try {
    const res = await vaultApi(
      "/api/vault/init",
      { passphrase: pass },
      { requireToken: false },
    );
    vaultUiState.token = res.vaultToken;
    vaultUiState.unlocked = true;
    if (res.status) state.credStatus = res.status;
    resetVaultIdleTimer();
    renderVaultLockButton();
    $("vu-init-pass").value = "";
    $("vu-init-confirm").value = "";
    await refreshVaultEntriesInApp();
    $("vu-title").textContent = "Save your recovery key";
    $("vu-init-form").hidden = true;
    $("vu-recovery-code").textContent = res.recoveryKey;
    $("vu-recovery-created").hidden = false;
    renderPageCredentialPanels();
  } catch (error) {
    $("vu-init-error").textContent = error.message;
  }
});
$("vu-copy-recovery").addEventListener("click", () => {
  navigator.clipboard.writeText($("vu-recovery-code").textContent || "").then(
    () => toast("Copied recovery key"),
  ).catch(() => {});
});
$("vu-recovery-done").addEventListener("click", () => {
  $("vu-recovery-code").textContent = "";
  $("vault-unlock-dialog").close();
  toast("Local Vault created and unlocked");
  const cb = vaultUiState.onAfterUnlock;
  vaultUiState.onAfterUnlock = null;
  if (typeof cb === "function") cb();
});

for (const btn of $("ve-kind-row").querySelectorAll("[data-ve-kind]")) {
  btn.addEventListener("click", () => {
    $("ve-kind").value = btn.dataset.veKind;
    updateVeFormFields();
  });
}
$("ve-adv-toggle").addEventListener("click", () => {
  setVeAdvOpen($("ve-adv-box").hidden);
});
$("ve-url").addEventListener("input", updateVeFormFields);
$("ve-page").addEventListener("change", updateVeFormFields);
$("ve-toggle-pw").addEventListener("click", () => {
  const show = $("ve-pass").type === "password";
  setAppPwVisible($("ve-pass"), $("ve-toggle-pw"), show, "password");
});
$("ve-gen-pw").addEventListener("click", async () => {
  $("ve-error").textContent = "";
  try {
    const res = await vaultApi("/api/vault/generate", {});
    const gen = res.generated;
    $("ve-pass").value = gen.value;
    setAppPwVisible($("ve-pass"), $("ve-toggle-pw"), true, "password");
    $("ve-entropy").textContent =
      `${gen.value.length} chars · ${gen.entropyBits} bits`;
    $("ve-entropy").hidden = false;
  } catch (error) {
    $("ve-error").textContent = error.message;
  }
});
$("ve-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("ve-error").textContent = "";
  const kind = $("ve-kind").value;
  const isNote = kind === "sensitive-note";
  const editId = $("ve-id").value || "";
  const rawUrl = $("ve-url").value.trim();
  const bindPageId = $("ve-page").value || "";
  if (!editId && !isNote && !$("ve-page-wrap").hidden && !bindPageId) {
    $("ve-error").textContent = "Choose a saved page for this login.";
    return;
  }
  if (!isNote && rawUrl && !rawUrl.startsWith("https://")) {
    $("ve-error").textContent = "Login URL must start with https://.";
    return;
  }
  const existing = editId
    ? vaultUiState.entries.find((e) => e.id === editId)
    : null;
  const approvedOrigins = existing?.approvedOrigins
    ? [...existing.approvedOrigins]
    : [];
  if (!isNote && rawUrl) {
    try {
      const u = new URL(rawUrl);
      const norm = u.port && u.port !== "443"
        ? `https://${u.hostname.toLowerCase()}:${u.port}`
        : `https://${u.hostname.toLowerCase()}`;
      if (!approvedOrigins.includes(norm)) approvedOrigins.push(norm);
    } catch {
      $("ve-error").textContent = "Enter a valid https:// login URL.";
      return;
    }
  }
  const rawLabel = isNote
    ? $("ve-note-label").value.trim()
    : $("ve-label").value.trim();
  const label = rawLabel || defaultVeLabel(kind, rawUrl, bindPageId);
  const rawPath = $("ve-path").value.trim();
  try {
    const res = await vaultApi("/api/vault/entries/upsert", {
      entry: {
        id: editId || ($("ve-form").dataset.draftId ??= crypto.randomUUID()),
        kind,
        label,
        username: isNote ? null : ($("ve-user").value.trim() || null),
        password: (isNote || kind === "sso")
          ? null
          : ($("ve-pass").value || null),
        secureNote: isNote ? ($("ve-note").value || null) : null,
        loginUrl: isNote ? null : (rawUrl || null),
        approvedOrigins: isNote ? [] : approvedOrigins,
        matchPathPrefix: isNote ? null : (rawPath || null),
        createdAt: "",
        updatedAt: "",
      },
      bindPageId: bindPageId || null,
      preferred: !editId && Boolean(bindPageId),
    });
    if (res?.status) state.credStatus = res.status;
    if (editId && editId === secureState.entryId) {
      const securePageId = secureState.pageId;
      clearSecureNote();
      secureState.pageId = securePageId;
    }
    await refreshVaultEntriesInApp();
    $("vault-entry-dialog").close();
    render();
    renderPageCredentialPanels();
    toast(editId ? "Updated entry in Local Vault" : "Saved to Local Vault");
  } catch (error) {
    $("ve-error").textContent = error.message;
  }
});
$("ve-delete-btn").addEventListener("click", async () => {
  const editId = $("ve-id").value;
  if (!editId) return;
  if (!vaultUiState.confirmDeleteArmed) {
    vaultUiState.confirmDeleteArmed = true;
    $("ve-delete-btn").textContent = "Confirm delete";
    return;
  }
  $("ve-error").textContent = "";
  try {
    const res = await vaultApi(
      `/api/vault/entries/${encodeURIComponent(editId)}/delete`,
      {},
    );
    if (res?.status) state.credStatus = res.status;
    vaultUiState.confirmDeleteArmed = false;
    if (editId && editId === secureState.entryId) {
      const securePageId = secureState.pageId;
      clearSecureNote();
      secureState.pageId = securePageId;
    }
    await refreshVaultEntriesInApp();
    $("vault-entry-dialog").close();
    render();
    renderPageCredentialPanels();
    toast("Deleted entry from Local Vault");
  } catch (error) {
    $("ve-error").textContent = error.message;
  }
});

// Authenticator app (TOTP) setup & disable inside Vault & Logins settings dialog
function renderTotpQr(qr) {
  const box = $("vault-totp-qr");
  if (!qr?.path) {
    box.replaceChildren();
    box.hidden = true;
    return;
  }
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${qr.size} ${qr.size}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("aria-hidden", "true");
  const bg = document.createElementNS(ns, "rect");
  bg.setAttribute("width", String(qr.size));
  bg.setAttribute("height", String(qr.size));
  bg.setAttribute("fill", "#fff");
  const modules = document.createElementNS(ns, "path");
  modules.setAttribute("d", qr.path);
  modules.setAttribute("fill", "#000");
  svg.append(bg, modules);
  box.replaceChildren(svg);
  box.hidden = false;
}

async function beginTotpSetupInSettings() {
  $("vault-totp-error").textContent = "";
  try {
    const res = await vaultApi("/api/vault/totp/begin", {});
    vaultUiState.pendingTotpSecret = res.secret;
    $("vault-totp-secret-code").textContent = res.secret.match(/.{1,4}/g).join(
      " ",
    );
    renderTotpQr(res.qr);
    $("vault-totp-setup-box").querySelector(".totp-manual").open = false;
    $("vault-totp-verify-code").value = "";
    $("vault-totp-setup-box").hidden = false;
    $("vault-totp-setup-btn").hidden = true;
    $("vault-totp-verify-code").focus();
  } catch (error) {
    toast(error.message);
  }
}
$("vault-totp-setup-btn").addEventListener("click", () => {
  ensureVaultUnlockedThen(() => beginTotpSetupInSettings());
});
$("vault-totp-copy-secret").addEventListener("click", () => {
  navigator.clipboard.writeText(vaultUiState.pendingTotpSecret || "").then(
    () => toast("Copied authenticator setup key"),
  ).catch(() => {});
});
$("vault-totp-cancel").addEventListener("click", () => {
  vaultUiState.pendingTotpSecret = "";
  renderTotpQr(null);
  $("vault-totp-secret-code").textContent = "";
  $("vault-totp-setup-box").hidden = true;
  $("vault-totp-setup-btn").hidden = false;
  $("vault-totp-verify-code").value = "";
  $("vault-totp-error").textContent = "";
});
$("vault-totp-setup-box").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("vault-totp-error").textContent = "";
  const code = $("vault-totp-verify-code").value.trim();
  if (!/^\d{6}$/.test(code)) {
    $("vault-totp-error").textContent =
      "Enter the 6-digit code from your authenticator app.";
    return;
  }
  try {
    const res = await vaultApi("/api/vault/totp/enable", {
      secret: vaultUiState.pendingTotpSecret,
      code,
    });
    if (res?.status) state.credStatus = res.status;
    vaultUiState.pendingTotpSecret = "";
    renderTotpQr(null);
    $("vault-totp-secret-code").textContent = "";
    $("vault-totp-setup-box").hidden = true;
    $("vault-totp-verify-code").value = "";
    renderVaultSettingsDialog();
    toast("Authenticator app (TOTP) enabled");
  } catch (error) {
    $("vault-totp-error").textContent = error.message;
  }
});
$("vault-totp-disable-btn").addEventListener("click", () => {
  ensureVaultUnlockedThen(async () => {
    try {
      const res = await vaultApi("/api/vault/totp/disable", {});
      if (res?.status) state.credStatus = res.status;
      renderVaultSettingsDialog();
      toast("Authenticator app (TOTP) disabled");
    } catch (error) {
      toast(error.message);
    }
  });
});
$("vault-touchid-btn").addEventListener("click", () => {
  const turnOn = !state.credStatus?.touchIdEnabled;
  ensureVaultUnlockedThen(async () => {
    const btn = $("vault-touchid-btn");
    btn.disabled = true;
    if (turnOn) btn.textContent = "Approve…";
    try {
      const res = await vaultApi(
        turnOn ? "/api/vault/touchid/enable" : "/api/vault/touchid/disable",
        {},
      );
      if (res?.status) state.credStatus = res.status;
      toast(
        turnOn
          ? `${PRESENCE_NAME} unlock turned on`
          : `${PRESENCE_NAME} unlock turned off`,
      );
    } catch (error) {
      toast(error.message);
    } finally {
      btn.disabled = false;
      renderVaultSettingsDialog();
    }
  });
});
$("builtin-open-setup-btn").addEventListener("click", () => {
  openVaultUnlockDialog();
});
$("page-tab-edit").addEventListener("click", () => setDetailsPanel("page"));
$("page-tab-notes").addEventListener("click", () => setDetailsPanel("notes"));
$("page-tab-secure").addEventListener("click", () => setDetailsPanel("secure"));
$("page-tab-logins").addEventListener("click", () => setDetailsPanel("logins"));
$("pane-page-remove").addEventListener("click", () => {
  const tab = activeNoteTab();
  if (tab) openRemove(tab);
});
$("pane-page-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const tab = activeNoteTab();
  if (!tab) return;
  $("pane-page-error").textContent = "";
  const title = $("pane-page-title").value.trim();
  const url = $("pane-page-url").value.trim();
  const workspaceId = $("pane-page-workspace").value || tab.workspaceId;
  const category = canonicalEditorCategory(
    workspaceId,
    $("pane-page-category").value,
  );
  if (!title || !category) {
    $("pane-page-error").textContent = "A title and category are required.";
    return;
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    $("pane-page-error").textContent =
      "Enter a full URL, such as https://example.com.";
    return;
  }
  if (
    tab.url !== url && !["http:", "https:"].includes(parsed.protocol)
  ) {
    $("pane-page-error").textContent =
      "New URLs must start with http:// or https://.";
    return;
  }
  const next = structuredClone(state.data);
  const idx = findIndex(next, tab.libraryId);
  if (idx < 0) return;
  const page = next.tabs[idx];
  const formTags = $("pane-page-tags").value.split(",").map((t) => t.trim())
    .filter(Boolean);
  const nextPageSetting = !$("pane-page-open-target-wrap").hidden
    ? decodeOpenSetting($("pane-page-open-target").value)
    : normalizeOpenSetting(page.openTarget);
  if (
    nextPageSetting !== null &&
    nextPageSetting !== SYSTEM_TARGET_VALUE &&
    !isOpenTargetAvailable(
      nextPageSetting,
      state.browsers,
      state.browsersLoaded,
    )
  ) {
    $("pane-page-error").textContent =
      "Choose an available profile or switch to Inherit before saving.";
    return;
  }
  Object.assign(page, {
    workspaceId,
    title,
    url,
    category,
    tags: [...new Set(formTags)],
  });
  if (nextPageSetting === null) delete page.openTarget;
  else page.openTarget = nextPageSetting;
  delete page.pinned;
  try {
    await save(next, "Page updated");
    notesState.workspaceId = workspaceId;
    $("notes-drawer-title").textContent = title;
    $("notes-drawer-url").textContent = url;
    const pills = [];
    const ws = workspaceById(workspaceId);
    if (ws && state.workspaces.length > 1) {
      const wsPill = el("span", "notes-meta-pill");
      wsPill.append(workspaceDot(ws), el("span", "", ws.name));
      pills.push(wsPill);
    }
    if (category) {
      const catPill = el("span", "notes-meta-pill");
      catPill.append(dot(category), el("span", "", category));
      pills.push(catPill);
    }
    $("notes-meta-pills").replaceChildren(...pills);
    renderPageCredentialPanels();
  } catch (error) {
    $("pane-page-error").textContent = error.message;
  }
});
$("cred-provider-builtin").addEventListener("click", () => {
  updateCredentialConfig({ provider: "built-in" });
});
$("cred-provider-external").addEventListener("click", () => {
  updateCredentialConfig({ provider: "external" });
});
$("cred-manager-select").addEventListener("change", () => {
  updateCredentialConfig({
    provider: "external",
    externalManager: $("cred-manager-select").value,
  });
});
$("logins-override-select").addEventListener("change", () => {
  const val = $("logins-override-select").value;
  notesState.profileOverride = val ? val : null;
  $("logins-error").textContent = "";
});
for (const btn of document.querySelectorAll("[data-copy-cli]")) {
  btn.addEventListener("click", () => {
    navigator.clipboard.writeText(btn.dataset.copyCli || "").then(() => {
      toast("Copied command");
    }).catch(() => {});
  });
}
$("builtin-refresh-status").addEventListener("click", () => {
  loadCredentialStatus().then(() => {
    renderVaultSettingsDialog();
    toast("Refreshed vault status");
  });
});
$("ext-link-kind").addEventListener("change", () => {
  $("ext-link-url-wrap").hidden = $("ext-link-kind").value === "sensitive-note";
});
$("external-link-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!notesState.pageId) return;
  $("logins-error").textContent = "";
  const kind = $("ext-link-kind").value;
  const label = $("ext-link-label").value.trim();
  const loginUrl = kind === "sensitive-note"
    ? null
    : $("ext-link-url").value.trim();
  const managerItemUri = $("ext-link-uri").value.trim() || null;
  const preferred = $("ext-link-preferred").checked;
  try {
    const res = await apiRequest("/api/credentials/external-links", {
      method: "POST",
      auth: true,
      body: {
        pageId: notesState.pageId,
        kind,
        manager: state.credStatus?.externalManager || "keepassxc",
        label,
        loginUrl,
        managerItemUri,
        preferred,
      },
      fallbackError: "Could not save association.",
    });
    if (res?.status) state.credStatus = res.status;
    notesState.externalLinks = await loadPageExternalLinks(notesState.pageId);
    $("ext-link-label").value = "";
    $("ext-link-uri").value = "";
    $("ext-link-preferred").checked = false;
    $("external-link-details").open = false;
    render();
    renderPageCredentialPanels();
    toast("Saved password manager association");
  } catch (error) {
    $("logins-error").textContent = error.message;
  }
});
$("notes-conflict-keep").addEventListener("click", () => {
  $("notes-conflict-banner").hidden = true;
  saveActiveNote({ immediate: true });
});
$("notes-conflict-reload").addEventListener("click", () => {
  if (notesState.latestServerVersion) {
    state.version = notesState.latestServerVersion;
  }
  const nextNote = notesState.latestServerNote ?? "";
  $("notes-editor").value = nextNote;
  notesState.lastSavedText = nextNote;
  notesState.conflict = false;
  $("notes-conflict-banner").hidden = true;
  renderNotesPreviewAndOutline();
  updateNotesFooter({ dirty: false });
  toast("Reloaded latest saved note");
});
$("notes-copy-md").addEventListener("click", () => {
  copy($("notes-editor").value, "Copied Markdown");
});
$("notes-export-md").addEventListener("click", () => {
  const tab = activeNoteTab();
  const text = $("notes-editor").value;
  const blob = new Blob([text], { type: "text/markdown; charset=utf-8" });
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = noteDownloadFilename(tab);
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
  toast(`Exported ${a.download}`);
});

function notesEdited() {
  scheduleNoteAutosave();
  if (notesState.mode === "split") renderNotesPreviewAndOutline();
}

const MARKDOWN_EDITORS = {
  "notes-editor": {
    onEdit: notesEdited,
    onSave: () => saveActiveNote({ immediate: true }),
  },
  "secure-editor": { onEdit: secureEdited, onSave: () => flushSecureSave() },
};

for (const btn of document.querySelectorAll(".notes-md-toolbar [data-md]")) {
  btn.addEventListener("click", () => {
    const editorId = btn.closest(".notes-md-toolbar").dataset.editor;
    const ta = $(editorId);
    const next = applyMarkdownEdit(
      ta.value,
      ta.selectionStart,
      ta.selectionEnd,
      btn.dataset.md,
    );
    ta.value = next.text;
    ta.focus();
    ta.setSelectionRange(next.selectionStart, next.selectionEnd);
    MARKDOWN_EDITORS[editorId].onEdit();
  });
}

// Shared Markdown editing: shortcut formatting, URL paste-to-link, list continuation, save.
function wireMarkdownEditor(ta, { onEdit, onSave }) {
  ta.addEventListener("paste", (event) => {
    const pasted = (event.clipboardData || globalThis.clipboardData)?.getData(
      "text",
    );
    const wrapped = wrapUrlPaste(
      ta.value,
      ta.selectionStart,
      ta.selectionEnd,
      pasted,
    );
    if (wrapped) {
      event.preventDefault();
      ta.value = wrapped.text;
      ta.setSelectionRange(wrapped.cursor, wrapped.cursor);
      onEdit();
    }
  });
  ta.addEventListener("keydown", (event) => {
    const mod = event.metaKey || event.ctrlKey;
    if (mod && !event.altKey) {
      const k = event.key.toLowerCase();
      const map = { b: "bold", i: "italic", k: "link" };
      const action = map[k] || (event.shiftKey && k === "d" ? "dated" : null);
      if (action) {
        event.preventDefault();
        const next = applyMarkdownEdit(
          ta.value,
          ta.selectionStart,
          ta.selectionEnd,
          action,
        );
        ta.value = next.text;
        ta.setSelectionRange(next.selectionStart, next.selectionEnd);
        onEdit();
        return;
      }
      if (event.key === "Enter" || k === "s") {
        event.preventDefault();
        onSave();
        return;
      }
    }
    if (event.key === "Enter" && !mod && !event.shiftKey) {
      const next = continueListOnEnter(
        ta.value,
        ta.selectionStart,
        ta.selectionEnd,
      );
      if (next) {
        event.preventDefault();
        ta.value = next.text;
        ta.setSelectionRange(next.cursor, next.cursor);
        onEdit();
      }
    }
  });
}

for (const [id, handlers] of Object.entries(MARKDOWN_EDITORS)) {
  wireMarkdownEditor($(id), handlers);
}

$("notes-editor").addEventListener("input", notesEdited);
$("notes-editor").addEventListener("blur", () => {
  if (notesState.autosaveTimer && !notesState.conflict) {
    saveActiveNote({ immediate: false });
  }
});

function truncateSnapshotLabel(label, max = 120) {
  const chars = [...label];
  if (chars.length <= max) return label;
  return `${chars.slice(0, max - 1).join("")}…`;
}

function updateRenameDialogState() {
  const from = state.renamingCategory || currentCategory();
  const sourceWsId = state.renamingWorkspaceId ||
    singleEffectiveWorkspace()?.id;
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

  const count =
    state.allTabs.filter((tab) =>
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
    const targetName = $("category-new-ws-name").value.trim() ||
      "a new library";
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
        ? `Moves ${countLabel} from “${
          sourceWs?.name || "current"
        }” to “${destWs.name}” as “${name}”.`
        : `Moves ${countLabel} from “${
          sourceWs?.name || "current"
        }” to “${destWs.name}”.`;
    }
  } else if (renamingCat && destHasCat) {
    saveBtn.textContent = "Merge categories";
    note.textContent =
      `Merges all ${countLabel} from “${from}” into existing “${name}” in “${
        sourceWs?.name || "this library"
      }”.`;
  } else {
    saveBtn.textContent = "Save";
    note.textContent =
      "Rename this category or move all its pages to another library. Using an existing category name merges the two.";
  }

  const catOpenWrap = $("cat-open-target-wrap");
  if (catOpenWrap && !catOpenWrap.hidden) {
    const catSelect = $("cat-open-target");
    const targetLib = isNewWs ? null : (destWs || sourceWs);
    const libTarget = normalizeOpenTarget(targetLib?.openTarget);
    const libLabel = targetLib?.name ||
      ($("category-new-ws-name").value.trim() || "new library");
    const inheritOpt = catSelect.querySelector(
      `option[value="${INHERIT_TARGET_VALUE}"]`,
    );
    if (inheritOpt) {
      inheritOpt.textContent = `Inherit · ${
        formatOpenTargetShort(libTarget, state.browsers)
      } (from ${libLabel} library)`;
    }
    const libMissing = !isOpenTargetAvailable(
      libTarget,
      state.browsers,
      state.browsersLoaded,
    );
    const help = $("cat-open-help");
    catSelect.disabled = destHasCat;
    if (destHasCat && targetLib) {
      const destCatSetting = getCategoryOpenSetting(targetLib, name);
      const destCatTarget = destCatSetting === SYSTEM_TARGET_VALUE
        ? null
        : destCatSetting;
      const destCatMissing = destCatSetting !== null &&
        !isOpenTargetAvailable(
          destCatTarget,
          state.browsers,
          state.browsersLoaded,
        );
      renderOpenChain($("cat-open-chain"), [
        {
          label: "Library",
          value: formatOpenTargetShort(libTarget, state.browsers) +
            (libMissing ? " (not found)" : ""),
          target: libTarget,
          showDot: true,
          active: destCatSetting === null,
          warn: libMissing,
        },
        {
          label: `“${name}”`,
          value: destCatSetting === null
            ? "Inherit"
            : formatOpenTargetShort(destCatTarget, state.browsers) +
              (destCatMissing ? " (not found)" : ""),
          target: destCatTarget,
          showDot: destCatSetting !== null,
          active: destCatSetting !== null,
          warn: destCatMissing,
        },
      ]);
      catOpenWrap.classList.toggle("is-warn", destCatMissing);
      help.textContent =
        `Merging keeps “${name}”’s existing setting. Pages with their own setting keep it.`;
    } else {
      const setting = decodeOpenSetting(catSelect.value);
      const catTarget = setting === SYSTEM_TARGET_VALUE ? null : setting;
      const catMissing = setting !== null &&
        !isOpenTargetAvailable(catTarget, state.browsers, state.browsersLoaded);
      renderOpenChain($("cat-open-chain"), [
        {
          label: "Library",
          value: formatOpenTargetShort(libTarget, state.browsers) +
            (libMissing ? " (not found)" : ""),
          target: libTarget,
          showDot: true,
          active: setting === null,
          warn: libMissing,
        },
        {
          label: "Category",
          value: setting === null
            ? "Inherit"
            : formatOpenTargetShort(catTarget, state.browsers) +
              (catMissing ? " (not found)" : ""),
          target: catTarget,
          showDot: setting !== null,
          active: setting !== null,
          warn: catMissing,
        },
      ]);
      catOpenWrap.classList.toggle("is-warn", catMissing);
      const catTabs = state.allTabs.filter((tab) =>
        tab.workspaceId === sourceWsId && tab.category === from
      );
      const following = catTabs.filter((t) =>
        normalizeOpenSetting(t.openTarget) === null
      ).length;
      const own = catTabs.length - following;
      const effectiveTarget = setting === null ? libTarget : catTarget;
      help.textContent = `${following} ${
        following === 1 ? "page" : "pages"
      } will open in ${
        formatOpenTargetShort(effectiveTarget, state.browsers)
      }.${
        own
          ? ` ${
            own === 1 ? "1 page keeps its" : `${own} pages keep their`
          } own setting.`
          : ""
      } Renaming or moving keeps this setting.`;
    }
  }
}

function openEditCategoryDialog(
  name = currentCategory(),
  workspaceId = null,
  { focusOpensIn = false } = {},
) {
  const targetWsId = workspaceId || singleEffectiveWorkspace()?.id;
  if (!name || !targetWsId) return;
  const ws = workspaceById(targetWsId);
  const count =
    state.allTabs.filter((tab) =>
      tab.workspaceId === targetWsId && tab.category === name
    ).length;
  state.renamingCategory = name;
  state.renamingWorkspaceId = targetWsId;
  $("rename-dialog-title").textContent = "Edit category";
  $("rename-dialog-sub").textContent = ws
    ? `${count} ${count === 1 ? "page" : "pages"} in “${ws.name}”`
    : `${count} ${count === 1 ? "page" : "pages"}`;
  $("category-name").value = name;
  $("category-name").readOnly = false;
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
  const currentCatSetting = getCategoryOpenSetting(ws, name);
  populateOpenSettingSelect($("cat-open-target"), currentCatSetting, {
    inheritLabel: "Inherit",
  });
  $("cat-open-target-wrap").hidden = !state.browsers.length &&
    currentCatSetting === null && !normalizeOpenTarget(ws?.openTarget);
  renderBrowserPermissionNote($("cat-open-target-note"));
  $("rename-error").textContent = "";
  updateRenameDialogState();
  showDialog("rename-dialog");
  if (focusOpensIn && !$("cat-open-target-wrap").hidden) {
    $("cat-open-target").focus();
  }
}

$("category-name").addEventListener("input", updateRenameDialogState);
$("category-workspace").addEventListener("change", () => {
  updateRenameDialogState();
  if ($("category-workspace").value === NEW_WORKSPACE_OPTION) {
    $("category-new-ws-name").focus();
  }
});
$("category-new-ws-name").addEventListener("input", updateRenameDialogState);
$("cat-open-target").addEventListener("change", updateRenameDialogState);

handleForm("rename-form", "rename-dialog", "rename-error", async () => {
  const from = state.renamingCategory || currentCategory();
  const sourceWsId = state.renamingWorkspaceId ||
    singleEffectiveWorkspace()?.id;
  const name = $("category-name").value.trim();
  if (!name) throw new Error("A category name is required.");
  if ([...name].length > 160) {
    throw new Error("Category names can be at most 160 characters.");
  }
  const destVal = $("category-workspace").value || sourceWsId;
  const isNewWs = destVal === NEW_WORKSPACE_OPTION;
  const movingLib = Boolean(destVal) && destVal !== sourceWsId;
  const renamingCat = name !== from;
  const srcWsCurrent = sourceWsId ? workspaceById(sourceWsId) : null;
  const prevCatSetting = getCategoryOpenSetting(srcWsCurrent, from);
  const nextCatSetting = !$("cat-open-target-wrap").hidden &&
      !$("cat-open-target").disabled
    ? decodeOpenSetting($("cat-open-target").value)
    : prevCatSetting;
  const targetChanged = encodeOpenSetting(nextCatSetting) !==
    encodeOpenSetting(prevCatSetting);
  if (!movingLib && !renamingCat && !targetChanged) {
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
      throw new Error(
        `A library named “${duplicateName.name}” already exists.`,
      );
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

  const mergedIntoExisting = !isNewWs && (movingLib || renamingCat) &&
    next.tabs.some((tab) =>
      tab.workspaceId === destWsId && tab.category === name
    );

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
  transferCategoryOpenTarget(srcWsObj, dstWsObj, from, name, {
    mergedIntoExisting,
    nextSetting: nextCatSetting,
  });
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
  const wasPinnedInSrc = isCategoryPinnedInWorkspace(srcWsObj, from);
  if (wasPinnedInSrc && srcWsObj) {
    if (!movingLib) {
      srcWsObj.pinnedCategories = [
        ...new Set(
          workspacePinnedCategories(srcWsObj).map((c) => c === from ? name : c),
        ),
      ];
    } else {
      const remaining = workspacePinnedCategories(srcWsObj).filter((c) =>
        c !== from
      );
      if (remaining.length) srcWsObj.pinnedCategories = remaining;
      else delete srcWsObj.pinnedCategories;
      if (dstWsObj) {
        const dstPinned = workspacePinnedCategories(dstWsObj);
        if (!dstPinned.includes(name)) {
          dstWsObj.pinnedCategories = [...dstPinned, name];
        }
      }
    }
  }

  const countText = `${movedCount} ${movedCount === 1 ? "page" : "pages"}`;
  const toastMsg = isNewWs
    ? `Created “${destWsName}” and moved “${name}” (${countText})`
    : movingLib
    ? `Moved “${name}” to “${destWsName}” (${countText})`
    : renamingCat
    ? `Renamed to ${name}`
    : `Updated “${name}”`;
  const snapshotLabel = movingLib
    ? truncateSnapshotLabel(
      renamingCat
        ? `Before moving “${from}” → “${name}” in ${destWsName}`
        : `Before moving “${from}” → ${destWsName}`,
    )
    : renamingCat
    ? truncateSnapshotLabel(`Before renaming “${from}” → “${name}”`)
    : truncateSnapshotLabel(`Before updating “${from}”`);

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
  const targetWsId = state.renamingWorkspaceId ||
    singleEffectiveWorkspace()?.id;
  if (!from || !targetWsId) return;
  const ws = workspaceById(targetWsId);
  const count = state.allTabs.filter((tab) =>
    tab.workspaceId === targetWsId && tab.category === from
  ).length;
  if ($("rename-dialog").open) {
    $("rename-dialog").close();
  }
  $("delete-cat-title").textContent = `Delete “${from}”?`;
  $("delete-cat-desc").textContent = ws
    ? `This deletes all ${count} ${
      count === 1 ? "page" : "pages"
    } in “${from}” from “${ws.name}”.`
    : `This deletes all ${count} ${
      count === 1 ? "page" : "pages"
    } in “${from}”.`;
  $("delete-cat-submit").textContent = `Delete ${count} ${
    count === 1 ? "page" : "pages"
  }`;
  $("delete-cat-error").textContent = "";
  showDialog("delete-category-dialog");
});

handleForm(
  "delete-category-form",
  "delete-category-dialog",
  "delete-cat-error",
  async () => {
    const from = state.renamingCategory;
    const targetWsId = state.renamingWorkspaceId ||
      singleEffectiveWorkspace()?.id;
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
    if (wsObj) {
      setCategoryOpenSetting(wsObj, from, null);
      if (Array.isArray(wsObj.categoryOrder)) {
        wsObj.categoryOrder = wsObj.categoryOrder.filter((c) => c !== from);
      }
      if (Array.isArray(wsObj.pinnedCategories)) {
        const remaining = workspacePinnedCategories(wsObj).filter((c) =>
          c !== from
        );
        if (remaining.length) wsObj.pinnedCategories = remaining;
        else delete wsObj.pinnedCategories;
      }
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

let dragCatState = null;

function reorderCategoryCounts(workspaceId) {
  const counts = new Map();
  for (const tab of state.allTabs) {
    if (tab.workspaceId !== workspaceId) continue;
    counts.set(tab.category, (counts.get(tab.category) ?? 0) + 1);
  }
  return counts;
}

function buildReorderCategoryRow(name, idx, group, counts, listEl) {
  const isPinned = group === "pinned";
  const arr = isPinned ? state.reorderingPinned : state.reorderingCategories;
  const li = el(
    "li",
    isPinned ? "reorder-cat-row is-pinned" : "reorder-cat-row",
  );
  li.draggable = true;
  li.dataset.group = group;
  li.dataset.index = String(idx);

  li.addEventListener("dragstart", (event) => {
    dragCatState = { group, index: idx };
    li.classList.add("is-dragging");
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", `${group}:${idx}`);
    }
  });
  li.addEventListener("dragend", () => {
    dragCatState = null;
    for (const node of listEl.querySelectorAll(".reorder-cat-row")) {
      node.classList.remove("is-dragging", "is-drag-over");
    }
  });
  li.addEventListener("dragover", (event) => {
    if (
      !dragCatState ||
      dragCatState.group !== group ||
      dragCatState.index === idx
    ) {
      return;
    }
    event.preventDefault();
    li.classList.add("is-drag-over");
  });
  li.addEventListener("dragleave", () => {
    li.classList.remove("is-drag-over");
  });
  li.addEventListener("drop", (event) => {
    event.preventDefault();
    li.classList.remove("is-drag-over");
    if (
      !dragCatState ||
      dragCatState.group !== group ||
      dragCatState.index === idx
    ) {
      return;
    }
    const [moved] = arr.splice(dragCatState.index, 1);
    arr.splice(idx, 0, moved);
    dragCatState = null;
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

  const pinBtn = el(
    "button",
    isPinned ? "reorder-cat-pin is-pinned" : "reorder-cat-pin",
  );
  pinBtn.type = "button";
  pinBtn.dataset.tip = isPinned ? `Unpin “${name}”` : `Pin “${name}” to top`;
  pinBtn.setAttribute(
    "aria-label",
    isPinned ? `Unpin ${name}` : `Pin ${name} to top`,
  );
  pinBtn.setAttribute("aria-pressed", String(isPinned));
  pinBtn.append(iconSvg("pin"));
  pinBtn.addEventListener("click", () => {
    if (isPinned) {
      state.reorderingPinned.splice(idx, 1);
      state.reorderingCategories.unshift(name);
    } else {
      state.reorderingCategories.splice(idx, 1);
      state.reorderingPinned.push(name);
    }
    renderReorderCategoriesList();
  });

  const arrows = el("span", "reorder-cat-arrows");
  const upBtn = el("button", "reorder-cat-arrow", "↑");
  upBtn.type = "button";
  upBtn.dataset.tip = `Move “${name}” up`;
  upBtn.setAttribute("aria-label", `Move ${name} up`);
  upBtn.disabled = idx === 0;
  upBtn.addEventListener("click", () => {
    if (idx === 0) return;
    [arr[idx - 1], arr[idx]] = [arr[idx], arr[idx - 1]];
    renderReorderCategoriesList();
  });

  const downBtn = el("button", "reorder-cat-arrow", "↓");
  downBtn.type = "button";
  downBtn.dataset.tip = `Move “${name}” down`;
  downBtn.setAttribute("aria-label", `Move ${name} down`);
  downBtn.disabled = idx === arr.length - 1;
  downBtn.addEventListener("click", () => {
    if (idx >= arr.length - 1) return;
    [arr[idx + 1], arr[idx]] = [arr[idx], arr[idx + 1]];
    renderReorderCategoriesList();
  });

  arrows.append(upBtn, downBtn);
  li.append(grip, dot(name), label, countEl, pinBtn, arrows);
  return li;
}

function renderReorderCategoriesList() {
  const list = $("reorder-cats-list");
  const wsId = state.reorderingWorkspaceId;
  const counts = wsId ? reorderCategoryCounts(wsId) : new Map();
  const nodes = [];

  if (state.reorderingPinned.length) {
    const pinnedHead = el("li", "reorder-cat-section", "Pinned");
    pinnedHead.setAttribute("role", "presentation");
    nodes.push(pinnedHead);
    state.reorderingPinned.forEach((name, idx) => {
      nodes.push(buildReorderCategoryRow(name, idx, "pinned", counts, list));
    });
    if (state.reorderingCategories.length) {
      const otherHead = el("li", "reorder-cat-section", "Other categories");
      otherHead.setAttribute("role", "presentation");
      nodes.push(otherHead);
    }
  }
  state.reorderingCategories.forEach((name, idx) => {
    nodes.push(buildReorderCategoryRow(name, idx, "unpinned", counts, list));
  });

  list.replaceChildren(...nodes);
}

function openReorderCategoriesDialog(
  workspaceId = singleEffectiveWorkspace()?.id,
) {
  const ws = workspaceId ? workspaceById(workspaceId) : null;
  if (!ws) return;
  const counts = reorderCategoryCounts(ws.id);
  const names = [...counts.keys()];
  if (names.length < 2) {
    toast("Add at least two categories to order them");
    return;
  }
  const explicitOrder = Array.isArray(ws.categoryOrder) ? ws.categoryOrder : [];
  const pinnedList = workspacePinnedCategories(ws).filter((name) =>
    counts.has(name)
  );
  const pinnedSet = new Set(pinnedList);
  const unpinnedNames = names.filter((name) => !pinnedSet.has(name));
  state.reorderingWorkspaceId = ws.id;
  state.reorderingPinned = [...pinnedList];
  state.reorderingCategories = sortCategoryNames(
    unpinnedNames,
    counts,
    "custom",
    explicitOrder,
  );
  $("reorder-cats-title").textContent = "Order categories";
  $("reorder-cats-sub").textContent =
    `${names.length} categories in “${ws.name}”`;
  $("reorder-cats-error").textContent = "";
  renderReorderCategoriesList();
  showDialog("reorder-categories-dialog");
}

$("reorder-cats-az").addEventListener("click", () => {
  state.reorderingCategories = sortCategoryNames(
    [...state.reorderingCategories],
    null,
    "name-asc",
  );
  renderReorderCategoriesList();
});
$("reorder-cats-count").addEventListener("click", () => {
  const counts = state.reorderingWorkspaceId
    ? reorderCategoryCounts(state.reorderingWorkspaceId)
    : new Map();
  state.reorderingCategories = sortCategoryNames(
    [...state.reorderingCategories],
    counts,
    "count-desc",
  );
  renderReorderCategoriesList();
});
$("reorder-cats-reset").addEventListener("click", () => {
  state.reorderingCategories = sortCategoryNames(
    [...state.reorderingCategories],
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
    if (state.reorderingPinned.length) {
      ws.pinnedCategories = [...state.reorderingPinned];
    } else {
      delete ws.pinnedCategories;
    }
    ws.categoryOrder = [
      ...state.reorderingPinned,
      ...state.reorderingCategories,
    ];
    state.categorySort = "custom";
    saveViewPrefs();
    await save(next, "Category order updated", { skipSnapshot: true });
    state.reorderingWorkspaceId = null;
  },
);

let dragPageState = null;

function decoratePageOrderRow(rowEl, tab) {
  const index = state.reorderingPageIds.indexOf(tab.libraryId);
  if (index < 0) return;
  rowEl.draggable = true;
  rowEl.dataset.pageOrderId = tab.libraryId;

  rowEl.addEventListener("dragstart", (event) => {
    dragPageState = index;
    rowEl.classList.add("is-page-dragging");
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", tab.libraryId);
    }
  });
  rowEl.addEventListener("dragend", () => {
    dragPageState = null;
    for (const node of $("results").querySelectorAll(".row")) {
      node.classList.remove("is-page-dragging", "is-page-drag-over");
    }
  });
  rowEl.addEventListener("dragover", (event) => {
    if (dragPageState === null || dragPageState === index) return;
    event.preventDefault();
    rowEl.classList.add("is-page-drag-over");
  });
  rowEl.addEventListener("dragleave", () => {
    rowEl.classList.remove("is-page-drag-over");
  });
  rowEl.addEventListener("drop", (event) => {
    event.preventDefault();
    rowEl.classList.remove("is-page-drag-over");
    if (dragPageState === null || dragPageState === index) return;
    movePageOrderId(dragPageState, index);
  });

  const grip = el("span", "page-order-grip", "⋮⋮");
  grip.setAttribute("aria-hidden", "true");
  rowEl.prepend(grip);

  const move = (direction) => {
    const target = index + direction;
    if (target < 0 || target >= state.reorderingPageIds.length) return;
    movePageOrderId(index, target);
  };
  const controls = el("span", "page-order-controls");
  const up = el("button", "page-order-btn", "↑");
  up.type = "button";
  up.dataset.tip = `Move “${tab.title || tab.url}” up`;
  up.setAttribute("aria-label", `Move ${tab.title || tab.url} up`);
  up.disabled = index === 0;
  up.addEventListener("click", () => move(-1));
  const down = el("button", "page-order-btn", "↓");
  down.type = "button";
  down.dataset.tip = `Move “${tab.title || tab.url}” down`;
  down.setAttribute("aria-label", `Move ${tab.title || tab.url} down`);
  down.disabled = index === state.reorderingPageIds.length - 1;
  down.addEventListener("click", () => move(1));
  controls.append(up, down);
  rowEl.append(controls);
}

function movePageOrderId(from, to) {
  const [moved] = state.reorderingPageIds.splice(from, 1);
  state.reorderingPageIds.splice(to, 0, moved);
  dragPageState = null;
  render();
}

function beginPageOrder(workspaceId, categoryName) {
  const ws = workspaceById(workspaceId);
  const tabs = state.allTabs.filter((tab) =>
    tab.workspaceId === workspaceId && tab.category === categoryName
  );
  if (!ws) return;
  if (tabs.length < 2) {
    toast("Add at least two pages to order them");
    return;
  }
  $("q").value = state.query = "";
  state.filterTokens = [];
  state.categories = [categoryName];
  state.pinnedOnly = false;
  state.dupesOnly = false;
  state.pageOrderPreviousViewMode = state.viewMode;
  state.viewMode = "pages";
  state.reorderingPageWorkspaceId = workspaceId;
  state.reorderingPageCategory = categoryName;
  state.reorderingPageIds = tabs.map((tab) => tab.libraryId);
  state.selected = 0;
  syncQueryParam();
  syncUrl({ pushHistory: true });
  render();
  $("main").scrollTop = 0;
}

$("page-order-cancel").addEventListener("click", () => {
  resetPageOrderState();
  render();
});

$("page-order-save").addEventListener("click", async () => {
  const workspaceId = state.reorderingPageWorkspaceId;
  const category = state.reorderingPageCategory;
  if (!workspaceId || !category) return;
  const next = structuredClone(state.data);
  const desired = new Map(
    state.reorderingPageIds.map((libraryId, index) => [libraryId, index]),
  );
  const selected = next.tabs.filter((tab) =>
    tab.workspaceId === workspaceId && tab.category === category
  );
  if (
    selected.length !== state.reorderingPageIds.length ||
    selected.some((tab) => !desired.has(tab.libraryId))
  ) {
    toast("The category changed somewhere else. Reload and try again.");
    return;
  }
  const ordered = selected.sort((a, b) =>
    desired.get(a.libraryId) - desired.get(b.libraryId)
  );
  let nextIndex = 0;
  next.tabs = next.tabs.map((tab) =>
    tab.workspaceId === workspaceId && tab.category === category
      ? ordered[nextIndex++]
      : tab
  );
  try {
    await save(next, "Page order updated");
    resetPageOrderState();
    render();
  } catch (error) {
    console.error(error);
    toast(error.message || "Could not save page order");
    renderPageOrderActions();
  }
});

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
  // Live windows often contain DevTools or still-loading tabs; skip them.
  const supported = snapshot.tabs.filter((tab) => {
    if (!tab || typeof tab !== "object" || typeof tab.url !== "string") {
      return false;
    }
    try {
      return [
        "http:",
        "https:",
        "chrome:",
        "chrome-extension:",
        "about:",
        "file:",
      ].includes(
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
  $("confirm-import").textContent = fromFile
    ? "Import selected"
    : "Save selected";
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
    repeats
      ? `${repeats} repeated ${repeats === 1 ? "tab" : "tabs"} merged`
      : "",
    skipped
      ? `${skipped} unsupported ${skipped === 1 ? "tab" : "tabs"} skipped`
      : "",
  ].filter(Boolean);
  $("import-description").textContent =
    `${importable.length} pages found, ${fresh} new${
      notes.length ? `, ${notes.join(", ")}` : ""
    }. Saved pages, browser and extension pages, and TabLibrary start unchecked; checking a saved page updates it instead of adding a copy.`;
  $("import-list").replaceChildren(...importable.map((tab, index) => {
    const saved = savedFlags[index];
    const web = isImportPreselected(tab.url, location.origin);
    const otherWs = !saved ? otherByKey.get(canonicalUrlKey(tab.url)) : null;
    const label = el("label", "import-row");
    const checkbox = el("input");
    checkbox.type = "checkbox";
    checkbox.value = String(index);
    checkbox.checked = !saved && web;
    checkbox.dataset.existing = String(saved);
    checkbox.dataset.web = String(web);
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
    [
      "select-new",
      (input) =>
        input.dataset.existing !== "true" && input.dataset.web === "true",
    ],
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
    const { pinned: _legacyPinned, ...page } = tab;
    next.tabs.push({
      ...page,
      libraryId: crypto.randomUUID(),
      workspaceId: targetWsId,
      groupId,
      category: typeof tab.category === "string" && tab.category.trim()
        ? tab.category.trim()
        : category,
      tags: tab.tags || [],
      savedAt: typeof page.savedAt === "string" ? page.savedAt : importedAt,
    });
  }
  const targetWsName = workspaceById(targetWsId)?.name || targetWsId;
  const addedCount = selected.length - updatedCount;
  const summary = [
    addedCount
      ? `${addedCount} ${addedCount === 1 ? "page" : "pages"} saved`
      : "",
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

function appendBrowserTargetOptions(nodes, knownValues) {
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
            `${profile.name} › ${ws.name} (workspace)`,
          );
          wOpt.value = wVal;
          knownValues.add(wVal);
          group.append(wOpt);
        }
      }
    }
    nodes.push(group);
  }
}

function populateOpenTargetSelect(
  select,
  currentTarget,
  {
    defaultLabel = "System default",
    defaultValue = "",
    extraLeadingOption = null,
    placeholderOption = null,
  } = {},
) {
  const normalized = normalizeOpenTarget(currentTarget);
  const selectedVal = normalized ? encodeOpenTarget(normalized) : defaultValue;
  const nodes = [];
  const knownValues = new Set();

  if (placeholderOption) {
    const ph = el("option", "", placeholderOption.label);
    ph.value = placeholderOption.value;
    knownValues.add(ph.value);
    nodes.push(ph);
  }
  if (extraLeadingOption) {
    const lead = el("option", "", extraLeadingOption.label);
    lead.value = extraLeadingOption.value;
    knownValues.add(lead.value);
    nodes.push(lead);
  }
  const defaultOpt = el("option", "", defaultLabel);
  defaultOpt.value = defaultValue;
  knownValues.add(defaultValue);
  nodes.push(defaultOpt);

  appendBrowserTargetOptions(nodes, knownValues);

  if (normalized && !knownValues.has(selectedVal)) {
    const fallbackOpt = el(
      "option",
      "",
      `${formatOpenTarget(normalized, state.browsers)} (not found)`,
    );
    fallbackOpt.value = selectedVal;
    nodes.push(fallbackOpt);
  }

  select.replaceChildren(...nodes);
  select.value = selectedVal;
}

function populateOpenSettingSelect(
  select,
  currentSetting,
  { inheritLabel = "Inherit" } = {},
) {
  const norm = normalizeOpenSetting(currentSetting);
  const selectedVal = encodeOpenSetting(norm);
  const nodes = [];
  const knownValues = new Set([INHERIT_TARGET_VALUE, SYSTEM_TARGET_VALUE]);

  const inheritOpt = el("option", "", inheritLabel);
  inheritOpt.value = INHERIT_TARGET_VALUE;
  nodes.push(inheritOpt);

  const systemOpt = el("option", "", "System default");
  systemOpt.value = SYSTEM_TARGET_VALUE;
  nodes.push(systemOpt);

  appendBrowserTargetOptions(nodes, knownValues);

  if (
    norm !== null &&
    norm !== SYSTEM_TARGET_VALUE &&
    !knownValues.has(selectedVal)
  ) {
    const fallbackOpt = el(
      "option",
      "",
      `${formatOpenTarget(norm, state.browsers)} (not found)`,
    );
    fallbackOpt.value = selectedVal;
    nodes.splice(0, 0, fallbackOpt);
  }

  select.replaceChildren(...nodes);
  select.value = selectedVal;
}

function runTargetedOpen(urls, target, { newWindow = false, label = "" } = {}) {
  openUrlsViaServer(urls, {
    newWindow,
    target,
    targetLabel: label || formatOpenTarget(target, state.browsers),
  }).catch((error) => {
    console.error(error);
    toast(error.message || "Could not open page in target browser");
  });
}

function buildOpenInMenuItems(
  urls,
  defaultTarget = null,
  {
    heading = "Open once in",
    onBack = null,
    onPick = null,
    showSaved = false,
    showWindowToggle = false,
    savedGroupsOption = null,
  } = {},
) {
  const normDefault = normalizeOpenTarget(defaultTarget);
  const pick = (target, label = "") => () => {
    if (onPick) {
      onPick(target);
      return;
    }
    if (!target) {
      runTargetedOpen(urls, null, {
        newWindow: false,
        label: label || "System default",
      });
    } else {
      runTargetedOpen(urls, target, {
        newWindow: false,
        label: label || formatOpenTarget(target, state.browsers),
      });
    }
  };
  const items = [{ subHead: heading, onBack }];
  if (showWindowToggle) {
    items.push({ windowToggle: true });
  }
  if (
    showSaved &&
    normDefault &&
    !isOpenTargetAvailable(normDefault, state.browsers, state.browsersLoaded)
  ) {
    items.push({
      subWarn: `Saved profile “${
        formatOpenTargetShort(normDefault, state.browsers)
      }” isn't available.`,
    });
  }
  if (savedGroupsOption?.groups?.length) {
    const { groups, onSelect } = savedGroupsOption;
    const summary = groups.length === 1
      ? formatOpenTargetShort(groups[0].target, state.browsers)
      : groups.map((g) =>
        `${g.tabs.length} ${formatOpenTargetShort(g.target, state.browsers)}`
      ).join(" · ");
    items.push({
      label: "Saved profiles",
      detail: summary,
      dot: groups.length === 1 ? groups[0].target : undefined,
      glyph: groups.length > 1 ? iconSvg("layers") : undefined,
      active: true,
      savedBadge: true,
      action: () => onSelect(),
    });
    items.push("sep");
  }
  const sysSaved = showSaved && !normDefault;
  items.push({
    label: "System default",
    detail: "Default OS browser",
    dot: null,
    active: sysSaved,
    savedBadge: sysSaved,
    action: pick(null, "System default"),
  });
  for (const browser of state.browsers) {
    items.push({ heading: browser.name });
    if (!browser.profiles?.length) {
      const target = { browserId: browser.id };
      const saved = showSaved && sameOpenTarget(normDefault, target);
      items.push({
        label: browser.name,
        dot: target,
        active: saved,
        savedBadge: saved,
        action: pick(target),
      });
      continue;
    }
    for (const profile of browser.profiles) {
      const pTarget = { browserId: browser.id, profileId: profile.id };
      const pSaved = showSaved && sameOpenTarget(normDefault, pTarget);
      items.push({
        label: profile.name,
        detail: profile.email || "",
        dot: pTarget,
        active: pSaved,
        savedBadge: pSaved,
        action: pick(pTarget),
      });
      for (const ws of profile.workspaces || []) {
        const wTarget = {
          browserId: browser.id,
          profileId: profile.id,
          workspaceId: ws.id,
        };
        const wSaved = showSaved && sameOpenTarget(normDefault, wTarget);
        items.push({
          label: ws.name,
          detail: `${profile.name} workspace`,
          dot: wTarget,
          workspace: true,
          active: wSaved,
          savedBadge: wSaved,
          action: pick(wTarget),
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
  const prevLoaded = state.browsersLoaded;
  state.browsersLoaded = true;
  state.configuredProfiles = configured;
  state.configPath = configPath;
  state.serviceExecutable = exe;
  if (nextSnapshot !== prevSnapshot || !prevLoaded) {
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
      rmBtn.dataset.tip = "Remove profile";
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
  // Full Disk Access only gates profile discovery on macOS.
  $("bp-fda-wrap").hidden = !exe || !IS_MAC;
  $("bp-fda-status").hidden = true;
  $("bp-fda-status").textContent = "";
}

/** Replaces macOS-specific static copy with the current platform's wording. */
function applyPlatformCopy() {
  $("vault-touchid-label").textContent = `Unlock with ${PRESENCE_METHODS}`;
  $("vu-quick-hint").textContent = `Approve with ${PRESENCE_METHODS}.`;
  if (IS_MAC) return;
  $("bp-desc").textContent =
    "Configure browser profiles in TabLibrary's local config file so pages can open in specific profiles that automatic discovery misses.";
  $("bp-advanced-label").textContent = "Config file";
  if (IS_WINDOWS) {
    const tip = $("bp-local-state-tip");
    const code = (text) => {
      const el = document.createElement("code");
      el.textContent = text;
      return el;
    };
    const strong = (text) => {
      const el = document.createElement("strong");
      el.textContent = text;
      return el;
    };
    tip.replaceChildren(
      "Tip: In Chrome, open ",
      code("chrome://version"),
      " and check ",
      strong("Profile Path"),
      " (the folder name at the end, e.g. ",
      code("Default"),
      " or ",
      code("Profile 1"),
      "), or click ",
      strong("Import from Local State…"),
      " and paste ",
      code("%LOCALAPPDATA%\\Google\\Chrome\\User Data\\Local State"),
      " into the file name box.",
    );
  }
}

function syncOpenTargetDialogsAfterRefresh() {
  if ($("workspace-dialog").open) {
    const selected = decodeOpenTarget($("ws-open-target").value);
    populateOpenTargetSelect($("ws-open-target"), selected);
    renderBrowserPermissionNote($("ws-open-target-note"));
    updateWorkspaceOpenHelp();
  }
  if ($("editor").open) {
    const selected = decodeOpenSetting($("page-open-target").value);
    populateOpenSettingSelect($("page-open-target"), selected);
    renderBrowserPermissionNote($("page-open-target-note"));
    updateEditorOpenTargetState();
  }
  if ($("rename-dialog").open) {
    const selected = decodeOpenSetting($("cat-open-target").value);
    populateOpenSettingSelect($("cat-open-target"), selected);
    renderBrowserPermissionNote($("cat-open-target-note"));
    updateRenameDialogState();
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
      `Loaded ${imported.length} profile${
        imported.length === 1 ? "" : "s"
      } — click Save profiles to apply`,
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
    if (
      !targetBrowser || !targetBrowser.permissionDenied ||
      targetBrowser.profiles?.length
    ) {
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

handleForm(
  "browser-profiles-form",
  "browser-profiles-dialog",
  "bp-error",
  async () => {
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
          `Enter a Profile directory (e.g. Default or Profile 1) for "${
            name || email
          }".`,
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
    toast(
      profiles.length
        ? "Browser profiles saved"
        : "Manual browser profiles cleared",
    );
  },
);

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

/**
 * Opens one page. Without an explicit destination, an already open tab for the
 * page is focused instead of opening another.
 */
async function openSingleTab(tab, explicitTarget = undefined) {
  const target = explicitTarget !== undefined
    ? normalizeOpenTarget(explicitTarget)
    : resolveEffectiveOpenTarget(
      tab,
      workspaceById(tab.workspaceId),
      state.browsers,
      state.browsersLoaded,
    );
  if (!target) {
    if (
      !globalThis.chrome?.runtime?.sendMessage ||
      explicitTarget !== undefined ||
      !/^https?:/i.test(tab.url)
    ) {
      globalThis.open(tab.url, "_blank", "noopener,noreferrer");
    } else if (await focusOpenTab(tab.url)) {
      toast("Switched to the open page");
    } else {
      try {
        await openUrlsViaServer([tab.url], { silent: true });
      } catch (error) {
        toast(error.message);
      }
    }
    return;
  }
  runTargetedOpen([tab.url], target, {
    newWindow: false,
    label: formatOpenTarget(target, state.browsers),
  });
}

async function openBackgroundTab(tab) {
  await sendExtensionMessage(savedExtensionId(), {
    type: "TAB_LIBRARY_OPEN_SET",
    title: tab.title || tab.url || "TabLibrary",
    urls: [tab.url],
    newWindow: false,
    group: false,
    active: false,
  });
  toast("Opened page in a background tab");
}

function savedExtensionId() {
  try {
    return localStorage.getItem(EXTENSION_KEY) || DEFAULT_EXTENSION_ID;
  } catch (error) {
    console.error(error);
    return DEFAULT_EXTENSION_ID;
  }
}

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
      `Opened ${response.opened} ${
        response.opened === 1 ? "page" : "pages"
      } in a new window (tab grouping unavailable)`,
    );
  } else if (group && response.grouped) {
    toast(
      `Opened ${response.opened} ${
        response.opened === 1 ? "page" : "pages"
      } in a new tab group`,
    );
  } else {
    toast(
      `Opened ${response.opened} ${response.opened === 1 ? "page" : "pages"}`,
    );
  }
}

async function executeOpenGroups({
  title,
  groups,
  wantGrouped = true,
  isOneTimeOverride = false,
  totalBeforeCap = 0,
}) {
  const capSuffix = totalBeforeCap > MAX_OPEN_TABS
    ? ` (first ${MAX_OPEN_TABS} of ${totalBeforeCap})`
    : "";
  if (groups.length === 1) {
    const only = groups[0];
    const urls = only.tabs.map((t) => t.url);
    const grouped = wantGrouped && urls.length > 1 && !only.target?.workspaceId;
    if (only.target) {
      await openUrlsViaServer(urls, {
        newWindow: grouped,
        target: only.target,
        targetLabel: formatOpenTarget(only.target, state.browsers) +
          (isOneTimeOverride ? " (one time)" : "") +
          capSuffix,
      });
      return;
    }
    if (globalThis.chrome?.runtime?.sendMessage) {
      try {
        await dispatchOpenSet({
          title,
          urls,
          newWindow: grouped,
          group: grouped,
        });
        return;
      } catch (error) {
        console.error(error);
        const result = await openUrlsViaServer(urls, {
          newWindow: grouped,
          silent: grouped,
        });
        if (grouped) {
          toast(
            `Opened ${result.opened} pages${capSuffix}${
              result.newWindow ? " in a new window" : ""
            } (connect Chrome extension to group tabs)`,
            { label: "Connect…", onClick: () => openConnection() },
          );
        }
        return;
      }
    }
    await openUrlsViaServer(urls, {
      newWindow: grouped,
      targetLabel: (isOneTimeOverride ? "System default (one time)" : "") +
        capSuffix,
    });
    return;
  }

  const summaryParts = [];
  let totalOpened = 0;
  for (const group of groups) {
    const urls = group.tabs.map((t) => t.url);
    const grouped = wantGrouped && urls.length > 1 &&
      !group.target?.workspaceId;
    if (!group.target && globalThis.chrome?.runtime?.sendMessage) {
      try {
        await sendExtensionMessage(savedExtensionId(), {
          type: "TAB_LIBRARY_OPEN_SET",
          title,
          urls,
          newWindow: grouped,
          group: grouped,
        });
        totalOpened += urls.length;
        summaryParts.push(`${urls.length} System default`);
        continue;
      } catch (error) {
        console.error(error);
      }
    }
    await openUrlsViaServer(urls, {
      newWindow: grouped,
      target: group.target,
      silent: true,
    });
    totalOpened += urls.length;
    summaryParts.push(
      `${urls.length} ${formatOpenTargetShort(group.target, state.browsers)}`,
    );
  }
  toast(
    `Opened ${totalOpened} ${
      totalOpened === 1 ? "page" : "pages"
    }${capSuffix}: ${summaryParts.join(", ")}`,
  );
}

function openUrlsInBrowser(
  title,
  tabs,
  { presetTarget = undefined } = {},
) {
  const openableTabs = tabs.filter((t) => host(t.url).openable);
  const allUniqueCount = new Set(openableTabs.map((t) => t.url)).size;
  if (!allUniqueCount) {
    toast("No HTTP(S) pages to open");
    return;
  }
  const savedGroups = groupTabsByResolvedTarget(openableTabs, workspaceById, {
    maxUrls: MAX_OPEN_TABS,
    browsers: state.browsers,
    browsersLoaded: state.browsersLoaded,
  });
  const cappedTabs = savedGroups.flatMap((g) => g.tabs);

  if (presetTarget !== undefined) {
    const normalizedPreset = normalizeOpenTarget(presetTarget);
    executeOpenGroups({
      title,
      groups: [{
        key: targetKey(normalizedPreset),
        target: normalizedPreset,
        tabs: cappedTabs,
      }],
      wantGrouped: state.openInNewWindow && cappedTabs.length > 1,
      isOneTimeOverride: true,
      totalBeforeCap: allUniqueCount,
    }).catch((error) => {
      console.error(error);
      toast(error.message || "Could not open pages in browser");
    });
    return;
  }

  if (cappedTabs.length === 1) {
    openSingleTab(cappedTabs[0]);
    return;
  }

  executeOpenGroups({
    title,
    groups: savedGroups,
    wantGrouped: state.openInNewWindow,
    isOneTimeOverride: false,
    totalBeforeCap: allUniqueCount,
  }).catch((error) => {
    console.error(error);
    toast(error.message || "Could not open pages in browser");
  });
}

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

function updateWorkspaceOpenHelp() {
  const help = $("ws-open-help");
  const wrap = $("ws-open-target-wrap");
  if (!help || !wrap) return;
  const ws = state.editingWorkspace
    ? workspaceById(state.editingWorkspace)
    : null;
  const target = decodeOpenTarget($("ws-open-target").value);
  const missing = target &&
    !isOpenTargetAvailable(target, state.browsers, state.browsersLoaded);
  wrap.classList.toggle("is-warn", Boolean(missing));
  if (!ws) {
    help.textContent =
      "Categories and pages in this library inherit this default unless overridden.";
    return;
  }
  const wsTabs = state.allTabs.filter((t) => t.workspaceId === ws.id);
  const catNames = [...new Set(wsTabs.map((t) => t.category).filter(Boolean))];
  const inheritingCats =
    catNames.filter((c) => getCategoryOpenSetting(ws, c) === null).length;
  const inheritingPages =
    wsTabs.filter((t) => resolvePageOpenTarget(t, ws).from === "library")
      .length;
  help.textContent = `${inheritingCats} ${
    inheritingCats === 1 ? "category" : "categories"
  } and ${inheritingPages} ${
    inheritingPages === 1 ? "page" : "pages"
  } inherit this default. Categories and pages can override it.`;
}

function openWorkspaceDialog(ws = null, { focusOpensIn = false } = {}) {
  state.editingWorkspace = ws?.id ?? null;
  wsHandleTouched = Boolean(ws);
  $("workspace-dialog-title").textContent = ws ? "Edit Library" : "New Library";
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
  renderBrowserPermissionNote($("ws-open-target-note"));
  updateWorkspaceOpenHelp();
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
  if (focusOpensIn && !$("ws-open-target-wrap").hidden) {
    $("ws-open-target").focus();
  }
}

$("ws-open-target").addEventListener("change", updateWorkspaceOpenHelp);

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

handleForm(
  "workspace-form",
  "workspace-dialog",
  "workspace-error",
  async () => {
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
  },
);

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
    ? `This library contains ${pageCount} ${
      pageCount === 1 ? "page" : "pages"
    }, which will be moved to the library selected below before “${ws.name}” is deleted.`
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
      setSelectedLibraries(
        state.selectedLibraries.filter((id) => id !== ws.id),
      );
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
      pageCounts.set(
        tab.workspaceId,
        (pageCounts.get(tab.workspaceId) ?? 0) + 1,
      );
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

  $("merge-ws-count").textContent =
    `${selected.length} selected · ${totalPages} ${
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
      summary.textContent = `Moves all ${totalPages} ${
        totalPages === 1 ? "page" : "pages"
      } into “${targetName}” and removes the ${selected.length} source libraries.${dupeNote}`;
    } else {
      const destWs = workspaceById(targetVal);
      const removedNames = selected
        .filter((ws) => ws.id !== targetVal)
        .map((ws) => `“${ws.name}”`)
        .join(", ");
      summary.textContent = `Moves all ${totalPages} ${
        totalPages === 1 ? "page" : "pages"
      } into “${
        destWs?.name || targetVal
      }” and removes ${removedNames}.${dupeNote}`;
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
    if (cursor !== null) {
      $("merge-ws-new-handle").setSelectionRange(cursor, cursor);
    }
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

    const totalPages =
      next.tabs.filter((tab) => tab.workspaceId === destId).length;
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
    const destWs = next.workspaces.find((ws) => ws.id === destId);
    if (mergedOrder.length && destWs) {
      destWs.categoryOrder = mergedOrder;
    }
    const mergedPinned = [];
    const seenPinned = new Set();
    for (
      const srcWs of selectedList
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name))
    ) {
      for (const cat of workspacePinnedCategories(srcWs)) {
        if (!seenPinned.has(cat)) {
          seenPinned.add(cat);
          mergedPinned.push(cat);
        }
      }
    }
    if (mergedPinned.length && destWs) {
      destWs.pinnedCategories = mergedPinned;
    }
    mergeWorkspaceCategoryOpenTargets(selectedList, destWs);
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
    toast(
      `Exported ${tabs.length} ${tabs.length === 1 ? "page" : "pages"} to JSON`,
    );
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
  toast(
    `Exported ${tabs.length} ${tabs.length === 1 ? "page" : "pages"} to JSON`,
  );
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
    $("org-exact-count").textContent = `${dupCount} exact ${
      dupCount === 1 ? "duplicate" : "duplicates"
    } found locally`;
  }

  $("org-batch-wrap").hidden = orgState.batches.length <= 1;
  if (orgState.batches.length > 1) {
    $("org-batch-select").replaceChildren(
      ...orgState.batches.map((batch, idx) => {
        const opt = el(
          "option",
          "",
          `Batch ${
            idx + 1
          } of ${orgState.batches.length} (${batch.length} pages)`,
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
  $("org-payload-summary").textContent = `${pageCount} ${
    pageCount === 1 ? "page" : "pages"
  } prepared (~${estimatedTokens.toLocaleString()} tokens)${dupNote}.`;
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
  await save(
    nextData,
    `Organized ${orgState.workspace.name} (${parts.join(", ")})`,
    {
      snapshotLabel: `Before AI organize · ${orgState.workspace.name}`,
      undoable: true,
    },
  );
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
      `${latest.updatesCount} ${
        latest.updatesCount === 1 ? "update" : "updates"
      }`,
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
    summary: staged.summary || rawPlan.summary ||
      "Staged MCP organization plan",
    removals,
    updates,
    newCategories: [...newCatSet].sort((a, b) => a.localeCompare(b)),
    unchangedCount: Number(rawPlan.unchangedCount) || 0,
    omittedCount: 0,
  };

  $("org-dialog-title").textContent = `Review AI plan for “${ws.name}”`;
  $("org-dialog-sub").textContent =
    `Staged via MCP · ${wsTabs.length} pages in library`;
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
  $("restore-lib-desc").textContent = conflict.nameTaken && conflict.handleTaken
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
      el(
        "strong",
        "",
        entry.workspace?.name || entry.label || `Archive #${entry.id}`,
      ),
      el("span", "history-badge", "Archived"),
    );
    const handleText = entry.workspace?.id
      ? `/ws/${entry.workspace.id} · `
      : "";
    meta.append(
      titleWrap,
      el(
        "span",
        "",
        `${stamp} · ${handleText}${entry.pages} ${
          entry.pages === 1 ? "page" : "pages"
        }`,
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
        `${stamp} · ${entry.pages} ${
          entry.pages === 1 ? "page" : "pages"
        } · rev ${entry.revision}`,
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
      toast(
        isArchive
          ? "Deleted archived library snapshot"
          : `Deleted snapshot #${entry.id}`,
      );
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
  const initialPane = startupUrl.searchParams.get("pane");
  let stripped = false;
  for (
    const key of [
      "import",
      "ext",
      "add",
      "url",
      "title",
      "reviewPlan",
      "pane",
    ]
  ) {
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
  applyPlatformCopy();
  $("order-menu-btn").replaceChildren(iconSvg("order"));
  $("status-menu-btn").replaceChildren(moreVerticalIcon());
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
    const savedPage = findSavedPage(defaultTargetWorkspaceId(), initialAddUrl);
    if (savedPage && PAGE_PANELS.includes(initialPane)) {
      openPageDetails(savedPage, { panel: initialPane });
    } else {
      openEditor(savedPage, prefill);
    }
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
