// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// The shared categories list, and sharing a category from its menu.

import {
  addSharedCategory,
  categoryUsage,
  isReservedCategory,
  isSharedCategory,
  matchSharedCategory,
  renameCategoryInWorkspace,
  renameImpact,
  sharedCategories,
  stopSharingCategory,
  updateSharedCategory,
} from "../shared-categories.js";
import { truncateSnapshotLabel } from "./category-dialogs.js";
import { handleForm, save, showDialog } from "./data.js";
import { count, el, inLibraries, report } from "./dom.js";
import { restoreSnapshot } from "./history.js";
import { iconSvg } from "./icons.js";
import { dot } from "./page-rows.js";
import { render } from "./render.js";
import { syncUrl } from "./routing.js";
import {
  fetchSimilarNames,
  offerSimilarNames,
  openSimilarNamesDialog,
} from "./similar-names.js";
import { $, state } from "./state.js";

/** The shared category being edited, or null while adding one. */
let editingName = null;

/** One library has nothing to share with, so the feature stays out of sight. */
export function canShareCategories() {
  return state.workspaces.length >= 2;
}

/** Keeps a category filter on the category after it is renamed. */
export function followRenamedCategory(from, to) {
  if (from === to || !state.categories.includes(from)) return;
  state.categories = [
    ...new Set(state.categories.map((name) => (name === from ? to : name))),
  ];
  syncUrl({ pushHistory: false });
  render();
}

/** One sentence on what renaming a shared category in every library does. */
export function describeRenameEverywhere(from, to) {
  const impact = renameImpact(
    state.data,
    state.workspaces.map((ws) => ws.id),
    from,
    to,
  );
  if (!impact.pages) return "No pages use this category yet.";
  const parts = [
    `Renames ${count(impact.pages, "page")} in ${
      inLibraries(impact.libraries)
    }.`,
  ];
  if (impact.merges) {
    parts.push(
      `Merges with an existing “${to}” in ${inLibraries(impact.merges)}.`,
    );
  }
  if (impact.profileChanges) {
    parts.push(
      `${
        count(impact.profileChanges, "page")
      } will open in a different browser profile.`,
    );
  }
  return parts.join(" ");
}

async function shareCategory(name) {
  const next = structuredClone(state.data);
  addSharedCategory(next, { name });
  await save(next, `“${name}” is now shared`, {
    snapshotLabel: truncateSnapshotLabel(`Before sharing “${name}”`),
    undoable: true,
  });
  await offerSimilarNames(name);
}

async function useSharedName(from, to, workspaceIds) {
  const next = structuredClone(state.data);
  for (const id of workspaceIds) renameCategoryInWorkspace(next, id, from, to);
  await save(next, `Renamed to ${to}`, {
    snapshotLabel: truncateSnapshotLabel(`Before renaming “${from}” → “${to}”`),
    undoable: true,
  });
  followRenamedCategory(from, to);
}

/** The category menu's sharing action, or null where sharing does not apply. */
export function shareMenuAction(name, workspaceIds) {
  if (!canShareCategories() || isReservedCategory(name)) return null;
  const base = { id: "share", glyph: iconSvg("shared") };
  if (isSharedCategory(state.data, name)) {
    return {
      ...base,
      label: "Shared",
      tip: "Edit shared category",
      active: true,
      action: () => openSharedCategoryDialog(name),
    };
  }
  const match = matchSharedCategory(state.data, name);
  if (match) {
    const { profileChanges } = renameImpact(
      state.data,
      workspaceIds,
      name,
      match.name,
    );
    return {
      ...base,
      label: "Use shared",
      tip: `Use shared name “${match.name}”${
        profileChanges
          ? ` · ${
            count(profileChanges, "page")
          } will open in a different browser profile`
          : ""
      }`,
      action: () => useSharedName(name, match.name, workspaceIds).catch(report),
    };
  }
  return {
    ...base,
    label: "Share",
    tip: "Share across libraries",
    action: () => shareCategory(name).catch(report),
  };
}

/** The marker beside a shared category's title. */
export function sharedBadge(name) {
  if (!canShareCategories() || !isSharedCategory(state.data, name)) return null;
  const badge = el("span", "cat-pin-badge");
  badge.dataset.tip = "Shared category";
  badge.setAttribute("role", "img");
  badge.setAttribute("aria-label", "Shared category");
  badge.append(iconSvg("shared"));
  return badge;
}

function usageText(name) {
  const { pages, workspaceIds } = categoryUsage(state.data, name);
  return pages
    ? `${count(pages, "page")} in ${inLibraries(workspaceIds.length)}`
    : "No pages yet";
}

function iconButton(icon, tip, onClick) {
  const button = el("button", "app-pw-icon");
  button.type = "button";
  button.dataset.tip = tip;
  button.setAttribute("aria-label", tip);
  button.append(iconSvg(icon));
  button.addEventListener("click", onClick);
  return button;
}

function buildRow(item) {
  const row = el("li", "vh-row");
  const meta = el("div", "login-card-meta");
  const title = el("span", "login-card-title");
  title.append(dot(item.name), el("span", "login-card-title-text", item.name));
  // Usage comes first so narrow windows never cut it off.
  const sub = [
    usageText(item.name),
    item.description,
    item.otherNames?.length ? `Also ${item.otherNames.join(", ")}` : "",
  ].filter(Boolean).join(" · ");
  const subNode = el("span", "login-card-sub", sub);
  subNode.title = sub;
  meta.append(title, subNode);

  const stop = el("button", "button small", "Stop sharing");
  stop.type = "button";
  stop.dataset.mutation = "";
  stop.setAttribute("aria-label", `Stop sharing ${item.name}`);
  stop.addEventListener("click", async () => {
    $("shared-cats-error").textContent = "";
    try {
      const next = structuredClone(state.data);
      stopSharingCategory(next, item.name);
      await saveFromList(
        next,
        `Stopped sharing “${item.name}”. Its pages did not move.`,
        `Before stopping sharing “${item.name}”`,
      );
    } catch (error) {
      console.error(error);
      $("shared-cats-error").textContent = error.message;
    }
  });
  row.append(
    meta,
    iconButton(
      "edit",
      `Edit ${item.name}`,
      () => openSharedCategoryDialog(item.name),
    ),
    stop,
  );
  return row;
}

function renderSharedList() {
  const items = [...sharedCategories(state.data)].sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  $("shared-cats-list").replaceChildren(...items.map(buildRow));
  $("shared-cats-list").hidden = !items.length;
  $("shared-cats-empty").hidden = items.length > 0;
  refreshSimilarCallout().catch((error) => console.error(error));
}

async function refreshSimilarCallout() {
  const found = (await fetchSimilarNames()).length;
  $("shared-cats-similar").hidden = !found;
  $("shared-cats-similar-text").textContent = `${
    count(found, "similar name")
  } found in your libraries.`;
}

/**
 * Saves a change. A toast behind an open dialog cannot be clicked, so while
 * the list is open it shows the result and Undo itself.
 */
async function saveFromList(next, message, snapshotLabel) {
  const { snapshotId } = await save(next, message, {
    snapshotLabel: truncateSnapshotLabel(snapshotLabel),
    undoable: true,
  });
  if (!$("shared-cats-dialog").open) return;
  renderSharedList();
  const undo = el("button", "link-btn", "Undo");
  undo.type = "button";
  undo.addEventListener("click", async () => {
    undo.disabled = true;
    try {
      await restoreSnapshot(snapshotId);
      renderSharedList();
      $("shared-cats-status").replaceChildren("Undone.");
    } catch (error) {
      console.error(error);
      $("shared-cats-error").textContent = error.message;
      undo.disabled = false;
    }
  });
  $("shared-cats-status").replaceChildren(`${message} `, undo);
}

export function openSharedCategoriesDialog() {
  $("shared-cats-error").textContent = "";
  $("shared-cats-status").replaceChildren();
  renderSharedList();
  showDialog("shared-cats-dialog");
}

function openSharedCategoryDialog(name = null) {
  const item = sharedCategories(state.data).find((each) => each.name === name);
  editingName = item?.name ?? null;
  $("shared-cat-title").textContent = item
    ? "Edit shared category"
    : "Add shared category";
  $("shared-cat-name").value = item?.name ?? "";
  $("shared-cat-description").value = item?.description ?? "";
  $("shared-cat-others").value = (item?.otherNames ?? []).join("\n");
  $("shared-cat-error").textContent = "";
  $("shared-cat-save").textContent = item ? "Save" : "Add";
  updateSharedCategoryNote();
  showDialog("shared-cat-dialog");
}

function updateSharedCategoryNote() {
  const name = $("shared-cat-name").value.trim();
  const renaming = editingName && name && name !== editingName;
  $("shared-cat-note").textContent = renaming
    ? describeRenameEverywhere(editingName, name)
    : name
    ? `${usageText(name)}.`
    : "Libraries that already use this name join it. No pages move.";
}

/** Wires this feature's controls; called once at startup. */
export function initSharedCategories() {
  $("shared-cats-add").addEventListener(
    "click",
    () => openSharedCategoryDialog(),
  );
  $("shared-cats-review").addEventListener("click", () => {
    // A toast behind an open dialog cannot be clicked, so this one closes.
    $("shared-cats-dialog").close();
    openSimilarNamesDialog().catch(report);
  });
  $("shared-cat-name").addEventListener("input", updateSharedCategoryNote);

  handleForm(
    "shared-cat-form",
    "shared-cat-dialog",
    "shared-cat-error",
    async () => {
      const input = {
        name: $("shared-cat-name").value,
        description: $("shared-cat-description").value,
        otherNames: $("shared-cat-others").value.split("\n"),
      };
      const next = structuredClone(state.data);
      const from = editingName;
      if (!from) {
        const { name } = addSharedCategory(next, input);
        await saveFromList(
          next,
          `“${name}” is now shared.`,
          `Before sharing “${name}”`,
        );
        return;
      }
      const { name } = updateSharedCategory(next, from, input);
      await saveFromList(
        next,
        name === from ? `Updated “${name}”.` : `Renamed to “${name}”.`,
        name === from
          ? `Before editing shared category “${name}”`
          : `Before renaming “${from}” → “${name}” everywhere`,
      );
      followRenamedCategory(from, name);
    },
  );
}
