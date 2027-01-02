// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// The Logins view: every login in Local Vault, on the main screen in place of
// the pages. It shares the search box, whose text stays out of the address bar
// here because it may be a username.

import { syncWorkspaceSelection } from "./data.js";
import { count, el, toast } from "./dom.js";
import { hideIconTip, iconSvg } from "./icons.js";
import { LOGIN_FILTERS, loginList } from "./login-links.js";
import { closeContextMenus, openContextMenu } from "./menus.js";
import { resetPageOrderState } from "./ordering.js";
import { openPageDetails, renderVaultLockButton } from "./page-pane.js";
import { siteTile } from "./page-rows.js";
import {
  closeSuggest,
  forgetCommandQuery,
  openSuggest,
  renderSearchChips,
} from "./palette.js";
import { render, select, updateSearchPlaceholder } from "./render.js";
import { syncUrl } from "./routing.js";
import { highlight, isCommandMode } from "./search.js";
import { $, state } from "./state.js";
import { linkLogin, openPagePicker, unlinkButton } from "./vault-link.js";
import {
  credentialPill,
  entryActions,
  openVaultEntryDialog,
  openVaultUnlockDialog,
  vaultUiState,
} from "./vault-ui.js";

const ROWS_STEP = 200;

const FILTER_LABELS = {
  "all": "All",
  "without-page": "Without a page",
  "secrets": "API tokens & keys",
  "notes": "Secure notes without a page",
};

const view = { filter: "all", limit: ROWS_STEP, rows: [] };

export const loginsAvailable = () =>
  state.credStatus?.provider !== "external" &&
  Boolean(state.credStatus?.vaultInitialized);

export function loginsPath() {
  return view.filter === "without-page" ? "/logins/without-page" : "/logins";
}

export function loginTotal() {
  return vaultUiState.entries.filter((e) => e.kind !== "sensitive-note").length;
}

function clearSearchText() {
  forgetCommandQuery();
  if (!isCommandMode()) $("q").value = state.query = "";
}

/** Makes the next render show the logins, without rendering. */
export function useLoginsScreen(filter = "all") {
  if (state.screen !== "logins") {
    resetPageOrderState();
    Object.assign(state, {
      screen: "logins",
      filterTokens: [],
      categories: [],
      pinnedOnly: false,
      dupesOnly: false,
    });
    clearSearchText();
  }
  view.filter = LOGIN_FILTERS.includes(filter) ? filter : "all";
  view.limit = ROWS_STEP;
  state.selected = 0;
}

/** Makes the next render show the pages, and forgets a login search. */
export function usePagesScreen() {
  if (state.screen !== "logins") return;
  state.screen = "pages";
  state.selected = 0;
  clearSearchText();
}

export function showLogins({ filter = "all" } = {}) {
  closeSuggest();
  useLoginsScreen(filter);
  syncWorkspaceSelection({ pushHistory: true });
  render();
  $("main").scrollTop = 0;
}

function showPages() {
  closeSuggest();
  usePagesScreen();
  syncWorkspaceSelection({ pushHistory: true });
  render();
  $("main").scrollTop = 0;
}

/** Clears what someone typed to find a login once the vault locks. */
export function forgetLoginSearch() {
  if (state.screen !== "logins") return;
  clearSearchText();
  render();
}

function setFilter(filter) {
  useLoginsScreen(filter);
  syncUrl({ pushHistory: true });
  render();
  if (!$("suggest").hidden) openSuggest({ forceMenu: true });
}

function filterChips(counts) {
  return LOGIN_FILTERS
    .filter((name) =>
      name === "all" || name === "without-page" || counts[name] ||
      name === view.filter
    )
    .map((name) => {
      const chip = el("button", "chip-btn");
      chip.type = "button";
      chip.dataset.filter = name;
      chip.setAttribute("aria-pressed", String(name === view.filter));
      chip.append(
        el("span", "label", FILTER_LABELS[name]),
        el("span", "count", counts[name].toLocaleString()),
      );
      chip.addEventListener("click", () => setFilter(name));
      return chip;
    });
}

const words = () =>
  isCommandMode()
    ? []
    : state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);

const currentList = () =>
  loginList(vaultUiState.entries, state.allTabs, view.filter, words());

/** The search popup's filters for this view. */
export function loginSuggestNodes() {
  if (!vaultUiState.unlocked) {
    return [el("p", "suggest-hint", "Unlock your vault to find logins.")];
  }
  const chips = el("div", "chips");
  chips.append(...filterChips(currentList().counts));
  return [el("h3", "", "Show"), chips];
}

/** Shows the chosen screen and the switch between them. */
export function renderScreen() {
  const logins = state.screen === "logins";
  $("main").dataset.screen = state.screen;
  $("results").hidden = logins;
  $("logins-view").hidden = !logins;
  if (!logins) {
    $("logins-view").replaceChildren();
    $("login-filters").replaceChildren();
    view.rows = [];
  }
  $("screen-switch").hidden = !loginsAvailable();
  $("screen-pages").setAttribute("aria-pressed", String(!logins));
  $("screen-logins").setAttribute("aria-pressed", String(logins));
  $("logins-new").hidden = !logins || !vaultUiState.unlocked;
  const label = logins ? "Search logins" : "Search pages";
  $("q").setAttribute("aria-label", label);
  $("q").setAttribute("aria-controls", logins ? "logins-view" : "results");
}

function linkedPageItem(entry, page, opener) {
  const row = el("div", "ctx-linked-page");
  const open = el("button", "ctx-item");
  open.type = "button";
  open.setAttribute("role", "menuitem");
  const glyph = el("span", "ctx-glyph");
  glyph.append(iconSvg("page"));
  open.append(glyph, el("span", "ctx-label", page.title || page.url));
  open.addEventListener("click", () => {
    closeContextMenus();
    openPageDetails(page, { panel: "logins", opener });
  });
  row.append(open, unlinkButton(entry, page));
  return { node: row };
}

/** Offers the saved pages on the site of a login without a page: one click
 * links a single match, and several open the picker. */
function matchChip(entry, matches) {
  const [page] = matches;
  const single = matches.length === 1;
  const name = page.title || page.url;
  const chip = el("button", "row-ind login-match");
  chip.type = "button";
  chip.dataset.tip = single
    ? `Link to ${name} · ${page.url}`
    : "Choose a page on this site";
  if (single) chip.setAttribute("aria-label", `Link to ${name}`);
  chip.append(
    iconSvg("link"),
    el("span", "", single ? name : `${matches.length} matching pages`),
  );
  chip.addEventListener("click", async () => {
    if (!single) {
      openPagePicker(entry);
      return;
    }
    chip.disabled = true;
    try {
      await linkLogin(entry, page);
    } catch (error) {
      chip.disabled = false;
      toast(error.message);
    }
  });
  return chip;
}

function pagesChip(entry, pages, matches) {
  if (matches.length) return matchChip(entry, matches);
  if (!pages.length) return el("span", "login-no-page", "No page");
  const chip = el("button", "row-ind login-pages");
  chip.type = "button";
  chip.setAttribute("aria-haspopup", "menu");
  chip.setAttribute("aria-expanded", "false");
  chip.dataset.tip = "Linked pages";
  chip.append(iconSvg("page"), el("span", "", count(pages.length, "page")));
  chip.addEventListener("click", (event) => {
    event.stopPropagation();
    openContextMenu(chip, [
      { heading: "Linked pages" },
      ...pages.map((page) => linkedPageItem(entry, page, chip)),
    ], { isList: true, align: "left" });
  });
  return chip;
}

function editEntry(entry) {
  openVaultEntryDialog({ kind: entry.kind, entryId: entry.id });
}

function loginRow({ entry, pages, matches }, index, terms) {
  const isNote = entry.kind === "sensitive-note";
  const url = entry.loginUrl || entry.approvedOrigins?.[0] || "";
  const site = URL.canParse(url) ? new URL(url).host : "";
  const name = entry.label || entry.username || "Saved login";

  const row = el("li", "row login-row");
  row.id = `row-${index}`;
  row.setAttribute("role", "option");
  row.dataset.index = String(index);

  const lead = el("span", "lead");
  lead.append(siteTile(site || name));

  const title = el("button", "title");
  title.type = "button";
  title.setAttribute("aria-label", `Edit ${name}`);
  title.append(highlight(name, terms));
  title.addEventListener("click", () => editEntry(entry));
  const titleLine = el("div", "title-line");
  titleLine.append(title);
  const pill = credentialPill(entry.kind);
  if (pill) titleLine.append(pill);

  const detail = el("span", "page-url");
  const parts = [
    entry.label && entry.username ? entry.username : "",
    isNote
      ? "Secure note"
      : site
      ? `${site}${entry.matchPathPrefix || ""}`
      : "No website",
  ].filter((part) => part && part !== name);
  detail.append(highlight(parts.join(" · "), terms));
  const chips = el("span", "row-chips");
  chips.append(pagesChip(entry, pages, matches));
  const meta = el("div", "meta");
  meta.append(detail, chips);

  const body = el("div", "body");
  body.append(titleLine, meta);
  const actions = entryActions(entry, {
    onLink: () => openPagePicker(entry),
  });
  actions.classList.add("row-actions");
  row.append(lead, body, actions);

  row.addEventListener("click", (event) => {
    if (event.target.closest("button")) return;
    select(index, false);
    editEntry(entry);
  });
  row.addEventListener("mousemove", () => {
    if (state.selected !== index) select(index, false);
  });
  return row;
}

function groupCard({ heading, items }, terms) {
  const card = el("section", "card");
  if (heading) {
    const head = el("div", "card-head");
    head.append(
      el("h2", "", heading),
      el("span", "count", items.length.toLocaleString()),
    );
    card.append(head);
  }
  const list = el("ul", "rows");
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", heading || FILTER_LABELS[view.filter]);
  const room = Math.max(0, view.limit - view.rows.length);
  for (const item of items.slice(0, room)) {
    list.append(loginRow(item, view.rows.length, terms));
    view.rows.push(item.entry);
  }
  card.append(list);
  return card;
}

function moreButton(total) {
  const footer = el("div", "card-footer");
  const more = el(
    "button",
    "card-more-btn",
    `Showing ${view.rows.length.toLocaleString()} of ${total.toLocaleString()} · Show more`,
  );
  more.type = "button";
  more.addEventListener("click", () => {
    view.limit += ROWS_STEP;
    render();
  });
  footer.append(more);
  return footer;
}

function lockedCover() {
  const cover = el("section", "secure-cover");
  const icon = iconSvg("lock");
  icon.classList.add("secure-cover-icon");
  const unlock = el("button", "button small primary", "Unlock");
  unlock.type = "button";
  unlock.addEventListener("click", () => openVaultUnlockDialog());
  cover.append(
    icon,
    el("p", "secure-cover-text", "Unlock your vault to see your logins."),
    unlock,
  );
  return cover;
}

const EMPTY_TEXT = {
  "all": "No logins yet. Add one, or import a CSV file from Commands.",
  "without-page": "Every login is linked to a saved page.",
  "secrets": "No API tokens or SSH keys.",
  "notes": "Every secure note is on a saved page.",
};

/** Draws the Logins view; `render` calls this while it is the screen shown. */
export function renderLogins() {
  // The vault can be replaced by an external manager while this is open.
  if (state.credStatus && !loginsAvailable()) {
    usePagesScreen();
    syncWorkspaceSelection();
    render();
    return;
  }
  closeContextMenus();
  hideIconTip();
  renderVaultLockButton();
  state.rows = [];
  state.visibleTabs = [];
  view.rows = [];
  $("results").replaceChildren();
  renderScreen();
  renderSearchChips();
  updateSearchPlaceholder();

  if (!state.credStatus || !vaultUiState.unlocked) {
    $("login-filters").replaceChildren();
    $("logins-view").replaceChildren(
      ...(state.credStatus ? [lockedCover()] : []),
    );
    $("status").textContent = state.credStatus ? "" : "Loading…";
    select(0, false);
    return;
  }

  const terms = words();
  const { counts, groups, total } = currentList();
  $("login-filters").replaceChildren(...filterChips(counts));
  const cards = groups
    .filter(() => view.rows.length < view.limit)
    .map((group) => groupCard(group, terms))
    .filter((card) => card.querySelector(".row"));
  if (total > view.rows.length) cards.at(-1).append(moreButton(total));
  if (!total) {
    cards.push(
      el(
        "p",
        "vh-empty",
        terms.length ? "No logins match your search." : EMPTY_TEXT[view.filter],
      ),
    );
  }
  $("logins-view").replaceChildren(...cards);
  $("status").textContent = terms.length
    ? count(total, "match", "matches")
    : "";
  state.selected = Math.min(state.selected, Math.max(0, view.rows.length - 1));
  select(state.selected, false);
}

export function openSelectedLogin() {
  const entry = view.rows[state.selected];
  if (entry) editEntry(entry);
}

/** Wires this feature's controls; called once at startup. */
export function initLoginsView() {
  $("screen-pages").addEventListener("click", showPages);
  $("screen-logins").addEventListener("click", () => showLogins());
  $("logins-new").addEventListener(
    "click",
    () => openVaultEntryDialog({ kind: "login" }),
  );
  document.addEventListener("vault-entries-loaded", () => {
    if (state.screen === "logins") render();
  });
}
