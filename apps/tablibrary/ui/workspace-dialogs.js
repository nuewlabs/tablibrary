// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Creating, editing, merging, archiving, and deleting workspaces.

import {
  decodeOpenTarget,
  getCategoryOpenSetting,
  isOpenTargetAvailable,
  mergeWorkspaceCategoryOpenTargets,
  normalizeOpenTarget,
  resolvePageOpenTarget,
} from "../open-targets.js";
import { renderBrowserPermissionNote } from "./browser-profiles.js";
import { workspacePinnedCategories } from "./categories.js";
import { truncateSnapshotLabel } from "./category-dialogs.js";
import {
  apiRequest,
  applySavedLibrary,
  handleForm,
  save,
  setBusy,
  showDialog,
  switchWorkspace,
} from "./data.js";
import { el, toast } from "./dom.js";
import { populateOpenTargetSelect } from "./opening.js";
import { loadWorkspaceOrgNote, saveWorkspaceOrgNote } from "./organize.js";
import { singleEffectiveWorkspace } from "./palette.js";
import { setSelectedLibraries } from "./search.js";
import {
  $,
  NEW_WORKSPACE_OPTION,
  state,
  WORKSPACE_COLORS,
  WORKSPACE_HANDLE_RE,
} from "./state.js";
import {
  slugifyWorkspaceId,
  workspaceById,
  workspaceDot,
} from "./workspaces.js";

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

export function updateWorkspaceOpenHelp() {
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

export function openWorkspaceDialog(ws = null, { focusOpensIn = false } = {}) {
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
  $("ws-keep-out").checked = Boolean(ws?.keepOutOfAi);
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

export function updateDeleteWorkspaceButton() {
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
    const aiNote = selected.some((ws) => ws.keepOutOfAi)
      ? " The merged library is kept out of AI."
      : "";
    if (isNew) {
      const targetName = $("merge-ws-new-name").value.trim() ||
        "your new library";
      summary.textContent = `Moves all ${totalPages} ${
        totalPages === 1 ? "page" : "pages"
      } into “${targetName}” and removes the ${selected.length} source libraries.${dupeNote}${aiNote}`;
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
      }” and removes ${removedNames}.${dupeNote}${aiNote}`;
    }
  }

  $("merge-ws-submit").disabled = selected.length < 2 || state.busy;
}

export function openMergeWorkspacesDialog() {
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

/** Wires this feature's controls; called once at startup. */
export function initWorkspaceDialogs() {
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
      if (duplicate) {
        throw new Error("A library with this name already exists.");
      }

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
        if ($("ws-keep-out").checked) ws.keepOutOfAi = true;
        else delete ws.keepOutOfAi;
      } else {
        const created = { id: handle, name, archived: false };
        if (state.wsColor !== null) created.color = state.wsColor;
        const nextOpenTarget = decodeOpenTarget($("ws-open-target").value);
        if (nextOpenTarget) created.openTarget = nextOpenTarget;
        if ($("ws-keep-out").checked) created.keepOutOfAi = true;
        next.workspaces.push(created);
        switchToId = handle;
      }
      const previousEditingId = state.editingWorkspace;
      await save(
        next,
        previousEditingId ? "Library updated" : "Library created",
      );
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
      const selectedList = next.workspaces.filter((ws) =>
        selectedIds.has(ws.id)
      );
      if (selectedList.length < 2) {
        throw new Error("Selected libraries changed. Reload and try again.");
      }
      const unmerged = next.workspaces.filter((ws) => !selectedIds.has(ws.id));
      const targetVal = $("merge-ws-target").value;

      let destId = "";
      let destName = "";
      if (targetVal === NEW_WORKSPACE_OPTION) {
        const name = $("merge-ws-new-name").value.trim();
        if (!name) {
          throw new Error("A name for the merged library is required.");
        }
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
      // Pages kept out of AI stay out after a merge.
      if (destWs && selectedList.some((ws) => ws.keepOutOfAi)) {
        destWs.keepOutOfAi = true;
      }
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
}
