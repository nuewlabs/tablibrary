// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Importing pages from open browser tabs.

import {
  canonicalUrlKey,
  findPageByUrl,
  isImportPreselected,
  uniqueByCanonicalUrl,
} from "../organizer.js";
import { handleForm, save, saveSiteIcons, showDialog } from "./data.js";
import { el, host, hue, toast } from "./dom.js";
import {
  currentCategory,
  findIndex,
  populateWorkspaceSelect,
} from "./page-editor.js";
import { render } from "./render.js";
import { $, state } from "./state.js";
import { defaultTargetWorkspaceId, workspaceById } from "./workspaces.js";

// Import: Chrome bridge snapshots and exported JSON files share one picker.
export function findSavedPage(workspaceId, url) {
  return findPageByUrl(state.allTabs, workspaceId, url);
}

export function prepareImport(snapshot, { fromFile = false } = {}) {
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

export function updateSelection() {
  const checked = [...$("import-list").querySelectorAll("input:checked")];
  const count = checked.length;
  const updates = checked.filter((input) => input.dataset.existing === "true")
    .length;
  $("selection-count").textContent = updates
    ? `${count} selected · ${updates} will update`
    : `${count} selected`;
  $("confirm-import").disabled = !count || state.busy;
}

/** Wires this feature's controls; called once at startup. */
export function initImport() {
  $("import-workspace").addEventListener("change", () => {
    if (state.importing) renderImportList($("import-workspace").value);
  });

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
    const targetWsId = $("import-workspace").value ||
      defaultTargetWorkspaceId();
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
        const freshTitle = typeof tab.title === "string"
          ? tab.title.trim()
          : "";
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
}
