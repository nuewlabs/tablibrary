// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Snapshots: history, restore, and archived libraries.

import {
  apiRequest,
  applySavedLibrary,
  handleForm,
  setBusy,
  showDialog,
  switchWorkspace,
} from "./data.js";
import { el, toast } from "./dom.js";
import { syncUrl } from "./routing.js";
import { $, state, WORKSPACE_HANDLE_RE } from "./state.js";
import { slugifyWorkspaceId, workspaceDot } from "./workspaces.js";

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

export async function restoreSnapshot(id, { name = null, handle = null } = {}) {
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

export async function openHistoryDialog({ pushHistory = true } = {}) {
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

/** Wires this feature's controls; called once at startup. */
export function initHistory() {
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
}
