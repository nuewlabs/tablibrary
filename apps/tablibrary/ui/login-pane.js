// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// The login pane: one login's details and linked pages, beside the Logins
// view. Details shows the same form as the entry dialog, moved in here while
// the pane is open, and loads its secrets only once that tab is shown.

import { pageForLogin } from "./change-password.js";
import { el, isPlainClick, toast } from "./dom.js";
import { hideIconTip } from "./icons.js";
import { closeContextMenus } from "./menus.js";
import { openSingleTab } from "./opening.js";
import { openPageDetails } from "./page-pane.js";
import { closeSuggest } from "./palette.js";
import { $, state } from "./state.js";
import {
  createPicker,
  linkLogin,
  pageOption,
  pagePickerOptions,
  unlinkButton,
} from "./vault-link.js";
import { blankEntryForm, fillEntryForm, vaultUiState } from "./vault-ui.js";

const pane = {
  entryId: "",
  tab: "details",
  loaded: false,
  saved: "",
  closeAfterSave: false,
};

const picker = createPicker("lp");

export const loginPaneOpen = () => !$("login-backdrop").hidden;

const paneEntry = () =>
  vaultUiState.entries.find((entry) => entry.id === pane.entryId);

const formValues = () =>
  JSON.stringify([...$("ve-form").elements].map((field) => field.value));

const isDirty = () => pane.loaded && formValues() !== pane.saved;

const linkedPages = (entry) => {
  const linked = new Set(entry.linkedPageIds || []);
  return (state.allTabs || []).filter((page) => linked.has(page.libraryId));
};

async function loadForm() {
  const { entryId } = pane;
  try {
    await fillEntryForm(entryId);
  } catch (error) {
    toast(error.message);
    return false;
  }
  if (entryId !== pane.entryId) return false;
  $("lp-details").append($("ve-form"));
  pane.loaded = true;
  pane.saved = formValues();
  return true;
}

function renderHeader(entry) {
  const url = entry.loginUrl || entry.approvedOrigins?.[0] || "";
  $("lp-title").textContent = entry.label || entry.username || "Saved login";
  const link = $("lp-url");
  link.textContent = url;
  link.dataset.tip = url;
  if (/^https?:/i.test(url)) link.href = url;
  else link.removeAttribute("href");
}

function linkedPageRow(entry, page) {
  const { title, sub } = pageOption(page);
  const row = el("li", "lp-page");
  const open = el("button", "lp-page-open");
  open.type = "button";
  open.append(
    el("span", "login-card-title-text", title),
    el("span", "login-card-sub", sub),
  );
  open.addEventListener("click", () => {
    if (closeLoginPane()) openPageDetails(page, { panel: "logins" });
  });
  row.append(open, unlinkButton(entry, page));
  return row;
}

function renderPages(entry) {
  const pages = linkedPages(entry);
  $("lp-tab-pages-count").textContent = String(pages.length);
  $("lp-tab-pages-count").hidden = !pages.length;
  $("lp-linked").replaceChildren(
    ...pages.map((page) => linkedPageRow(entry, page)),
  );
  $("lp-none").hidden = pages.length > 0;
  $("lp-link-title").textContent = pages.length
    ? "Link another page"
    : "Link to a page";
  picker.show({
    ...pagePickerOptions(entry),
    onPick: async (page) => {
      await linkLogin(entry, page);
      $("lp-filter").focus();
    },
  });
}

/** Shows a tab, loading the login's details the first time they are needed. */
async function showTab(tab) {
  if (tab === "details" && !pane.loaded && !await loadForm()) return;
  pane.tab = tab;
  const details = tab === "details";
  $("lp-tab-details").setAttribute("aria-selected", String(details));
  $("lp-tab-pages").setAttribute("aria-selected", String(!details));
  $("lp-details").hidden = !details;
  $("lp-pages").hidden = details;
}

export async function openLoginPane(
  entry,
  { tab = "details", focusSearch = false } = {},
) {
  closeContextMenus();
  closeSuggest();
  hideIconTip();
  Object.assign(pane, {
    entryId: entry.id,
    loaded: false,
    closeAfterSave: false,
  });
  await showTab(tab);
  // Locking or a failed load while waiting leaves nothing to show.
  if (pane.entryId !== entry.id || (tab === "details" && !pane.loaded)) return;
  $("lp-filter").value = "";
  $("lp-unsaved").hidden = true;
  renderHeader(entry);
  renderPages(entry);
  $("login-backdrop").hidden = false;
  if (focusSearch) $("lp-filter").focus();
  else $(tab === "details" ? "lp-tab-details" : "lp-tab-pages").focus();
}

/** Closes the pane and clears its form. Unsaved changes keep it open and ask,
 * unless `discard` is set. Returns whether it is closed. */
export function closeLoginPane({ discard = false } = {}) {
  if (!loginPaneOpen()) {
    pane.entryId = "";
    return true;
  }
  if (!discard && isDirty()) {
    $("lp-unsaved").hidden = false;
    showTab("details");
    $("lp-save").focus();
    return false;
  }
  const { entryId } = pane;
  $("login-backdrop").hidden = true;
  Object.assign(pane, { entryId: "", loaded: false, saved: "" });
  blankEntryForm();
  $("vault-entry-dialog").querySelector(".dialog-panel").append($("ve-form"));
  $("lp-title").textContent = "";
  $("lp-url").textContent = "";
  $("lp-url").removeAttribute("href");
  delete $("lp-url").dataset.tip;
  $("lp-linked").replaceChildren();
  picker.clear();
  [...$("logins-view").querySelectorAll(".row")]
    .find((row) => row.dataset.entry === entryId)
    ?.querySelector(".title").focus();
  return true;
}

/** Called once the shared form has saved, when it was in the pane. */
export async function loginPaneSaved() {
  if (!loginPaneOpen()) return;
  if (pane.closeAfterSave) {
    closeLoginPane({ discard: true });
    return;
  }
  $("lp-unsaved").hidden = true;
  await loadForm();
}

/** Esc keeps editing when asked about unsaved changes, and closes otherwise. */
export function dismissLoginPane() {
  if (!$("lp-unsaved").hidden) $("lp-unsaved").hidden = true;
  else closeLoginPane();
}

/** Wires this feature's controls; called once at startup. */
export function initLoginPane() {
  picker.wire($("login-pane"));
  $("lp-close").addEventListener("click", () => closeLoginPane());
  $("lp-tab-details").addEventListener("click", () => showTab("details"));
  $("lp-tab-pages").addEventListener("click", () => showTab("pages"));
  $("lp-discard").addEventListener(
    "click",
    () => closeLoginPane({ discard: true }),
  );
  $("lp-save").addEventListener("click", () => {
    pane.closeAfterSave = true;
    $("ve-form").requestSubmit();
  });
  $("ve-cancel").addEventListener(
    "click",
    () => closeLoginPane({ discard: true }),
  );
  $("ve-form").addEventListener("input", () => {
    pane.closeAfterSave = false;
    $("lp-unsaved").hidden = true;
  });
  // Opens the site in the browser profile of a page the login is linked to.
  $("lp-url").addEventListener("click", (event) => {
    const url = event.currentTarget.href;
    const entry = paneEntry();
    if (!url || !entry || !isPlainClick(event)) return;
    event.preventDefault();
    openSingleTab({ ...pageForLogin(url, linkedPages(entry)), url });
  });
  document.addEventListener("vault-entries-loaded", () => {
    if (!loginPaneOpen()) return;
    const entry = paneEntry();
    if (!entry) {
      closeLoginPane({ discard: true });
      return;
    }
    renderHeader(entry);
    renderPages(entry);
  });
}
