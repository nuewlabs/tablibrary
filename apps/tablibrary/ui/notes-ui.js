// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Markdown page notes: editing, preview, outline, and autosave.

import {
  applyMarkdownEdit,
  continueListOnEnter,
  detectLikelySecret,
  formatByteSize,
  formatRelativeNoteTime,
  MAX_NOTE_BYTES,
  noteByteLength,
  renderSafeMarkdown,
  serializeNoteSave,
  toggleTaskLine,
  wrapUrlPaste,
} from "../notes.js";
import { apiRequest, syncWorkspaceSelection } from "./data.js";
import { el, toast } from "./dom.js";
import { iconSvg, showIconTip, tipAnchor } from "./icons.js";
import { findIndex, notesState } from "./page-editor.js";
import { copy } from "./page-rows.js";
import { render } from "./render.js";
import { flushSecureSave, secureEdited } from "./secure-notes.js";
import { $, state } from "./state.js";

export function activeNoteTab() {
  if (!notesState.pageId) return null;
  return state.allTabs.find((t) => t.libraryId === notesState.pageId) || null;
}

export function setNotesWide(wide) {
  notesState.wide = Boolean(wide);
  $("notes-drawer").classList.toggle("is-wide", notesState.wide);
  const btn = $("notes-expand-btn");
  const label = notesState.wide ? "Compact" : "Expand";
  btn.replaceChildren(iconSvg(notesState.wide ? "collapse" : "expand"));
  btn.dataset.tip = label;
  btn.setAttribute("aria-label", label);
  btn.setAttribute("aria-pressed", String(notesState.wide));
  if (tipAnchor === btn) showIconTip(btn);
}

export function setNotesMode(mode) {
  notesState.mode = mode;
  $("notes-mode-read").setAttribute("aria-pressed", String(mode === "read"));
  $("notes-mode-edit").setAttribute("aria-pressed", String(mode === "edit"));
  $("notes-mode-split").setAttribute("aria-pressed", String(mode === "split"));
  $("notes-workspace").classList.toggle("is-split", mode === "split");
  $("notes-editor").hidden = mode === "read";
  $("notes-preview").hidden = mode === "edit";
  $("notes-md-toolbar").hidden = mode === "read";
  if (mode === "split" && !notesState.wide) {
    setNotesWide(true);
  }
  if (mode === "read" || mode === "split") {
    renderNotesPreviewAndOutline();
  }
  if (mode === "edit" || mode === "split") {
    $("notes-editor").focus();
  }
}

function updateNotesSecretNudge(text) {
  if (notesState.nudgeDismissed) {
    $("notes-secret-nudge").hidden = true;
    return;
  }
  $("notes-secret-nudge").hidden = !detectLikelySecret(text);
}

export function updateNotesFooter({ dirty = false } = {}) {
  const text = $("notes-editor").value;
  const bytes = noteByteLength(text);
  const overLimit = bytes > MAX_NOTE_BYTES;
  const bytesEl = $("notes-bytes");
  bytesEl.textContent = `${formatByteSize(bytes)} / ${
    MAX_NOTE_BYTES / 1024
  } KiB`;
  bytesEl.classList.toggle("is-over", overLimit);
  updateNotesSecretNudge(text);

  const stateEl = $("notes-save-state");
  if (overLimit) {
    stateEl.className = "notes-save-state is-dirty";
    stateEl.textContent = `Too large (max ${MAX_NOTE_BYTES / 1024} KiB)`;
  } else if (notesState.conflict) {
    stateEl.className = "notes-save-state is-dirty";
    stateEl.textContent = "Conflict · draft preserved";
  } else if (notesState.saving) {
    stateEl.className = "notes-save-state is-dirty";
    stateEl.textContent = "Saving…";
  } else if (dirty || text !== notesState.lastSavedText) {
    stateEl.className = "notes-save-state is-dirty";
    stateEl.textContent = "Unsaved changes…";
  } else {
    stateEl.className = "notes-save-state";
    const rel = formatRelativeNoteTime(notesState.updatedAt);
    stateEl.textContent = rel ? `Saved · Updated ${rel}` : "Saved";
  }

  const snapPill = $("notes-snapshot-pill");
  if (notesState.editCount > 0) {
    snapPill.hidden = false;
    snapPill.textContent = notesState.editCount > 1
      ? `1 snapshot (${notesState.editCount} edits coalesced)`
      : "1 snapshot";
  } else {
    snapPill.hidden = true;
  }

  $("notes-save-now").disabled = notesState.saving || overLimit ||
    (!notesState.conflict && text === notesState.lastSavedText);
}

export function renderNotesPreviewAndOutline() {
  const text = $("notes-editor").value;
  const preview = $("notes-preview");
  const { html, headings } = renderSafeMarkdown(text);
  if (text.trim()) {
    preview.innerHTML = html;
  } else {
    preview.innerHTML =
      '<p class="notes-empty-hint">No note yet. Click <strong>Edit</strong> or double-click here to start writing.</p>';
  }

  for (const cb of preview.querySelectorAll("input[data-task-line]")) {
    cb.addEventListener("change", () => {
      const idx = Number(cb.dataset.taskLine);
      const next = toggleTaskLine($("notes-editor").value, idx, cb.checked);
      if (next !== $("notes-editor").value) {
        $("notes-editor").value = next;
        renderNotesPreviewAndOutline();
        scheduleNoteAutosave();
      }
    });
  }

  for (const btn of preview.querySelectorAll(".note-code-copy")) {
    btn.addEventListener("click", () => {
      const snippet = btn.dataset.copyCode || "";
      copy(snippet, "Copied code snippet");
      const prev = btn.textContent;
      btn.textContent = "Copied ✓";
      setTimeout(() => {
        btn.textContent = prev;
      }, 1200);
    });
  }

  const outline = $("notes-outline");
  if (headings.length >= 3) {
    outline.hidden = false;
    const label = el("span", "notes-outline-label", "Outline");
    const chips = headings.map((h) => {
      const btn = el("button", "notes-outline-chip", h.text);
      btn.type = "button";
      btn.addEventListener("click", () => {
        if (notesState.mode === "edit") setNotesMode("read");
        const target = document.getElementById(h.id);
        target?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      return btn;
    });
    outline.replaceChildren(label, ...chips);
  } else {
    outline.hidden = true;
    outline.replaceChildren();
  }
}

function scheduleNoteAutosave() {
  updateNotesFooter({ dirty: true });
  if (notesState.conflict) return;
  clearTimeout(notesState.autosaveTimer);
  notesState.autosaveTimer = setTimeout(() => {
    notesState.autosaveTimer = null;
    saveActiveNote({ immediate: false });
  }, 1200);
}

const queuePlainNoteSave = serializeNoteSave(persistActiveNote);

export function saveActiveNote({ immediate = false } = {}) {
  clearTimeout(notesState.autosaveTimer);
  notesState.autosaveTimer = null;
  return queuePlainNoteSave(notesState.generation, immediate);
}

async function persistActiveNote(generation, immediate) {
  const { pageId, workspaceId } = notesState;
  const isCurrent = () => notesState.generation === generation;
  if (!isCurrent() || !pageId || !workspaceId) return true;
  if (notesState.conflict && !immediate) return false;
  const text = $("notes-editor").value;
  if (!notesState.conflict && text === notesState.lastSavedText) {
    updateNotesFooter({ dirty: false });
    return true;
  }
  if (noteByteLength(text) > MAX_NOTE_BYTES) {
    $("notes-error").textContent = `Page note exceeds the ${
      MAX_NOTE_BYTES / 1024
    } KiB limit.`;
    updateNotesFooter({ dirty: true });
    return false;
  }

  notesState.saving = true;
  $("notes-error").textContent = "";
  updateNotesFooter({ dirty: true });

  const expectedVersion = notesState.conflict && notesState.latestServerVersion
    ? notesState.latestServerVersion
    : state.version;
  const recordSnapshot = !notesState.sessionSnapshotRecorded;
  const endpoint = `/api/ws/${encodeURIComponent(workspaceId)}/pages/${
    encodeURIComponent(pageId)
  }`;

  try {
    const result = await apiRequest(
      endpoint,
      {
        method: "PATCH",
        auth: true,
        body: {
          version: expectedVersion,
          notesMarkdown: text,
          recordSnapshot,
        },
        fallbackError: "Could not save note.",
      },
    );

    if (!isCurrent()) return true;
    const savedPage = result.page;
    if (
      result.version &&
      (state.version === expectedVersion || notesState.conflict)
    ) {
      state.version = result.version;
    }
    const idx = findIndex(state.data, pageId);
    if (idx !== -1 && savedPage) {
      const localPage = state.data.tabs[idx];
      if (savedPage.notesMarkdown) {
        localPage.notesMarkdown = savedPage.notesMarkdown;
        localPage.noteUpdatedAt = savedPage.noteUpdatedAt;
      } else {
        delete localPage.notesMarkdown;
        delete localPage.noteUpdatedAt;
      }
      state.allTabs = state.data.tabs;
      syncWorkspaceSelection({ pushHistory: false });
    }
    const hadNoteBefore = notesState.lastSavedText.trim().length > 0;
    const hasNoteNow = text.trim().length > 0;
    notesState.lastSavedText = typeof savedPage?.notesMarkdown === "string"
      ? savedPage.notesMarkdown
      : "";
    notesState.updatedAt = savedPage?.noteUpdatedAt || null;
    notesState.sessionSnapshotRecorded = true;
    notesState.editCount += 1;
    notesState.conflict = false;
    notesState.latestServerVersion = null;
    notesState.latestServerNote = null;
    $("notes-conflict-banner").hidden = true;

    if (hadNoteBefore !== hasNoteNow) {
      render();
    }
    if (immediate) toast("Note saved");
    return true;
  } catch (error) {
    if (!isCurrent()) return true;
    if (error.status === 409) {
      notesState.conflict = true;
      $("notes-conflict-banner").hidden = false;
      try {
        const latest = await apiRequest(endpoint);
        if (!isCurrent()) return true;
        notesState.latestServerVersion = latest.version || null;
        notesState.latestServerNote =
          typeof latest.page?.notesMarkdown === "string"
            ? latest.page.notesMarkdown
            : "";
      } catch (fetchError) {
        if (isCurrent()) $("notes-error").textContent = fetchError.message;
      }
    } else {
      $("notes-error").textContent = error.message;
    }
    return false;
  } finally {
    if (isCurrent()) {
      notesState.saving = false;
      updateNotesFooter({
        dirty: $("notes-editor").value !== notesState.lastSavedText,
      });
    }
  }
}

function notesEdited() {
  scheduleNoteAutosave();
  if (notesState.mode === "split") renderNotesPreviewAndOutline();
}

const MARKDOWN_EDITORS = {
  "notes-editor": {
    onEdit: notesEdited,
    onSave: () => saveActiveNote({ immediate: true }),
  },
  "secure-editor": { onEdit: secureEdited, onSave: () => flushSecureSave() },
};

// Shared Markdown editing: shortcut formatting, URL paste-to-link, list continuation, save.
function wireMarkdownEditor(ta, { onEdit, onSave }) {
  ta.addEventListener("paste", (event) => {
    const pasted = (event.clipboardData || globalThis.clipboardData)?.getData(
      "text",
    );
    const wrapped = wrapUrlPaste(
      ta.value,
      ta.selectionStart,
      ta.selectionEnd,
      pasted,
    );
    if (wrapped) {
      event.preventDefault();
      ta.value = wrapped.text;
      ta.setSelectionRange(wrapped.cursor, wrapped.cursor);
      onEdit();
    }
  });
  ta.addEventListener("keydown", (event) => {
    const mod = event.metaKey || event.ctrlKey;
    if (mod && !event.altKey) {
      const k = event.key.toLowerCase();
      const map = { b: "bold", i: "italic", k: "link" };
      const action = map[k] || (event.shiftKey && k === "d" ? "dated" : null);
      if (action) {
        event.preventDefault();
        const next = applyMarkdownEdit(
          ta.value,
          ta.selectionStart,
          ta.selectionEnd,
          action,
        );
        ta.value = next.text;
        ta.setSelectionRange(next.selectionStart, next.selectionEnd);
        onEdit();
        return;
      }
      if (event.key === "Enter" || k === "s") {
        event.preventDefault();
        onSave();
        return;
      }
    }
    if (event.key === "Enter" && !mod && !event.shiftKey) {
      const next = continueListOnEnter(
        ta.value,
        ta.selectionStart,
        ta.selectionEnd,
      );
      if (next) {
        event.preventDefault();
        ta.value = next.text;
        ta.setSelectionRange(next.cursor, next.cursor);
        onEdit();
      }
    }
  });
}

/** Wires this feature's controls; called once at startup. */
export function initNotesUi() {
  for (const btn of document.querySelectorAll(".notes-md-toolbar [data-md]")) {
    btn.addEventListener("click", () => {
      const editorId = btn.closest(".notes-md-toolbar").dataset.editor;
      const ta = $(editorId);
      const next = applyMarkdownEdit(
        ta.value,
        ta.selectionStart,
        ta.selectionEnd,
        btn.dataset.md,
      );
      ta.value = next.text;
      ta.focus();
      ta.setSelectionRange(next.selectionStart, next.selectionEnd);
      MARKDOWN_EDITORS[editorId].onEdit();
    });
  }

  for (const [id, handlers] of Object.entries(MARKDOWN_EDITORS)) {
    wireMarkdownEditor($(id), handlers);
  }

  $("notes-editor").addEventListener("input", notesEdited);

  $("notes-editor").addEventListener("blur", () => {
    if (notesState.autosaveTimer && !notesState.conflict) {
      saveActiveNote({ immediate: false });
    }
  });
}
