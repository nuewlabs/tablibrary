// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Search query parsing, filter tokens, and operator suggestions.

import { hasNote } from "../notes.js";
import {
  buildUrlCounts,
  formatOperatorValue,
  getOperatorContext,
  hostNameOf,
  parseStructuredQuery,
  REVIEW_CATEGORY as REVIEW,
  splitQueryTokens,
} from "../query.js";
import { isPinnedTab } from "./categories.js";
import { syncQueryParam, syncWorkspaceSelection } from "./data.js";
import { el } from "./dom.js";
import { usePagesScreen } from "./logins-view.js";
import {
  loginPageIdsSet,
  openPageIdsSet,
  securePageIdsSet,
} from "./page-pane.js";
import { openSuggest, preCommandQuery } from "./palette.js";
import { render } from "./render.js";
import { syncUrl } from "./routing.js";
import { $, state } from "./state.js";
import { activeWorkspaces } from "./workspaces.js";

export function isCommandMode() {
  return state.suggestMode === "commands";
}

export function workspaceNamesMap() {
  return new Map(state.workspaces.map((ws) => [ws.id, ws.name]));
}

export function findLibraryByToken(raw) {
  const needle = String(raw || "").trim().toLowerCase();
  if (!needle) return null;
  return state.workspaces.find((ws) =>
    ws.id.toLowerCase() === needle ||
    ws.name.trim().toLowerCase() === needle
  ) || null;
}

export function effectiveQuery() {
  const text = isCommandMode() ? preCommandQuery : state.query;
  return [...state.filterTokens.map((t) => t.raw), text]
    .filter(Boolean)
    .join(" ");
}

// Structured operators: `lib:`, `tag:`, `site:`, `cat:`, `is:`, `#tag`, and `-` negation.
export function parseQuery(query = effectiveQuery()) {
  return parseStructuredQuery(query);
}

export function workspaceTags(tabs) {
  const counts = new Map();
  for (const tab of tabs) {
    for (const tag of tab.tags || []) {
      const key = tag.toLowerCase();
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return counts;
}

export function allTags() {
  return workspaceTags(state.tabs);
}

export function tagTest(name, known) {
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

export function operatorContext() {
  // `site:` and the like filter pages; a login search is plain words.
  return state.screen === "logins" ? null : getOperatorContext(state.query);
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

export function operatorSuggestions(context = operatorContext()) {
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

export function completeOperator(context, option) {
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

export function highlight(text, words) {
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

export function hasSearchUiFilters() {
  return state.categories.length > 0 || state.pinnedOnly || state.dupesOnly ||
    state.filterTokens.length > 0;
}

export function hasSearchFilters() {
  const text = isCommandMode() ? preCommandQuery : state.query;
  return Boolean(text.trim()) || hasSearchUiFilters();
}

function hasUiFilters() {
  return state.selectedLibraries.length > 0 || hasSearchUiFilters();
}

export function hasAnyActiveSearch() {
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

export function promoteQueryTokens({ preserveTrailingSpace = false } = {}) {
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

export function matchesUiFilters(tab, dupes) {
  if (state.pinnedOnly && !isPinnedTab(tab)) return false;
  if (state.dupesOnly && (dupes.get(tab.url) || 0) <= 1) return false;
  if (state.categories.length && !state.categories.includes(tab.category)) {
    return false;
  }
  return true;
}

export function applyRouteFilters(route) {
  state.categories = [...(route.categories || [])];
  state.pinnedOnly = Boolean(route.pinnedOnly);
  state.dupesOnly = Boolean(route.dupesOnly);
}

export function clearSearchFilters({ pushHistory = true } = {}) {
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

export function setSelectedLibraries(ids, { pushHistory = true } = {}) {
  usePagesScreen();
  state.selectedLibraries = ids;
  state.selected = 0;
  syncWorkspaceSelection({ pushHistory });
  render();
}

export function resetAllFilters({ pushHistory = true } = {}) {
  if (state.screen === "logins") {
    clearSearchFilters();
    return;
  }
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
  }
  syncQueryParam();
  render();
  if (!hadLibs && (hadUi || location.pathname !== "/ws/all")) {
    syncUrl({ pushHistory });
  }
}
