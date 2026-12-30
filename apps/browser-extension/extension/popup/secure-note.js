// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Reading, writing, and deleting the page's encrypted secure notes.

import { hostOf, secureNoteEntry } from "./model.js";
import { pageTitle, savePageInLibrary, saveVaultEntry } from "./page.js";
import { $, state } from "./state.js";
import {
  armDelete,
  clearStatus,
  confirmDelete,
  copySecret,
  onClick,
  send,
  showStatus,
  showView,
} from "./ui.js";
import { reloadEntries } from "./vault.js";

function setSecureMode(mode) {
  const { entry, text } = state.secure;
  const editing = mode === "edit";
  $("secure-mode-read").setAttribute("aria-pressed", String(!editing));
  $("secure-mode-edit").setAttribute("aria-pressed", String(editing));
  $("secure-read").hidden = editing;
  $("secure-read").textContent = text || "Empty note";
  $("secure-edit").hidden = !editing;
  if (editing) $("secure-edit").value = text;
  const unsavedPage = !entry && !state.page.context;
  $("secure-hint").textContent = unsavedPage
    ? "Saving also opens TabLibrary to save this page."
    : "Encrypted in your Local Vault";
  $("secure-hint").hidden = editing && !unsavedPage;
  armDelete($("secure-delete"));
  $("secure-delete").hidden = !(editing && entry);
  $("secure-cancel").hidden = !editing;
  $("secure-save").hidden = !editing;
  if (editing) $("secure-edit").focus();
}

/** Opens `entry` to read, or a new secure note to write. */
export async function openSecureView(entry = null) {
  clearStatus();
  let text = "";
  if (entry) {
    try {
      const res = await send({
        type: "VAULT_GET_ENTRY_SECRET",
        entryId: entry.id,
      });
      text = res.entry?.secureNote || "";
    } catch (error) {
      showStatus(error.message);
      return;
    }
  }
  showView("secure", {
    title: entry ? "Secure note" : "New secure note",
    ctx: hostOf(state.tab.url),
  });
  state.secure = { entry, text, draftId: null };
  $("secure-toolbar").hidden = !entry;
  setSecureMode(entry ? "read" : "edit");
}

async function saveSecureNote() {
  if (state.busy.save) return;
  clearStatus();
  const text = $("secure-edit").value;
  if (!text.trim()) {
    showStatus("Write something to save.");
    $("secure-edit").focus();
    return;
  }
  const secure = state.secure;
  const isNew = !secure.entry;
  state.busy.save = true;
  try {
    await saveVaultEntry(
      secureNoteEntry(text, {
        entry: secure.entry,
        newId: secure.draftId ??= crypto.randomUUID(),
        pageTitle: pageTitle(),
      }),
      { linkToPage: isNew },
    );
    if (isNew && !state.page.context && state.tab.isWebPage) {
      await savePageInLibrary();
      return;
    }
    if (isNew) {
      showView("main");
    } else {
      secure.text = text;
      setSecureMode("read");
    }
    await reloadEntries();
    showStatus("Secure note saved.", { ok: true });
  } catch (error) {
    showStatus(error.message);
  } finally {
    state.busy.save = false;
  }
}

export function initSecureNote() {
  onClick("secure-mode-read", () => setSecureMode("read"));
  onClick("secure-mode-edit", () => setSecureMode("edit"));
  onClick("secure-hide", () => showView("main"));
  onClick("secure-copy", () => {
    copySecret({ text: state.secure.text }, "secure note").catch((e) =>
      showStatus(e.message)
    );
  });
  onClick("secure-cancel", () => {
    if (state.secure.entry) setSecureMode("read");
    else showView("main");
  });
  onClick("secure-save", saveSecureNote);
  onClick("secure-delete", async () => {
    const { entry } = state.secure;
    if (!entry || !confirmDelete($("secure-delete"))) return;
    try {
      await send({ type: "VAULT_DELETE_ENTRY", entryId: entry.id });
      showView("main");
      await reloadEntries();
      showStatus(
        "Secure note deleted. Restore it in TabLibrary within 30 days.",
        { ok: true },
      );
    } catch (error) {
      showStatus(error.message);
    }
  });
}
