// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Logins that no saved page shows, such as imported ones without a website.
// Page panels list only linked logins, so this is where the rest are found.

import { toast } from "./dom.js";
import { $, state } from "./state.js";
import {
  buildAppVaultCard,
  ensureVaultUnlockedThen,
  refreshVaultEntriesInApp,
  vaultUiState,
} from "./vault-ui.js";

/** Entries linked to none of the saved pages, by name. Secure notes have
 * their own place on a page and are left out. */
export function entriesWithoutPage(entries, pageIds) {
  const saved = new Set(pageIds);
  return entries
    .filter((entry) =>
      entry.kind !== "sensitive-note" &&
      !(entry.linkedPageIds || []).some((id) => saved.has(id))
    )
    .sort((a, b) => a.label.localeCompare(b.label));
}

function matches(entry, query) {
  return [
    entry.label,
    entry.username,
    entry.loginUrl,
    ...(entry.approvedOrigins || []),
  ].some((text) => String(text || "").toLowerCase().includes(query));
}

function renderUnlinked() {
  const all = entriesWithoutPage(
    vaultUiState.entries,
    (state.allTabs || []).map((tab) => tab.libraryId),
  );
  const query = $("vn-filter").value.trim().toLowerCase();
  const shown = query ? all.filter((entry) => matches(entry, query)) : all;
  $("vn-list").replaceChildren(...shown.map((entry) => {
    const card = buildAppVaultCard(entry);
    card.setAttribute("role", "listitem");
    return card;
  }));
  $("vn-list").hidden = !shown.length;
  $("vn-count").textContent = query
    ? `${shown.length} of ${all.length}`
    : String(all.length);
  $("vn-empty").hidden = shown.length > 0;
  $("vn-empty").textContent = all.length
    ? "No logins match your search."
    : "Every login is linked to a saved page.";
}

export function openVaultUnlinkedDialog() {
  ensureVaultUnlockedThen(async () => {
    try {
      await refreshVaultEntriesInApp();
    } catch (error) {
      toast(error.message);
      return;
    }
    $("vn-filter").value = "";
    renderUnlinked();
    const dlg = $("vault-unlinked-dialog");
    if (!dlg.open) dlg.showModal();
  });
}

export function initVaultUnlinked() {
  $("vault-unlinked-open").addEventListener("click", openVaultUnlinkedDialog);
  $("vn-filter").addEventListener("input", renderUnlinked);
  // Editing or deleting a login from the list reloads the vault's entries.
  document.addEventListener("vault-entries-loaded", () => {
    if ($("vault-unlinked-dialog").open) renderUnlinked();
  });
  // The close event arrives late, so the dialog may be open again by then.
  $("vault-unlinked-dialog").addEventListener("close", (event) => {
    if (!event.target.open) $("vn-list").replaceChildren();
  });
}
