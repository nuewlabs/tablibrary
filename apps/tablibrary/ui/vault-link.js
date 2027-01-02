// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Linking saved logins to saved pages, started from either one.

import { el, toast } from "./dom.js";
import { hideIconTip, iconSvg } from "./icons.js";
import { loginChoices, pageChoices } from "./login-links.js";
import { render } from "./render.js";
import { $, state } from "./state.js";
import {
  credentialPill,
  ensureVaultUnlockedThen,
  refreshVaultEntriesInApp,
  renderPageCredentialPanels,
  vaultApi,
  vaultUiState,
} from "./vault-ui.js";
import { workspaceById } from "./workspaces.js";

const MAX_SHOWN = 50;

const picker = { groups: [], onPick: null, noMatch: "", busy: false };

const loginName = (entry) => entry.username || entry.label || "Saved login";

const pageName = (page) => page.title || page.url || "Untitled";

export const savedPageIds = () =>
  (state.allTabs || []).map((tab) => tab.libraryId);

async function setLink(entryId, pageId, linked, preferred = false) {
  const res = await vaultApi(
    `/api/vault/bindings/${linked ? "bind" : "unbind"}`,
    linked ? { pageId, entryId, preferred } : { pageId, entryId },
  );
  if (res?.status) state.credStatus = res.status;
  await refreshVaultEntriesInApp();
  render();
  renderPageCredentialPanels();
}

/** An Undo button for a toast that runs `undo` and reports how it went. */
function undoAction(undo, done) {
  return {
    label: "Undo",
    onClick: () =>
      ensureVaultUnlockedThen(async () => {
        try {
          await undo();
          toast(done);
        } catch (error) {
          toast(error.message);
        }
      }),
  };
}

export async function linkLogin(entry, page) {
  await setLink(entry.id, page.libraryId, true);
  toast(
    `Linked ${loginName(entry)} to ${pageName(page).slice(0, 56)}`,
    undoAction(
      () => setLink(entry.id, page.libraryId, false),
      "Link removed",
    ),
  );
}

async function unlinkLogin(entry, page) {
  const preferred = (entry.preferredPageIds || []).includes(page.libraryId);
  await setLink(entry.id, page.libraryId, false);
  toast(
    `Unlinked from ${pageName(page).slice(0, 56)} · still in your vault`,
    undoAction(
      () => setLink(entry.id, page.libraryId, true, preferred),
      "Linked again",
    ),
  );
}

/** An icon button that unlinks on a second click, as Delete does. Moving away
 * from it cancels. */
export function unlinkButton(entry, page) {
  const button = el("button");
  button.type = "button";
  let armed;
  const arm = (next) => {
    armed = next;
    button.className = armed
      ? "unlink-btn button small danger-subtle"
      : "unlink-btn app-pw-icon";
    const label = armed ? "Confirm unlink" : "Unlink from page";
    button.setAttribute("aria-label", `${label}: ${pageName(page)}`);
    if (armed) {
      button.textContent = label;
      delete button.dataset.tip;
      hideIconTip();
    } else {
      button.replaceChildren(iconSvg("unlink"));
      button.dataset.tip = label;
    }
  };
  arm(false);
  button.addEventListener("blur", () => arm(false));
  button.addEventListener("click", async () => {
    if (!armed) {
      arm(true);
      // Safari does not focus a clicked button, and blur needs focus.
      button.focus();
      return;
    }
    button.disabled = true;
    try {
      await unlinkLogin(entry, page);
    } catch (error) {
      button.disabled = false;
      arm(false);
      toast(error.message);
    }
  });
  return button;
}

function optionButton({ title, sub, pill, value }) {
  const item = el("li");
  const button = el("button", "vl-option");
  button.type = "button";
  const meta = el("span", "login-card-meta");
  const line = el("span", "login-card-title");
  line.append(el("span", "login-card-title-text", title));
  if (pill) line.append(pill);
  meta.append(line);
  if (sub) meta.append(el("span", "login-card-sub", sub));
  button.append(meta, iconSvg("link"));
  button.addEventListener("click", () => pick(value));
  item.append(button);
  return item;
}

async function pick(value) {
  if (picker.busy) return;
  picker.busy = true;
  $("vl-error").textContent = "";
  try {
    await picker.onPick(value);
    $("vault-link-dialog").close();
  } catch (error) {
    $("vl-error").textContent = error.message;
  } finally {
    picker.busy = false;
  }
}

function renderPicker() {
  const words = $("vl-filter").value.trim().toLowerCase().split(/\s+/)
    .filter(Boolean);
  const nodes = [];
  let found = 0;
  let shown = 0;
  for (const { label, options } of picker.groups) {
    const hits = options.filter((option) =>
      words.every((word) => option.search.includes(word))
    );
    found += hits.length;
    const visible = hits.slice(0, MAX_SHOWN - shown);
    if (!visible.length) continue;
    shown += visible.length;
    const group = el("section", "vl-group");
    const list = el("ul", "vl-options");
    list.setAttribute("aria-label", label);
    list.append(...visible.map(optionButton));
    group.append(el("h3", "logins-sec-label", label), list);
    nodes.push(group);
  }
  $("vl-list").replaceChildren(...nodes);
  $("vl-list").hidden = !shown;
  $("vl-note").textContent = !found
    ? picker.noMatch
    : found > shown
    ? `Showing ${shown} of ${found.toLocaleString()}. Search to narrow the list.`
    : "";
}

function openPicker({ title, sub, placeholder, groups, noMatch, onPick }) {
  Object.assign(picker, { groups, noMatch, onPick, busy: false });
  $("vl-title").textContent = title;
  $("vl-sub").textContent = sub;
  $("vl-filter").value = "";
  $("vl-filter").placeholder = placeholder;
  $("vl-filter").setAttribute("aria-label", placeholder);
  $("vl-error").textContent = "";
  renderPicker();
  const dlg = $("vault-link-dialog");
  if (!dlg.open) dlg.showModal();
  $("vl-list").scrollTop = 0;
  $("vl-filter").focus();
}

const searchText = (parts) => parts.filter(Boolean).join(" ").toLowerCase();

function loginOption(entry) {
  const url = entry.loginUrl || entry.approvedOrigins?.[0] || "";
  const title = loginName(entry);
  return {
    value: entry,
    title,
    sub: [
      entry.label !== title ? entry.label : "",
      URL.canParse(url) ? new URL(url).host : "No website",
    ].filter(Boolean).join(" · "),
    pill: credentialPill(entry.kind),
    search: searchText([
      entry.label,
      entry.username,
      url,
      ...(entry.approvedOrigins || []),
    ]),
  };
}

function pageOption(page) {
  const library = state.workspaces.length > 1
    ? workspaceById(page.workspaceId)?.name
    : "";
  return {
    value: page,
    title: pageName(page),
    // The library comes first so a long address never cuts it off.
    sub: [library, page.title ? page.url : ""].filter(Boolean).join(" · "),
    search: searchText([page.title, page.url, page.category, library]),
  };
}

/** Picks a saved login for `page`. */
export function openLoginPicker(page) {
  ensureVaultUnlockedThen(async () => {
    try {
      await refreshVaultEntriesInApp();
    } catch (error) {
      toast(error.message);
      return;
    }
    const choices = loginChoices(vaultUiState.entries, page, savedPageIds());
    openPicker({
      title: "Link login",
      sub: `To ${pageName(page)}`,
      placeholder: "Search by name, username, or site…",
      groups: [
        { label: "For this site", options: choices.sameSite.map(loginOption) },
        {
          label: "Without a page",
          options: choices.withoutPage.map(loginOption),
        },
        {
          label: "On other pages",
          options: choices.elsewhere.map(loginOption),
        },
      ],
      noMatch: "No other logins match.",
      onPick: (entry) => linkLogin(entry, page),
    });
  });
}

/** Picks a saved page for `entry`. A page shows one secure note, so a note is
 * offered only pages without one. */
export function openPagePicker(entry) {
  const counts = state.credStatus?.pageCounts || {};
  const pages = (state.allTabs || []).filter((page) =>
    entry.kind !== "sensitive-note" ||
    !counts[page.libraryId]?.hasSensitiveNote
  );
  const choices = pageChoices(entry, pages, state.workspaceId);
  openPicker({
    title: "Link to page",
    sub: `For ${loginName(entry)}`,
    placeholder: "Search by title, address, or category…",
    groups: [
      {
        label: "On this login's site",
        options: choices.sameSite.map(pageOption),
      },
      {
        label: choices.sameSite.length ? "Other pages" : "Saved pages",
        options: choices.others.map(pageOption),
      },
    ],
    noMatch: "No saved pages match.",
    onPick: (page) => linkLogin(entry, page),
  });
}

function moveFocus(event) {
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
  if (!step) return;
  const stops = [
    $("vl-filter"),
    ...$("vl-list").querySelectorAll(".vl-option"),
  ];
  const at = stops.indexOf(document.activeElement);
  if (at < 0) return;
  event.preventDefault();
  stops[Math.max(0, Math.min(stops.length - 1, at + step))].focus();
}

/** Wires this feature's controls; called once at startup. */
export function initVaultLink() {
  $("vl-filter").addEventListener("input", renderPicker);
  $("vault-link-dialog").addEventListener("keydown", moveFocus);
  // The close event arrives late, so the dialog may be open again by then.
  $("vault-link-dialog").addEventListener("close", (event) => {
    if (event.target.open) return;
    Object.assign(picker, { groups: [], onPick: null });
    $("vl-list").replaceChildren();
  });
}
