// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Category ordering, pinning, and counts per workspace.

import { REVIEW_CATEGORY as REVIEW } from "../query.js";
import { save } from "./data.js";
import { singleEffectiveWorkspace } from "./palette.js";
import { state } from "./state.js";
import { activeWorkspaces, workspaceById } from "./workspaces.js";

export function alphabeticalCategories(tabs = state.tabs) {
  return [...new Set(tabs.map((tab) => tab.category))]
    .filter((name) => name !== REVIEW)
    .sort((a, b) => a.localeCompare(b));
}

export function workspacePinnedCategories(ws) {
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

export function isCategoryPinnedInWorkspace(ws, categoryName) {
  if (!ws || !categoryName) return false;
  return workspacePinnedCategories(ws).includes(categoryName);
}

export function isPinnedTab(tab) {
  if (!tab?.category) return false;
  return isCategoryPinnedInWorkspace(
    workspaceById(tab.workspaceId),
    tab.category,
  );
}

export function pinnedCategoriesByWorkspaceMap() {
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

export async function togglePinCategory(categoryName, workspaceIds) {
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

export function orderCategoryNames(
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

export function sortCategoryNames(unique, countsByName, mode, explicitOrder) {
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

export function categoriesFor(tabs = state.tabs) {
  const counts = new Map();
  for (const tab of tabs) {
    if (tab.category === REVIEW) continue;
    counts.set(tab.category, (counts.get(tab.category) ?? 0) + 1);
  }
  return orderCategoryNames([...counts.keys()], counts);
}
