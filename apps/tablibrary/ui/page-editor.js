// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// The add and edit page dialog.

import { formatByteSize, MAX_NOTE_BYTES, noteByteLength } from "../notes.js";
import {
  decodeOpenSetting,
  formatOpenTarget,
  formatOpenTargetShort,
  getCategoryOpenSetting,
  INHERIT_TARGET_VALUE,
  isOpenTargetAvailable,
  normalizeOpenSetting,
  normalizeOpenTarget,
  resolveCategoryOpenTarget,
  SYSTEM_TARGET_VALUE,
} from "../open-targets.js";
import { REVIEW_CATEGORY as REVIEW } from "../query.js";
import { matchSharedCategory, sharedCategories } from "../shared-categories.js";
import { renderBrowserPermissionNote } from "./browser-profiles.js";
import { workspacePinnedCategories } from "./categories.js";
import { handleForm, save, showDialog } from "./data.js";
import { el } from "./dom.js";
import { renderOpenChain } from "./icons.js";
import { findSavedPage } from "./import.js";
import { populateOpenSettingSelect } from "./opening.js";
import { catHue, dot } from "./page-rows.js";
import { clearSecureNote } from "./secure-notes.js";
import { $, state } from "./state.js";
import { defaultTargetWorkspaceId, workspaceById } from "./workspaces.js";

export function currentCategory() {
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

export function findIndex(next, libraryId) {
  const index = next.tabs.findIndex((tab) => tab.libraryId === libraryId);
  if (index < 0) throw new Error("This page no longer exists. Reload.");
  return index;
}

export function populateWorkspaceSelect(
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

export const editorCombo = {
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

export function canonicalEditorCategory(workspaceId, rawName) {
  const trimmed = rawName.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  const match = editorCategoriesForWorkspace(workspaceId).find((item) =>
    item.name.toLowerCase() === lower
  );
  if (match) return match.name;
  // Another name for a shared category is only suggested, so it stays as typed.
  const shared = matchSharedCategory(state.data, trimmed);
  return shared?.name.toLowerCase() === lower ? shared.name : trimmed;
}

/** Shared categories this library has no pages in yet. */
function unusedSharedCategories(cats) {
  const used = new Set(cats.map((item) => item.name.toLowerCase()));
  return sharedCategories(state.data)
    .filter((item) => !used.has(item.name.toLowerCase()))
    .map(({ name }) => ({ name, count: "Shared" }));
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
  const shared = !exact && matchSharedCategory(state.data, val);
  if (shared) {
    hint.textContent = shared.name.toLowerCase() === val.toLowerCase()
      ? "Shared category"
      : `Shared as “${shared.name}”`;
    hint.classList.remove("is-muted");
  } else if (val && !exact) {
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

export function closeEditorCategoryPopover(restoreEmpty = true) {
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

  const unusedShared = unusedSharedCategories(cats);
  const sharedMatch = matchSharedCategory(state.data, query);
  let filtered = cats;
  if (editorCombo.filtering && queryLower) {
    filtered = [...cats, ...unusedShared]
      .filter((item) =>
        item.name.toLowerCase().includes(queryLower) ||
        item.name === sharedMatch?.name
      )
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

  if (!queryLower && unusedShared.length) {
    nodes.push(el("div", "cat-group-label", "Shared categories"));
    for (const item of unusedShared) nodes.push(createOptionEl(item, ""));
  }

  const exactExists = [...cats, ...unusedShared].some((item) =>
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
export function updateEditorOpenTargetState() {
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

export function openEditor(
  tab = null,
  prefill = null,
  { focusOpensIn = false } = {},
) {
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

export function openRemove(tab) {
  state.removing = tab.libraryId;
  $("delete-title").textContent = tab.title || tab.url;
  $("delete-error").textContent = "";
  showDialog("delete-dialog");
}

// Running Notes & Linked Logins Page Details drawer
export const notesState = {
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

/** Wires this feature's controls; called once at startup. */
export function initPageEditor() {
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

  $("editor").addEventListener(
    "close",
    () => closeEditorCategoryPopover(false),
  );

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
      tags: [
        ...new Set([...(alreadySaved ? page.tags || [] : []), ...formTags]),
      ],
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
}
