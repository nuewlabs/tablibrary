// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Encrypted secure notes in the page pane.

import {
  formatByteSize,
  noteByteLength,
  renderSafeMarkdown,
  serializeNoteSave,
  toggleTaskLine,
} from "../notes.js";
import { el, toast } from "./dom.js";
import { setNotesWide } from "./notes-ui.js";
import { notesState } from "./page-editor.js";
import { setDetailsPanel } from "./page-pane.js";
import { copy } from "./page-rows.js";
import { render } from "./render.js";
import { $, state } from "./state.js";
import { toastDeleted } from "./vault-deleted.js";
import {
  copyVaultSecret,
  defaultVeLabel,
  deleteExternalLinkById,
  openVaultUnlockDialog,
  refreshVaultEntriesInApp,
  renderPageCredentialPanels,
  setEyeToggleState,
  vaultApi,
  vaultUiState,
} from "./vault-ui.js";

// Secure notes tab: one encrypted Markdown note per page (Local Vault entry of kind "sensitive-note").
const MAX_SECURE_NOTE_BYTES = 64 * 1024;

export const secureState = {
  pageId: null,
  generation: 0,
  entryId: null,
  draftId: null,
  revealed: false,
  lastSavedText: "",
  saving: false,
  timer: null,
  mode: "read",
};

function pageSecureEntry(pageId) {
  if (!vaultUiState.unlocked || !pageId) return null;
  return vaultUiState.entries.find((e) =>
    e.kind === "sensitive-note" &&
    Array.isArray(e.linkedPageIds) &&
    e.linkedPageIds.includes(pageId)
  ) || null;
}

export function clearSecureNote() {
  secureState.generation += 1;
  clearTimeout(secureState.timer);
  secureState.timer = null;
  secureState.pageId = null;
  secureState.entryId = null;
  secureState.draftId = null;
  secureState.saving = false;
  secureState.revealed = false;
  secureState.lastSavedText = "";
  $("secure-editor").value = "";
  $("secure-preview").replaceChildren();
  $("secure-error").textContent = "";
}

function setSecureStateText(text, dirty = false) {
  const stateEl = $("secure-state");
  stateEl.textContent = text;
  stateEl.classList.toggle("is-dirty", dirty);
}

function updateSecureBytes() {
  const bytes = noteByteLength($("secure-editor").value);
  const bytesEl = $("secure-bytes");
  bytesEl.textContent = `${formatByteSize(bytes)} / ${
    MAX_SECURE_NOTE_BYTES / 1024
  } KiB`;
  bytesEl.classList.toggle("is-over", bytes > MAX_SECURE_NOTE_BYTES);
}

function renderSecurePreview() {
  const preview = $("secure-preview");
  const text = $("secure-editor").value;
  if (!text.trim()) {
    preview.innerHTML =
      '<p class="notes-empty-hint">No secure note yet. Click <strong>Edit</strong> or double-click here to start writing.</p>';
    return;
  }
  preview.innerHTML = renderSafeMarkdown(text).html;
  for (const cb of preview.querySelectorAll("input[data-task-line]")) {
    cb.addEventListener("change", () => {
      const editor = $("secure-editor");
      const next = toggleTaskLine(
        editor.value,
        Number(cb.dataset.taskLine),
        cb.checked,
      );
      if (next !== editor.value) {
        editor.value = next;
        secureEdited();
        renderSecurePreview();
      }
    });
  }
  for (const btn of preview.querySelectorAll(".note-code-copy")) {
    btn.addEventListener(
      "click",
      () => copy(btn.dataset.copyCode || "", "Copied code snippet"),
    );
  }
}

export function setSecureMode(mode, { focus = false } = {}) {
  secureState.mode = mode;
  $("secure-mode-read").setAttribute("aria-pressed", String(mode === "read"));
  $("secure-mode-edit").setAttribute("aria-pressed", String(mode === "edit"));
  $("secure-mode-split").setAttribute("aria-pressed", String(mode === "split"));
  $("secure-workspace").classList.toggle("is-split", mode === "split");
  $("secure-editor").hidden = mode === "read";
  $("secure-preview").hidden = mode === "edit";
  $("secure-md-toolbar").hidden = mode === "read";
  if (mode === "split" && !notesState.wide) setNotesWide(true);
  if (mode !== "edit") renderSecurePreview();
  if (focus && mode !== "read") $("secure-editor").focus();
}

export function secureEdited() {
  scheduleSecureSave();
  updateSecureBytes();
  if (secureState.mode === "split") renderSecurePreview();
}

function eyeIcon(off = false) {
  const svg = $("secure-toggle").querySelector(off ? ".eye-off" : ".eye-open")
    .cloneNode(true);
  svg.removeAttribute("hidden");
  svg.setAttribute("aria-hidden", "true");
  return svg;
}

function showSecureCover(text, buttonLabel, action) {
  $("secure-cover").hidden = false;
  $("secure-cover-text").textContent = text;
  $("secure-cover-btn").textContent = buttonLabel;
  if (action === "reveal") $("secure-cover-btn").prepend(eyeIcon());
  $("secure-cover-btn").dataset.action = action;
  $("secure-workspace").hidden = true;
  $("secure-seg").hidden = true;
  $("secure-md-toolbar").hidden = true;
  $("secure-bytes").hidden = true;
  $("secure-copy").hidden = true;
}

export function renderSecureNote({ tab, status, linkedNotes, pageCount }) {
  const isBuiltIn = status.provider !== "external";
  const unlocked = isBuiltIn && vaultUiState.unlocked;
  const toggle = $("secure-toggle");
  const links = $("secure-links");
  links.hidden = true;
  links.replaceChildren();
  $("page-tab-secure").querySelector(".lock-closed").hidden = unlocked;
  $("page-tab-secure").querySelector(".lock-open").hidden = !unlocked;

  if (!isBuiltIn) {
    const mgrName = status.externalManagerName || "Password Manager";
    const secureLinks = notesState.externalLinks.filter((l) =>
      l.kind === "sensitive-note"
    );
    $("page-tab-secure-dot").hidden = !secureLinks.length;
    toggle.hidden = true;
    setSecureStateText(`Stored in ${mgrName}`);
    showSecureCover(
      secureLinks.length
        ? `Secure note kept in ${mgrName}.`
        : `Link a secure note from ${mgrName} to this page.`,
      secureLinks.length ? "Change link" : "+ Link item",
      "external-link",
    );
    if (secureLinks.length) {
      links.hidden = false;
      links.replaceChildren(
        ...secureLinks.map((link) => {
          const row = el("div", "cred-kv-row");
          row.append(el("span", "cred-kv-val", link.label));
          const unlink = el("button", "button small", "Unlink");
          unlink.type = "button";
          unlink.addEventListener(
            "click",
            () => deleteExternalLinkById(link.id),
          );
          row.append(unlink);
          return row;
        }),
      );
    }
    return;
  }

  if (secureState.pageId !== tab.libraryId) {
    clearSecureNote();
    secureState.pageId = tab.libraryId;
  }

  if (!unlocked) {
    if (secureState.entryId || secureState.revealed) {
      clearSecureNote();
      secureState.pageId = tab.libraryId;
    }
    const saved = linkedNotes.length > 0 || Boolean(pageCount.hasSensitiveNote);
    $("page-tab-secure-dot").hidden = !saved;
    toggle.hidden = true;
    setSecureStateText("Encrypted");
    showSecureCover(
      saved
        ? "This page has an encrypted note. Unlock your vault to read or edit it."
        : "Add a secure note for recovery codes, keys, or other secrets. It will be encrypted in your Local Vault.",
      saved ? "Unlock" : "Add secure note",
      "unlock",
    );
    return;
  }

  if (!secureState.saving && !secureState.entryId && !secureState.revealed) {
    secureState.entryId = pageSecureEntry(tab.libraryId)?.id || null;
  }
  const hasEntry = Boolean(secureState.entryId);
  $("page-tab-secure-dot").hidden = !hasEntry;
  toggle.hidden = !hasEntry;
  setEyeToggleState(toggle, secureState.revealed, "secure note");
  if (hasEntry && !secureState.revealed) {
    setSecureStateText("Encrypted · Hidden");
    showSecureCover(
      "Your secure note is hidden.",
      "Show secure note",
      "reveal",
    );
    return;
  }
  $("secure-cover").hidden = true;
  $("secure-workspace").hidden = false;
  $("secure-seg").hidden = false;
  $("secure-bytes").hidden = false;
  $("secure-copy").hidden = !hasEntry;
  if (!secureState.saving && !secureState.timer) {
    setSecureStateText(
      hasEntry ? "Encrypted · Saved" : "Encrypted as you type",
    );
  }
  updateSecureBytes();
  const mode = $("secure-editor").value.trim() ? secureState.mode : "edit";
  setSecureMode(mode);
}

async function revealSecureNote() {
  const entryId = secureState.entryId;
  if (!entryId) return;
  const generation = secureState.generation;
  $("secure-error").textContent = "";
  try {
    const res = await vaultApi(
      `/api/vault/entries/${encodeURIComponent(entryId)}/reveal`,
      {},
    );
    if (
      secureState.generation !== generation || secureState.entryId !== entryId
    ) return;
    const text = res.entry?.secureNote || "";
    $("secure-editor").value = text;
    secureState.lastSavedText = text;
    secureState.revealed = true;
    secureState.mode = text.trim() ? "read" : "edit";
    renderPageCredentialPanels();
  } catch (error) {
    if (secureState.generation === generation) {
      $("secure-error").textContent = error.message;
    }
  }
}

async function hideSecureNote() {
  const generation = secureState.generation;
  if (!await flushSecureSave() || generation !== secureState.generation) return;
  const pageId = secureState.pageId;
  const entryId = secureState.entryId;
  clearSecureNote();
  secureState.pageId = pageId;
  secureState.entryId = entryId;
  renderPageCredentialPanels();
}

export function activateSecureNote() {
  if (state.credStatus?.provider === "external") {
    setDetailsPanel("logins");
    $("external-link-details").open = true;
    $("ext-link-kind").value = "sensitive-note";
    $("ext-link-url-wrap").hidden = true;
    $("ext-link-label").focus();
    return;
  }
  setDetailsPanel("secure");
  const focusEditor = () => {
    if (!$("secure-workspace").hidden && !$("secure-editor").hidden) {
      $("secure-editor").focus();
    }
  };
  if (!vaultUiState.unlocked) {
    openVaultUnlockDialog({
      onAfterUnlock: async () => {
        renderPageCredentialPanels();
        if (secureState.entryId) await revealSecureNote();
        focusEditor();
      },
    });
  } else if (secureState.entryId && !secureState.revealed) {
    revealSecureNote().then(focusEditor);
  } else {
    focusEditor();
  }
}

function scheduleSecureSave() {
  clearTimeout(secureState.timer);
  const text = $("secure-editor").value;
  if (noteByteLength(text) > MAX_SECURE_NOTE_BYTES) {
    secureState.timer = null;
    setSecureStateText(
      `Too large (max ${MAX_SECURE_NOTE_BYTES / 1024} KiB)`,
      true,
    );
    return;
  }
  setSecureStateText("Unsaved changes…", true);
  secureState.timer = setTimeout(() => {
    secureState.timer = null;
    flushSecureSave();
  }, 1200);
}

const queueSecureSave = serializeNoteSave(persistSecureNote);

export async function flushSecureSave() {
  clearTimeout(secureState.timer);
  secureState.timer = null;
  const generation = secureState.generation;
  do {
    if (!await queueSecureSave(generation)) return false;
  } while (
    generation === secureState.generation &&
    secureState.pageId && vaultUiState.unlocked &&
    $("secure-editor").value !== secureState.lastSavedText
  );
  return true;
}

async function persistSecureNote(generation) {
  const isCurrent = () => generation === secureState.generation;
  const { pageId, entryId } = secureState;
  if (!isCurrent() || !pageId || !vaultUiState.unlocked) return true;
  const text = $("secure-editor").value;
  if (text === secureState.lastSavedText) return true;
  if (noteByteLength(text) > MAX_SECURE_NOTE_BYTES) {
    setSecureStateText(
      `Too large (max ${MAX_SECURE_NOTE_BYTES / 1024} KiB)`,
      true,
    );
    return false;
  }
  if (!entryId && !text.trim()) {
    secureState.lastSavedText = text;
    setSecureStateText("Encrypted as you type");
    return true;
  }
  const existing = vaultUiState.entries.find((e) => e.id === entryId);
  const onlyThisPage = !existing?.linkedPageIds?.length ||
    (existing.linkedPageIds.length === 1 &&
      existing.linkedPageIds[0] === pageId);
  secureState.saving = true;
  setSecureStateText("Encrypting…", true);
  try {
    let res;
    let savedId = null;
    if (entryId && !text.trim() && onlyThisPage) {
      res = await vaultApi(
        `/api/vault/entries/${encodeURIComponent(entryId)}/delete`,
        {},
      );
      toastDeleted(res.deletedId);
    } else {
      const id = entryId || (secureState.draftId ??= crypto.randomUUID());
      res = await vaultApi("/api/vault/entries/upsert", {
        entry: {
          id,
          kind: "sensitive-note",
          label: existing?.label ||
            defaultVeLabel("sensitive-note", "", pageId),
          secureNote: text,
        },
        bindPageId: entryId ? null : pageId,
        preferred: false,
      });
      savedId = id;
    }
    if (!isCurrent()) return true;
    if (res?.status) state.credStatus = res.status;
    secureState.entryId = savedId;
    secureState.draftId = null;
    secureState.revealed = Boolean(savedId);
    secureState.lastSavedText = text;
    $("secure-error").textContent = "";
    await refreshVaultEntriesInApp().catch((error) => {
      if (isCurrent()) {
        $("secure-error").textContent =
          `Saved; refresh failed: ${error.message}`;
      }
    });
    if (!isCurrent()) return true;
    render();
    renderPageCredentialPanels();
    return true;
  } catch (error) {
    if (isCurrent()) {
      $("secure-error").textContent = error.message;
      setSecureStateText("Not saved", true);
    } else if (!vaultUiState.unlocked) {
      toast("The vault locked before your secure note could be saved.");
    }
    return false;
  } finally {
    if (isCurrent()) {
      secureState.saving = false;
      if (text === secureState.lastSavedText) {
        setSecureStateText(
          $("secure-editor").value !== text
            ? "Unsaved changes…"
            : secureState.entryId
            ? "Encrypted · Saved"
            : "Encrypted as you type",
          $("secure-editor").value !== text,
        );
      }
    }
  }
}

/** Wires this feature's controls; called once at startup. */
export function initSecureNotes() {
  $("secure-editor").addEventListener("input", secureEdited);

  $("secure-editor").addEventListener("blur", () => flushSecureSave());

  $("secure-preview").addEventListener(
    "dblclick",
    () => setSecureMode("edit", { focus: true }),
  );

  $("secure-mode-read").addEventListener("click", () => setSecureMode("read"));

  $("secure-mode-edit").addEventListener(
    "click",
    () => setSecureMode("edit", { focus: true }),
  );

  $("secure-mode-split").addEventListener(
    "click",
    () => setSecureMode("split", { focus: true }),
  );

  $("secure-cover-btn").addEventListener("click", () => {
    if ($("secure-cover-btn").dataset.action === "reveal") {
      revealSecureNote();
    } else {
      activateSecureNote();
    }
  });

  $("secure-toggle").addEventListener("click", () => {
    if (secureState.revealed) hideSecureNote();
    else revealSecureNote();
  });

  $("secure-copy").addEventListener("click", async () => {
    try {
      await copyVaultSecret({ text: $("secure-editor").value }, "secure note");
    } catch (error) {
      toast(error.message);
    }
  });
}
