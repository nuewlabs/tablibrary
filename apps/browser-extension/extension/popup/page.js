// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// The page card, its Markdown notes, and linking vault entries to the page.

import {
  hostOf,
  pageUrlKey,
  remainingPendingBinds,
  unboundEntryIds,
} from "./model.js";
import { $, state, vaultUnlocked } from "./state.js";
import { clearStatus, onClick, send, showStatus, showView } from "./ui.js";
import { reloadEntries } from "./vault.js";

/** Entry IDs created on an unsaved page, bound to it once TabLibrary saves it. */
const PENDING_BINDS_KEY = "pendingPageBinds";

export function pageTitle() {
  return state.page.context?.title || state.tab.title ||
    hostOf(state.tab.url) || "This page";
}

/** Opens the page in TabLibrary; `pane` picks the page pane tab for a saved page. */
export async function savePageInLibrary({ pane = null } = {}) {
  const workspace = state.page.context?.workspaceId;
  await send({
    type: "POPUP_SAVE_CURRENT",
    ...(workspace ? { workspace } : {}),
    ...(pane ? { pane } : {}),
  });
  globalThis.close();
}

// ---------- Pending page links ----------

async function readPendingBinds() {
  if (!chrome.storage?.session) return {};
  const stored = await chrome.storage.session.get(PENDING_BINDS_KEY);
  return stored?.[PENDING_BINDS_KEY] || {};
}

async function addPendingBind(entryId) {
  if (!chrome.storage?.session) {
    throw new Error("Browser storage for page links is unavailable.");
  }
  const pending = await readPendingBinds();
  const key = pageUrlKey(state.tab.url);
  pending[key] = [...new Set([...(pending[key] || []), entryId])];
  await chrome.storage.session.set({ [PENDING_BINDS_KEY]: pending });
}

/** Links entries created before this page was saved; true if any were linked. */
export async function applyPendingBinds() {
  $("link-retry").hidden = true;
  const pageId = state.page.context?.libraryId;
  if (!pageId || !vaultUnlocked()) return false;
  const key = pageUrlKey(state.tab.url);
  const attempted = (await readPendingBinds())[key];
  if (!attempted?.length) return false;
  let bound = false;
  const failed = [];
  for (
    const entryId of unboundEntryIds(attempted, state.vault.entries, pageId)
  ) {
    try {
      await send({
        type: "VAULT_BIND_PAGE",
        pageId,
        entryId,
        preferred: true,
      });
      bound = true;
    } catch (error) {
      failed.push(entryId);
      showStatus(
        `Saved in Local Vault, but could not link to this page: ${error.message}`,
      );
      $("link-retry").hidden = false;
    }
  }
  const latest = await readPendingBinds();
  await chrome.storage.session.set({
    [PENDING_BINDS_KEY]: remainingPendingBinds(latest, key, attempted, failed),
  });
  return bound;
}

/**
 * Saves vault changes; with `linkToPage`, links a new entry to the page, or
 * queues the link until TabLibrary saves the page.
 */
export async function saveVaultEntry(changes, { linkToPage = false } = {}) {
  const bindPageId = linkToPage && state.page.context?.libraryId;
  if (linkToPage && !bindPageId) await addPendingBind(changes.id);
  return await send({
    type: "VAULT_UPSERT_ENTRY",
    entry: changes,
    ...(bindPageId ? { bindPageId, preferred: true } : {}),
  });
}

// ---------- Page card and notes ----------

export function renderPageCard() {
  const { url, title, isWebPage } = state.tab;
  const context = state.page.context;
  const host = hostOf(url);
  $("page-title").textContent = isWebPage ? pageTitle() : (title || "This tab");
  let sub = host || url;
  if (isWebPage && context) {
    sub = [host, context.category].filter(Boolean).join(" · ");
  } else if (isWebPage && state.page.known) {
    sub = `${host} · Not saved`;
  }
  $("page-host").textContent = sub;

  const fav = $("page-fav");
  const letter = ($("page-title").textContent || "?").trim().charAt(0)
    .toUpperCase() || "?";
  fav.replaceChildren(letter);
  if (isWebPage) {
    const img = document.createElement("img");
    img.alt = "";
    img.src = chrome.runtime.getURL(
      `/_favicon/?pageUrl=${encodeURIComponent(url)}&size=32`,
    );
    img.addEventListener("load", () => fav.replaceChildren(img));
  }

  $("page-open").hidden = !(isWebPage && context);
  $("page-save").hidden = !(isWebPage && !context);
  $("other-notice").hidden = isWebPage;
}

export function renderNotes() {
  const context = state.page.context;
  $("notes-sec").hidden = !(state.tab.isWebPage && context);
  if (!context) return;
  const notes = String(context.notesMarkdown || "").trim();
  $("notes-text").textContent = notes;
  $("notes-text").hidden = !notes;
  $("notes-copy").hidden = !notes;
  $("notes-edit").hidden = !notes;
  $("notes-empty").hidden = Boolean(notes);
}

function openNotesEditor() {
  const context = state.page.context;
  if (!context) {
    showStatus("Save this page in TabLibrary before adding notes.");
    return;
  }
  const text = context.notesMarkdown;
  showView("notes", {
    title: text.trim() ? "Edit note" : "New note",
    ctx: hostOf(state.tab.url),
  });
  state.noteDraft = {
    pageId: context.libraryId,
    pageUrl: context.url,
    expectedNotesMarkdown: text,
  };
  $("notes-editor").value = text;
  $("notes-editor").focus();
}

async function saveNotes(event) {
  event.preventDefault();
  if (state.busy.note) return;
  clearStatus();
  const draft = state.noteDraft;
  if (!draft) {
    showStatus("Reopen the note editor before saving.");
    return;
  }
  const text = $("notes-editor").value;
  state.busy.note = true;
  const controls = ["notes-editor", "notes-save", "notes-cancel", "sub-back"];
  for (const id of controls) $(id).disabled = true;
  try {
    const res = await send({
      type: "VAULT_UPDATE_PAGE_NOTE",
      ...draft,
      notesMarkdown: text,
    });
    if (
      res.pageId !== draft.pageId ||
      typeof res.notesMarkdown !== "string"
    ) throw new Error("The note save returned an invalid response.");
    state.page.context.notesMarkdown = res.notesMarkdown;
    showView("main");
    renderNotes();
    showStatus("Note saved.", { ok: true });
  } catch (error) {
    showStatus(error.message);
  } finally {
    state.busy.note = false;
    for (const id of controls) $(id).disabled = false;
  }
}

export function initPage() {
  onClick("link-retry", async () => {
    clearStatus();
    try {
      if (await applyPendingBinds()) await reloadEntries();
      if ($("link-retry").hidden) {
        showStatus("Page links are up to date.", { ok: true });
      }
    } catch (error) {
      $("link-retry").hidden = false;
      showStatus(error.message);
    }
  });
  onClick(
    "page-save",
    () => savePageInLibrary().catch((e) => showStatus(e.message)),
  );
  onClick(
    "page-open",
    () =>
      savePageInLibrary({ pane: "page" }).catch((e) => showStatus(e.message)),
  );
  onClick("notes-edit", openNotesEditor);
  onClick("notes-empty", openNotesEditor);
  onClick(
    "notes-open-app",
    () =>
      savePageInLibrary({ pane: "notes" }).catch((e) => showStatus(e.message)),
  );
  onClick("notes-copy", () => {
    navigator.clipboard.writeText(state.page.context?.notesMarkdown || "")
      .then(
        () => showStatus("Copied notes.", { ok: true }),
        (e) => showStatus(e.message),
      );
  });
  $("notes-form").addEventListener("submit", saveNotes);
  onClick("notes-cancel", () => showView("main"));
}
