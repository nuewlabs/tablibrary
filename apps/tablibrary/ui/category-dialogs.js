// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Renaming, moving, and editing categories.

import {
  decodeOpenSetting,
  encodeOpenSetting,
  formatOpenTargetShort,
  getCategoryOpenSetting,
  INHERIT_TARGET_VALUE,
  isOpenTargetAvailable,
  normalizeOpenSetting,
  normalizeOpenTarget,
  setCategoryOpenSetting,
  SYSTEM_TARGET_VALUE,
  transferCategoryOpenTarget,
} from "../open-targets.js";
import {
  isSharedCategory,
  matchSharedCategory,
  renameCategoryMetadata,
  updateSharedCategory,
} from "../shared-categories.js";
import { renderBrowserPermissionNote } from "./browser-profiles.js";
import {
  isCategoryPinnedInWorkspace,
  workspacePinnedCategories,
} from "./categories.js";
import { handleForm, save, showDialog } from "./data.js";
import { el } from "./dom.js";
import { renderOpenChain } from "./icons.js";
import { populateOpenSettingSelect } from "./opening.js";
import { currentCategory } from "./page-editor.js";
import { singleEffectiveWorkspace } from "./palette.js";
import { render } from "./render.js";
import { syncUrl } from "./routing.js";
import { describeRenameEverywhere } from "./shared-categories.js";
import { $, NEW_WORKSPACE_OPTION, state } from "./state.js";
import { slugifyWorkspaceId, workspaceById } from "./workspaces.js";

export function truncateSnapshotLabel(label, max = 120) {
  const chars = [...label];
  if (chars.length <= max) return label;
  return `${chars.slice(0, max - 1).join("")}…`;
}

/**
 * Whether the open dialog can rename a shared category in every library: the
 * category stays in its library, and the new name is not another shared one.
 */
function canRenameEverywhere(from, name, movingLib) {
  if (movingLib || !name || name === from) return false;
  if (!isSharedCategory(state.data, from)) return false;
  const match = matchSharedCategory(state.data, name);
  return !match || match.name === from;
}

function renamesEverywhere() {
  return !$("rename-scope").hidden &&
    $("rename-form").elements["rename-scope"].value === "everywhere";
}

/** Offers the shared name when the typed one means the same category. */
function renderSharedNameHint(name) {
  const match = matchSharedCategory(state.data, name);
  const show = Boolean(match) && match.name !== name &&
    match.name !== state.renamingCategory;
  $("rename-shared-hint").hidden = !show;
  if (!show) return;
  $("rename-shared-text").textContent =
    `“${name}” is the shared category “${match.name}”.`;
  $("rename-use-shared").textContent = "Use that name";
  $("rename-use-shared").dataset.name = match.name;
}

export function updateRenameDialogState() {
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

  $("rename-scope").hidden = !canRenameEverywhere(from, name, movingLib);
  $("rename-scope-library").textContent = `Only in “${
    sourceWs?.name || "this library"
  }”, where it becomes local`;
  renderSharedNameHint(name);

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
  } else if (renamesEverywhere()) {
    saveBtn.textContent = "Rename everywhere";
    note.textContent = describeRenameEverywhere(from, name);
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

export function openEditCategoryDialog(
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
  $("rename-form").elements["rename-scope"].value = "everywhere";
  updateRenameDialogState();
  showDialog("rename-dialog");
  if (focusOpensIn && !$("cat-open-target-wrap").hidden) {
    $("cat-open-target").focus();
  }
}

/** Wires this feature's controls; called once at startup. */
export function initCategoryDialogs() {
  $("category-name").addEventListener("input", updateRenameDialogState);

  $("category-workspace").addEventListener("change", () => {
    updateRenameDialogState();
    if ($("category-workspace").value === NEW_WORKSPACE_OPTION) {
      $("category-new-ws-name").focus();
    }
  });

  $("category-new-ws-name").addEventListener("input", updateRenameDialogState);

  $("cat-open-target").addEventListener("change", updateRenameDialogState);

  $("rename-scope").addEventListener("change", updateRenameDialogState);

  $("rename-use-shared").addEventListener("click", (event) => {
    $("category-name").value = event.currentTarget.dataset.name;
    updateRenameDialogState();
    $("category-name").focus();
  });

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
    const everywhere = renamesEverywhere();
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
        throw new Error(
          "The library limit of 100 workspaces has been reached.",
        );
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
      if (
        sourceWsId && tab.workspaceId === sourceWsId && tab.category === from
      ) {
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
    const transfer = { mergedIntoExisting, nextSetting: nextCatSetting };
    if (!movingLib) {
      renameCategoryMetadata(srcWsObj, from, name, transfer);
    } else {
      transferCategoryOpenTarget(srcWsObj, dstWsObj, from, name, transfer);
    }
    // This library is renamed above, with the profile chosen in the dialog.
    if (everywhere) updateSharedCategory(next, from, { name });
    if (movingLib && srcWsObj && Array.isArray(srcWsObj.categoryOrder)) {
      srcWsObj.categoryOrder = srcWsObj.categoryOrder.filter((c) => c !== from);
    }
    if (movingLib && dstWsObj && Array.isArray(dstWsObj.categoryOrder)) {
      if (!dstWsObj.categoryOrder.includes(name)) {
        dstWsObj.categoryOrder.push(name);
      }
    }
    if (movingLib && isCategoryPinnedInWorkspace(srcWsObj, from)) {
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

    const countText = `${movedCount} ${movedCount === 1 ? "page" : "pages"}`;
    const toastMsg = isNewWs
      ? `Created “${destWsName}” and moved “${name}” (${countText})`
      : movingLib
      ? `Moved “${name}” to “${destWsName}” (${countText})`
      : everywhere
      ? `Renamed to ${name} in every library`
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
      ? truncateSnapshotLabel(
        `Before renaming “${from}” → “${name}”${
          everywhere ? " everywhere" : ""
        }`,
      )
      : truncateSnapshotLabel(`Before updating “${from}”`);

    await save(next, toastMsg, { snapshotLabel, undoable: true });
    state.renamingCategory = "";
    state.renamingWorkspaceId = null;
    if (wasFiltered) {
      const staysVisible = !movingLib ||
        !state.selectedLibraries.length ||
        state.selectedLibraries.includes(destWsId);
      state.categories = staysVisible
        ? [
          ...new Set([...state.categories.filter((cat) => cat !== from), name]),
        ]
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
}
