// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Logins that no saved page shows, such as imported ones without a website.
// Page panels list only linked logins, so this is where the rest are found.

import { count, el, toast } from "./dom.js";
import { entriesWithoutPage, sitePageFinder } from "./login-links.js";
import { $, state } from "./state.js";
import { openPagePicker, savedPageIds, statusNotifier } from "./vault-link.js";
import {
  buildAppVaultCard,
  ensureVaultUnlockedThen,
  refreshVaultEntriesInApp,
  vaultUiState,
} from "./vault-ui.js";

function matches(entry, query) {
  return [
    entry.label,
    entry.username,
    entry.loginUrl,
    ...(entry.approvedOrigins || []),
  ].some((text) => String(text || "").toLowerCase().includes(query));
}

const notify = statusNotifier("vn-status");

function cardGroup(entries, heading) {
  const group = el("section");
  if (heading) group.append(el("h3", "logins-sec-label", heading));
  const list = el("div", "vn-cards");
  list.setAttribute("role", "list");
  list.setAttribute("aria-label", heading || "Logins without a page");
  list.append(...entries.map((entry) => {
    const card = buildAppVaultCard(entry, {
      onLink: () => openPagePicker(entry, notify),
    });
    card.setAttribute("role", "listitem");
    return card;
  }));
  group.append(list);
  return group;
}

function renderUnlinked() {
  const all = entriesWithoutPage(vaultUiState.entries, savedPageIds());
  const pagesOnSite = sitePageFinder(state.allTabs || []);
  const query = $("vn-filter").value.trim().toLowerCase();
  const shown = query ? all.filter((entry) => matches(entry, query)) : all;
  // Logins with a saved page on their site are quick to link, so they lead.
  const matched = shown.filter((entry) => pagesOnSite(entry).length);
  const others = shown.filter((entry) => !pagesOnSite(entry).length);
  $("vn-list").replaceChildren(
    ...(matched.length ? [cardGroup(matched, "Matches a saved page")] : []),
    ...(others.length
      ? [cardGroup(others, matched.length ? "Other logins" : "")]
      : []),
  );
  $("vn-list").hidden = !shown.length;
  $("vn-count").textContent = query
    ? `${shown.length} of ${all.length}`
    : count(all.length, "login");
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
    $("vn-status").replaceChildren();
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
    if (event.target.open) return;
    $("vn-list").replaceChildren();
    $("vn-status").replaceChildren();
  });
}
