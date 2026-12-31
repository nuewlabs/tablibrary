// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Rules for shared categories: names every library uses the same way. Pages
// store a plain category name; it is shared when it is on the document's
// `sharedCategories` list and local to its library otherwise. The server
// checks the same limits in `src/document.rs`.
//
// Functions that change a library edit the document they are given, so
// callers pass a copy.

import {
  getCategoryOpenSetting,
  normalizeOpenSetting,
  resolveCategoryOpenTarget,
  transferCategoryOpenTarget,
} from "./open-targets.js";
import { PINNED_CATEGORY, REVIEW_CATEGORY } from "./query.js";

export const MAX_SHARED_CATEGORIES = 40;
export const MAX_OTHER_NAMES = 10;
export const MAX_NAME_CHARS = 160;

const RESERVED = new Set(
  ["Inbox", REVIEW_CATEGORY, PINNED_CATEGORY].map((name) => name.toLowerCase()),
);

const keyOf = (name) => String(name ?? "").trim().toLowerCase();

export function sharedCategories(data) {
  return Array.isArray(data?.sharedCategories) ? data.sharedCategories : [];
}

export function isReservedCategory(name) {
  return RESERVED.has(keyOf(name));
}

/** Whether pages with exactly this category name are in a shared category. */
export function isSharedCategory(data, name) {
  return sharedCategories(data).some((item) => item.name === name);
}

/** The shared category a name stands for: its own name or one of its other names. */
export function matchSharedCategory(data, name) {
  const key = keyOf(name);
  if (!key) return null;
  return sharedCategories(data).find((item) =>
    [item.name, ...(item.otherNames || [])].some((each) => keyOf(each) === key)
  ) || null;
}

/** How many pages use a category, and in which libraries. */
export function categoryUsage(data, name) {
  const workspaceIds = new Set();
  let pages = 0;
  for (const tab of data?.tabs || []) {
    if (tab.category !== name) continue;
    pages += 1;
    workspaceIds.add(tab.workspaceId);
  }
  return { pages, workspaceIds: [...workspaceIds] };
}

function checkedName(raw, label) {
  const name = String(raw ?? "").trim();
  if (!name) throw new Error(`${label} is required.`);
  if ([...name].length > MAX_NAME_CHARS) {
    throw new Error("Category names can be at most 160 characters.");
  }
  if (isReservedCategory(name)) {
    throw new Error(`“${name}” is a built-in category and cannot be shared.`);
  }
  return name;
}

/** Cleans a shared category and checks it against the rest of the list. */
function checkedEntry(data, input, current = null) {
  const name = checkedName(input.name, "A category name");
  const description = String(input.description ?? "").trim();
  if ([...description].length > MAX_NAME_CHARS) {
    throw new Error("“What belongs here” can be at most 160 characters.");
  }
  const seen = new Set([keyOf(name)]);
  const otherNames = [];
  for (const raw of input.otherNames || []) {
    if (!keyOf(raw) || seen.has(keyOf(raw))) continue;
    seen.add(keyOf(raw));
    otherNames.push(checkedName(raw, "Another name"));
  }
  if (otherNames.length > MAX_OTHER_NAMES) {
    throw new Error("A shared category can have at most 10 other names.");
  }
  const others = {
    sharedCategories: sharedCategories(data).filter((item) => item !== current),
  };
  for (const each of [name, ...otherNames]) {
    const taken = matchSharedCategory(others, each);
    if (!taken) continue;
    throw new Error(
      keyOf(taken.name) === keyOf(each)
        ? `“${taken.name}” is already shared.`
        : `“${each}” is already another name for “${taken.name}”.`,
    );
  }
  const entry = { ...(current || {}), name };
  if (description) entry.description = description;
  else delete entry.description;
  if (otherNames.length) entry.otherNames = otherNames;
  else delete entry.otherNames;
  return entry;
}

function setList(data, list) {
  if (list.length) data.sharedCategories = list;
  else delete data.sharedCategories;
}

export function addSharedCategory(data, input) {
  const list = sharedCategories(data);
  if (list.length >= MAX_SHARED_CATEGORIES) {
    throw new Error("You can have at most 40 shared categories.");
  }
  const entry = checkedEntry(data, input);
  setList(data, [...list, entry]);
  return entry;
}

/** Makes a category local again. Pages stay where they are. */
export function stopSharingCategory(data, name) {
  setList(data, sharedCategories(data).filter((item) => item.name !== name));
}

/**
 * Carries a library's order, pin, and browser-profile setting from one
 * category name to another. When both names are in use, the destination keeps
 * its profile setting, the earlier position wins, and either pin is kept.
 */
export function renameCategoryMetadata(
  workspace,
  from,
  to,
  { mergedIntoExisting, nextSetting },
) {
  if (!workspace) return;
  transferCategoryOpenTarget(workspace, workspace, from, to, {
    mergedIntoExisting,
    nextSetting,
  });
  for (const key of ["categoryOrder", "pinnedCategories"]) {
    if (!Array.isArray(workspace[key])) continue;
    workspace[key] = [
      ...new Set(workspace[key].map((name) => (name === from ? to : name))),
    ];
  }
}

/** Renames or merges a category inside one library; returns the page count. */
export function renameCategoryInWorkspace(data, workspaceId, from, to) {
  if (from === to) return 0;
  const inWorkspace = data.tabs.filter((tab) =>
    tab.workspaceId === workspaceId
  );
  const mergedIntoExisting = inWorkspace.some((tab) => tab.category === to);
  let moved = 0;
  for (const tab of inWorkspace) {
    if (tab.category !== from) continue;
    tab.category = to;
    moved += 1;
  }
  const workspace = data.workspaces.find((ws) => ws.id === workspaceId);
  renameCategoryMetadata(workspace, from, to, {
    mergedIntoExisting,
    nextSetting: getCategoryOpenSetting(workspace, from),
  });
  return moved;
}

/**
 * What renaming a category in these libraries would do: the pages and
 * libraries it touches, the libraries where it merges into a category of that
 * name, and the pages a merge would open in a different browser profile.
 */
export function renameImpact(data, workspaceIds, from, to) {
  const impact = { pages: 0, libraries: 0, merges: 0, profileChanges: 0 };
  if (from === to) return impact;
  for (const id of workspaceIds) {
    const tabs = data.tabs.filter((tab) => tab.workspaceId === id);
    const moving = tabs.filter((tab) => tab.category === from);
    if (!moving.length) continue;
    impact.pages += moving.length;
    impact.libraries += 1;
    if (!tabs.some((tab) => tab.category === to)) continue;
    impact.merges += 1;
    const workspace = data.workspaces.find((ws) => ws.id === id);
    const target = (name) =>
      JSON.stringify(resolveCategoryOpenTarget(workspace, name).target);
    if (target(from) !== target(to)) {
      impact.profileChanges += moving.filter((tab) =>
        normalizeOpenSetting(tab.openTarget) === null
      ).length;
    }
  }
  return impact;
}

/**
 * Saves a shared category's fields. A new name renames the category in every
 * library, and the old name is kept as another name, so a library restored
 * from an archive can still be matched to it.
 */
export function updateSharedCategory(data, currentName, input) {
  const list = sharedCategories(data);
  const current = list.find((item) => item.name === currentName);
  if (!current) {
    throw new Error("This category is no longer shared. Reload.");
  }
  let otherNames = input.otherNames ?? current.otherNames ?? [];
  const renamed = keyOf(input.name) !== keyOf(currentName);
  if (
    renamed && keyOf(input.name) && otherNames.length < MAX_OTHER_NAMES
  ) {
    otherNames = [...otherNames, currentName];
  }
  const entry = checkedEntry(data, {
    name: input.name,
    description: input.description ?? current.description,
    otherNames,
  }, current);
  setList(data, list.map((item) => (item === current ? entry : item)));
  for (const workspace of data.workspaces) {
    renameCategoryInWorkspace(data, workspace.id, currentName, entry.name);
  }
  return entry;
}
