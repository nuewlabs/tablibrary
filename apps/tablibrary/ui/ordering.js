// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Manual ordering of categories and pages by drag and drop.

import { sortCategoryNames, workspacePinnedCategories } from "./categories.js";
import { handleForm, save, showDialog, syncQueryParam } from "./data.js";
import { el, toast } from "./dom.js";
import { iconSvg } from "./icons.js";
import { dot } from "./page-rows.js";
import { singleEffectiveWorkspace } from "./palette.js";
import { render } from "./render.js";
import { syncUrl } from "./routing.js";
import { $, saveViewPrefs, state } from "./state.js";
import { workspaceById } from "./workspaces.js";

export function usesPageSortControls() {
  return state.viewMode === "pages" || state.categories.length > 0;
}

export function isPageOrdering() {
  return Boolean(
    state.reorderingPageWorkspaceId && state.reorderingPageCategory,
  );
}

export function pageOrderTarget() {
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

export function resetPageOrderState() {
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

export function renderPageOrderActions() {
  const active = isPageOrdering();
  $("page-order-actions").hidden = !active;
  if (!active) return;
  const saved = pageOrderSavedIds();
  const changed = saved.length !== state.reorderingPageIds.length ||
    saved.some((id, index) => id !== state.reorderingPageIds[index]);
  $("page-order-cancel").disabled = state.busy;
  $("page-order-save").disabled = state.busy || !changed;
}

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

export function openReorderCategoriesDialog(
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

let dragPageState = null;

export function decoratePageOrderRow(rowEl, tab) {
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

export function beginPageOrder(workspaceId, categoryName) {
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

/** Wires this feature's controls; called once at startup. */
export function initOrdering() {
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
}
