// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Search suggestions, the filter and library pickers, and the command palette.

import { hasNote } from "../notes.js";
import { resolveLibraryOpenTarget } from "../open-targets.js";
import { buildUrlCounts, REVIEW_CATEGORY as REVIEW } from "../query.js";
import { openBrowserProfilesDialog } from "./browser-profiles.js";
import { isPinnedTab } from "./categories.js";
import { switchWorkspace, syncQueryParam } from "./data.js";
import { el, host, report } from "./dom.js";
import { exportDisplayedJson } from "./downloads.js";
import { openHistoryDialog } from "./history.js";
import { hideIconTip, iconSvg, makeProfileBadge } from "./icons.js";
import { loginSuggestNodes, showLogins } from "./logins-view.js";
import { closeContextMenus } from "./menus.js";
import {
  importJsonFile,
  openConnection,
  openDisplayedPages,
  saveOpenPages,
} from "./opening.js";
import { openReorderCategoriesDialog } from "./ordering.js";
import { openConnectAiDialog } from "./connect-ai.js";
import { openOrganizeDialog } from "./organize.js";
import { openEditor } from "./page-editor.js";
import {
  loginPageIdsSet,
  openPageIdsSet,
  securePageIdsSet,
  toggleVaultLockInApp,
} from "./page-pane.js";
import { dot } from "./page-rows.js";
import { render, updateSearchPlaceholder } from "./render.js";
import { syncUrl } from "./routing.js";
import {
  completeOperator,
  hasAnyActiveSearch,
  hasSearchFilters,
  isCommandMode,
  operatorContext,
  operatorSuggestions,
  resetAllFilters,
  setSelectedLibraries,
} from "./search.js";
import {
  canShareCategories,
  openSharedCategoriesDialog,
} from "./shared-categories.js";
import { openSimilarNamesDialog } from "./similar-names.js";
import { $, ALL_WORKSPACES, IS_MAC, MOD_KEY, state } from "./state.js";
import { backUpVaultNow } from "./vault-backup.js";
import { openVaultDeletedDialog } from "./vault-deleted.js";
import { openVaultHealthDialog } from "./vault-health.js";
import { openVaultImportDialog } from "./vault-import.js";
import { openVaultExportDialog } from "./vault-export.js";
import { openVaultSettingsDialog, vaultUiState } from "./vault-ui.js";
import {
  openMergeWorkspacesDialog,
  openWorkspaceDialog,
} from "./workspace-dialogs.js";
import {
  activeWorkspaces,
  categories,
  currentWorkspace,
  workspaceById,
  workspaceDot,
} from "./workspaces.js";

export let preCommandQuery = "";

/** Drops the search text that closing Commands would bring back. */
export function forgetCommandQuery() {
  preCommandQuery = "";
}

function renderSuggestTabs(activeMode) {
  const bar = el("div", "suggest-tabs");
  const group = el("div", "suggest-tab-group");
  group.setAttribute("role", "tablist");
  group.setAttribute("aria-label", "Search popup modes");
  const modAria = IS_MAC ? "Meta" : "Control";
  const tabs = [
    [
      "libraries",
      "Libraries",
      `${MOD_KEY};`,
      `${modAria}+;`,
      () => openLibraryPalette(),
    ],
    [
      "filters",
      "Search & Filters",
      `${MOD_KEY}/`,
      `${modAria}+/`,
      () => openFilterPalette(),
    ],
    [
      "commands",
      "Commands",
      `${MOD_KEY}>`,
      `${modAria}+Shift+.`,
      () => openCommandPalette(),
    ],
  ];
  for (const [mode, label, shortcut, ariaKey, onSelect] of tabs) {
    const btn = el("button", "suggest-tab", label);
    btn.type = "button";
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(activeMode === mode));
    btn.setAttribute("aria-keyshortcuts", ariaKey);
    btn.dataset.tip = `${label} · ${shortcut}`;
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      hideIconTip();
      onSelect();
    });
    group.append(btn);
  }
  const escHint = el("span", "suggest-esc-hint", "Esc to close");
  bar.append(group, escHint);
  return bar;
}

function renderSuggest(dupes, { preserveIndex = false } = {}) {
  const hasIsToken = (flag) =>
    state.filterTokens.some(
      (tok) =>
        tok.kind === "is" && !tok.negated &&
        tok.raw.toLowerCase() === `is:${flag}`,
    );
  const chip = (filter, label, n) => {
    const button = el("button", "chip-btn");
    button.type = "button";
    const isCat = filter.startsWith("cat:");
    const catName = isCat ? filter.slice(4) : filter === "review" ? REVIEW : "";
    if (catName) {
      button.append(dot(catName));
    } else if (filter === "open") {
      button.append(el("span", "open-dot"));
    } else if (filter === "login") {
      const ico = iconSvg("key");
      ico.classList.add("ico-login");
      button.append(ico);
    } else if (filter === "note") {
      const ico = iconSvg("note");
      ico.classList.add("ico-note");
      button.append(ico);
    } else if (filter === "secure") {
      const ico = iconSvg("lock");
      ico.classList.add("ico-secure");
      button.append(ico);
    } else {
      button.append(el("span", `glyph ${filter}`));
    }
    button.append(el("span", "label", label), el("span", "count", String(n)));
    const active = catName
      ? state.categories.includes(catName)
      : filter === "pinned"
      ? state.pinnedOnly
      : filter === "dupes"
      ? state.dupesOnly
      : ["open", "login", "note", "secure"].includes(filter)
      ? hasIsToken(filter)
      : false;
    button.setAttribute("aria-pressed", String(active));
    button.addEventListener("click", () => {
      if (catName) {
        state.categories = active
          ? state.categories.filter((c) => c !== catName)
          : [...state.categories, catName];
      } else if (filter === "pinned") {
        state.pinnedOnly = !state.pinnedOnly;
      } else if (filter === "dupes") {
        state.dupesOnly = !state.dupesOnly;
      } else if (["open", "login", "note", "secure"].includes(filter)) {
        const rawTok = `is:${filter}`;
        if (active) {
          state.filterTokens = state.filterTokens.filter(
            (tok) =>
              !(tok.kind === "is" && !tok.negated &&
                tok.raw.toLowerCase() === rawTok),
          );
        } else {
          state.filterTokens = [
            ...state.filterTokens,
            {
              id: `is-${filter}-quick`,
              kind: "is",
              negated: false,
              raw: rawTok,
              label: `is: ${filter}`,
              dot: null,
            },
          ];
        }
        syncQueryParam();
      }
      state.selected = 0;
      render();
      syncUrl({ pushHistory: true });
      renderSuggest(buildUrlCounts(state.tabs), { preserveIndex: true });
      $("main").scrollTop = 0;
    });
    return button;
  };
  const openIds = openPageIdsSet();
  const loginIds = loginPageIdsSet();
  const secureIds = securePageIdsSet();
  const count = (filter) =>
    filter === "open"
      ? state.tabs.filter((t) => openIds.has(t.libraryId)).length
      : filter === "login"
      ? state.tabs.filter((t) => loginIds.has(t.libraryId)).length
      : filter === "note"
      ? state.tabs.filter(hasNote).length
      : filter === "secure"
      ? state.tabs.filter((t) => secureIds.has(t.libraryId)).length
      : filter === "pinned"
      ? state.tabs.filter(isPinnedTab).length
      : filter === "review"
      ? state.tabs.filter((t) => t.category === REVIEW).length
      : filter === "dupes"
      ? state.tabs.filter((t) => dupes.get(t.url) > 1).length
      : state.tabs.filter((t) => t.category === filter.slice(4)).length;
  const group = (title, chips) => {
    if (!chips.length) return [];
    const list = el("div", "chips");
    list.append(...chips);
    return [el("h3", "", title), list];
  };
  const quick = [];
  if (count("open")) quick.push(chip("open", "Open", count("open")));
  if (count("login")) quick.push(chip("login", "Has login", count("login")));
  if (count("note")) quick.push(chip("note", "Notes", count("note")));
  if (count("secure")) {
    quick.push(chip("secure", "Secure notes", count("secure")));
  }
  if (count("pinned")) quick.push(chip("pinned", "Pinned", count("pinned")));
  if (count("review")) {
    quick.push(chip("review", "Needs review", count("review")));
  }
  if (count("dupes")) quick.push(chip("dupes", "Duplicates", count("dupes")));
  $("suggest").replaceChildren(
    renderSuggestTabs("filters"),
    ...group("Quick filters", quick),
    ...group(
      "Categories",
      categories().map((name) =>
        chip(`cat:${name}`, name, count(`cat:${name}`))
      ),
    ),
    ...filterHints(),
  );
  setSuggestSelection(
    preserveIndex && state.suggestIndex >= 0 ? state.suggestIndex : -1,
    { scroll: false },
  );
}

function renderLibrarySuggest({ preserveIndex = false } = {}) {
  const activeLibs = activeWorkspaces();
  const libCounts = new Map();
  for (const tab of state.allTabs) {
    libCounts.set(tab.workspaceId, (libCounts.get(tab.workspaceId) || 0) + 1);
  }
  const list = el("div", "chips");
  const allBtn = el("button", "chip-btn");
  allBtn.type = "button";
  allBtn.title = "Show all libraries";
  const allActive = state.selectedLibraries.length === 0;
  allBtn.append(
    el("span", "label", "All libraries"),
    el(
      "span",
      "count",
      String(
        activeLibs.reduce((sum, ws) => sum + (libCounts.get(ws.id) || 0), 0),
      ),
    ),
  );
  allBtn.setAttribute("aria-pressed", String(allActive));
  allBtn.addEventListener("click", () => {
    if (state.selectedLibraries.length) {
      setSelectedLibraries([]);
      $("main").scrollTop = 0;
    }
    renderLibrarySuggest({ preserveIndex: true });
  });
  list.append(allBtn);

  for (const ws of activeLibs) {
    const button = el("button", "chip-btn");
    button.type = "button";
    button.title = `Click to switch · ${MOD_KEY}click to select multiple`;
    const active = state.selectedLibraries.includes(ws.id);
    button.append(
      workspaceDot(ws),
      el("span", "label", ws.name),
      el("span", "count", String(libCounts.get(ws.id) || 0)),
    );
    button.setAttribute("aria-pressed", String(active));
    button.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey) {
        setSelectedLibraries(
          active
            ? state.selectedLibraries.filter((id) => id !== ws.id)
            : [...state.selectedLibraries, ws.id],
        );
        renderLibrarySuggest({ preserveIndex: true });
        $("main").scrollTop = 0;
        return;
      }
      if (
        !(state.selectedLibraries.length === 1 &&
          state.selectedLibraries[0] === ws.id)
      ) {
        setSelectedLibraries([ws.id]);
        $("main").scrollTop = 0;
      }
      renderLibrarySuggest({ preserveIndex: true });
    });
    list.append(button);
  }

  const nodes = [el("h3", "", "Libraries"), list];

  const singleWs = singleEffectiveWorkspace();
  const cmdList = el("div", "suggest-cmd-list");
  const makeLibCmd = (label, iconNode, onClick) => {
    const btn = el("button", "suggest-cmd");
    btn.type = "button";
    btn.dataset.mutation = "";
    btn.disabled = state.busy;
    btn.append(iconNode, el("span", "", label));
    btn.addEventListener("click", () => {
      closeSuggest();
      onClick();
    });
    return btn;
  };
  cmdList.append(
    makeLibCmd("New library…", iconSvg("plus"), () => openWorkspaceDialog()),
  );
  if (singleWs) {
    cmdList.append(
      makeLibCmd(
        `Edit “${singleWs.name}”…`,
        iconSvg("edit"),
        () => openWorkspaceDialog(singleWs),
      ),
    );
  }
  if (state.workspaces.length >= 2) {
    cmdList.append(
      makeLibCmd(
        "Merge libraries…",
        iconSvg("merge"),
        () => openMergeWorkspacesDialog(),
      ),
    );
  }
  if (canShareCategories()) {
    cmdList.append(
      makeLibCmd(
        "Shared categories…",
        iconSvg("shared"),
        () => openSharedCategoriesDialog(),
      ),
    );
  }
  if (state.tabs.length) {
    cmdList.append(
      makeLibCmd(
        "Organize…",
        iconSvg("sparkle"),
        () => openOrganizeDialog().catch(report),
      ),
    );
  }

  const hint = el(
    "p",
    "suggest-hint",
    `Click to switch · ${MOD_KEY}click to select multiple · “All libraries” selects all`,
  );
  $("suggest").replaceChildren(
    renderSuggestTabs("libraries"),
    ...nodes,
    cmdList,
    hint,
  );
  setSuggestSelection(
    preserveIndex && state.suggestIndex >= 0 ? state.suggestIndex : -1,
    { scroll: false },
  );
}

function filterHints() {
  if (!state.tabs.length) return [];
  const starters = [
    ["#", "filter by tag (also supports tag: / t:)"],
    ["site:", "filter by domain"],
    ["cat:", "filter by category"],
    ["is:", "open, login, note, secure, pinned, review, dupe, stale"],
    ["note:", "search page notes (secure notes stay encrypted)"],
    ["-", "exclude a filter or term"],
  ];
  const list = el("div", "chips");
  for (const [prefix, title] of starters) {
    const button = el("button", "chip-btn op-chip");
    button.type = "button";
    button.title = title;
    button.append(el("span", "label", prefix));
    button.addEventListener("click", () => {
      const cur = state.query;
      const sep = cur && !/\s$/.test(cur) ? " " : "";
      $("q").value = state.query = `${cur}${sep}${prefix}`;
      state.selected = 0;
      syncQueryParam();
      render();
      focusSearch();
      openSuggest({ mode: "filters" });
    });
    list.append(button);
  }
  return [el("h3", "", "Search filters"), list];
}

const OPERATOR_META = {
  lib: {
    title: "Libraries",
    negTitle: "Exclude libraries",
    hint:
      "Tab completes the first library · also works as ws: · prefix with - to exclude",
  },
  tag: {
    title: "Tags",
    negTitle: "Exclude tags",
    hint:
      "Tab completes the first tag · also works as #tag or t: · commas mean any · repeat to require all",
  },
  site: {
    title: "Sites",
    negTitle: "Exclude sites",
    hint:
      "Tab completes the first site · matches subdomains too · prefix with - to exclude",
  },
  cat: {
    title: "Categories",
    negTitle: "Exclude categories",
    hint:
      "Tab completes the first category · multi-word names auto-quote · commas mean any",
  },
  is: {
    title: "States",
    negTitle: "Exclude states",
    hint:
      "Tab completes the first state · pinned, review, dupe, stale, note, or login · prefix with - to exclude",
  },
  note: {
    title: "Search notes",
    negTitle: "Exclude notes containing",
    hint:
      "Type text to search page notes · wrap phrases in quotes · secure notes are not searched",
  },
  negate: {
    title: "Exclude with -",
    negTitle: "Exclude with -",
    hint:
      "Pick a filter prefix to exclude it, or keep typing -word to exclude text",
  },
};

function renderOperatorSuggest(context, options) {
  const list = el("div", "chips");
  for (const option of options) {
    const button = el(
      "button",
      option.opChip ? "chip-btn op-chip" : "chip-btn",
    );
    button.type = "button";
    if (option.wsDot) button.append(workspaceDot(option.wsDot));
    else if (option.dot) button.append(dot(option.dot));
    button.append(el("span", "label", option.label));
    if (option.count !== null) {
      button.append(el("span", "count", String(option.count)));
    }
    button.addEventListener("click", () => {
      completeOperator(context, option);
      focusSearch();
    });
    list.append(button);
  }
  const meta = OPERATOR_META[context.kind] || OPERATOR_META.tag;
  const heading = context.negated ? meta.negTitle : meta.title;
  const hint = el("p", "suggest-hint", meta.hint);
  $("suggest").replaceChildren(
    renderSuggestTabs("filters"),
    el("h3", "", heading),
    list,
    hint,
  );
  setSuggestSelection(options.length ? 0 : -1, { scroll: false });
}

export function singleEffectiveWorkspace() {
  return currentWorkspace() ||
    (activeWorkspaces().length === 1 ? activeWorkspaces()[0] : null);
}

export function openFilterPalette() {
  if (isCommandMode()) {
    $("q").value = state.query = preCommandQuery;
    preCommandQuery = "";
    state.suggestMode = "filters";
    updateSearchPlaceholder();
    renderSearchChips();
  }
  state.suggestIndex = -1;
  focusSearch();
  openSuggest({ forceMenu: true, mode: "filters" });
}

export function openLibraryPalette() {
  if (isCommandMode()) {
    $("q").value = state.query = preCommandQuery;
    preCommandQuery = "";
    state.suggestMode = "libraries";
    updateSearchPlaceholder();
    renderSearchChips();
  }
  state.suggestIndex = -1;
  openSuggest({ mode: "libraries" });
}

export function openCommandPalette() {
  if (!isCommandMode()) preCommandQuery = state.query;
  $("q").value = state.query = "";
  state.suggestMode = "commands";
  state.suggestIndex = 0;
  focusSearch();
  updateSearchPlaceholder();
  renderSearchChips();
  openSuggest({ mode: "commands" });
}

/** Vault commands, everyday ones first. The `searchOnly` ones appear once
 * someone types, and are also in the settings dialog. */
function vaultCommands() {
  const external = state.credStatus?.provider === "external";
  const cmds = [];
  if (!external && state.credStatus?.vaultInitialized) {
    cmds.push({
      title: vaultUiState.unlocked ? "Lock Local Vault" : "Unlock Local Vault",
      meta: `${MOD_KEY}⇧L`,
      icon: () => iconSvg(vaultUiState.unlocked ? "lockOpen" : "lock"),
      action: () => toggleVaultLockInApp(),
    }, {
      title: "All logins",
      meta: "Find, copy, and edit",
      icon: () => iconSvg("key"),
      action: () => showLogins(),
    }, {
      title: "Logins without a page",
      meta: "Link them to pages",
      icon: () => iconSvg("link"),
      action: () => showLogins({ filter: "without-page" }),
    }, {
      title: "Password health…",
      meta: "Weak, reused, one-time codes",
      icon: () => iconSvg("key"),
      action: () => openVaultHealthDialog(),
    });
  }
  if (!external) {
    // Importing sets up a vault when there is none yet.
    cmds.push({
      title: "Import logins from CSV…",
      meta: "Chrome, KeePass, 1Password…",
      icon: () => iconSvg("importJson"),
      action: () => openVaultImportDialog(),
    });
  }
  cmds.push({
    title: "Vault & Logins settings…",
    meta: external
      ? (state.credStatus?.externalManagerName || "Manager")
      : "Local Vault",
    icon: () => iconSvg("link"),
    action: () => openVaultSettingsDialog(),
  });
  if (!external && state.credStatus?.vaultInitialized) {
    cmds.push({
      searchOnly: true,
      title: "Export logins to CSV…",
      meta: "Unencrypted file",
      icon: () => iconSvg("export"),
      action: () => openVaultExportDialog(),
    }, {
      searchOnly: true,
      title: "Back up Local Vault now",
      meta: "Encrypted backup on this computer",
      icon: () => iconSvg("export"),
      action: () => backUpVaultNow(),
    }, {
      searchOnly: true,
      title: "Recently deleted vault items…",
      meta: "Restore within 30 days",
      icon: () => iconSvg("trash"),
      action: () => openVaultDeletedDialog(),
    });
  }
  return cmds.map((cmd) => ({ group: "Vault", ...cmd }));
}

function getCommandMatches(raw = state.query) {
  const needle = raw.trim().toLowerCase();
  const editWs = singleEffectiveWorkspace();
  const shownTabs = state.screen === "logins"
    ? []
    : state.visibleTabs.length
    ? state.visibleTabs
    : state.tabs;
  const cmds = [
    {
      group: "Pages",
      title: "Add page…",
      meta: "New page",
      icon: () => iconSvg("plus"),
      mutation: true,
      action: () => openEditor(),
    },
    {
      group: "Pages",
      title: "Save open pages…",
      meta: "Extension",
      icon: () => iconSvg("importTabs"),
      mutation: true,
      action: () => saveOpenPages(),
    },
    {
      group: "Pages",
      title: "Import JSON file…",
      meta: "Import",
      icon: () => iconSvg("importJson"),
      mutation: true,
      action: () => importJsonFile(),
    },
  ];
  if (shownTabs.some((t) => isPinnedTab(t) && host(t.url).openable)) {
    cmds.push({
      group: "Pages",
      title: "Open pinned pages",
      meta: "Browser",
      icon: () => iconSvg("openPinned"),
      action: () => openDisplayedPages({ pinnedOnly: true }),
    });
  }
  if (shownTabs.some((t) => host(t.url).openable)) {
    cmds.push({
      group: "Pages",
      title: "Open displayed pages",
      meta: "Browser",
      icon: () => iconSvg("openExternal"),
      action: () => openDisplayedPages({ pinnedOnly: false }),
    });
  }
  if (shownTabs.length) {
    cmds.push({
      group: "Pages",
      title: hasSearchFilters()
        ? "Export filtered JSON"
        : state.selectedLibraries.length === 1
        ? "Export library JSON"
        : "Export JSON",
      meta: "Download",
      icon: () => iconSvg("export"),
      action: () => exportDisplayedJson(),
    });
  }
  if (hasAnyActiveSearch()) {
    cmds.push({
      group: "Pages",
      title: "Clear search filters",
      meta: "Reset",
      icon: () => iconSvg("clear"),
      action: () => resetAllFilters(),
    });
  }

  if (editWs) {
    cmds.push({
      group: "Libraries",
      title: `Edit “${editWs.name}”…`,
      meta: `/ws/${editWs.id}`,
      icon: () => iconSvg("edit"),
      mutation: true,
      action: () => openWorkspaceDialog(editWs),
    });
  }
  if (editWs && new Set(state.tabs.map((tab) => tab.category)).size >= 2) {
    cmds.push({
      group: "Libraries",
      title: "Order categories…",
      meta: "Layout",
      icon: () => iconSvg("order"),
      mutation: true,
      action: () => openReorderCategoriesDialog(editWs.id),
    });
  }
  if (state.tabs.length) {
    cmds.push({
      group: "Libraries",
      title: "Organize…",
      meta: "Categories, tags, duplicates",
      icon: () => iconSvg("sparkle"),
      mutation: true,
      action: () => openOrganizeDialog().catch(report),
    });
  }
  cmds.push({
    group: "Libraries",
    title: "Connect an AI app…",
    meta: "Search and organize",
    icon: () => iconSvg("sparkle"),
    action: () => openConnectAiDialog().catch(report),
  });
  cmds.push({
    group: "Libraries",
    title: "New library…",
    meta: "Create",
    icon: () => iconSvg("plus"),
    mutation: true,
    action: () => openWorkspaceDialog(),
  });
  cmds.push({
    group: "Libraries",
    title: "Similar names…",
    meta: "Merge categories",
    icon: () => iconSvg("merge"),
    mutation: true,
    action: () => openSimilarNamesDialog().catch(report),
  });
  if (canShareCategories()) {
    cmds.push({
      group: "Libraries",
      title: "Shared categories…",
      meta: "Same names everywhere",
      icon: () => iconSvg("shared"),
      mutation: true,
      action: () => openSharedCategoriesDialog(),
    });
  }
  const activeLibs = activeWorkspaces();
  if (activeLibs.length >= 2) {
    cmds.push({
      group: "Libraries",
      title: "Merge libraries…",
      meta: "Combine",
      icon: () => iconSvg("merge"),
      mutation: true,
      action: () => openMergeWorkspacesDialog(),
    });
    if (state.selectedLibraries.length) {
      cmds.push({
        group: "Libraries",
        title: "Show all libraries",
        meta: "/ws/all",
        icon: () => iconSvg("layers"),
        action: () => switchWorkspace(ALL_WORKSPACES),
      });
    }
  }

  cmds.push(
    ...vaultCommands(),
    {
      group: "Tools",
      title: "Snapshots & history…",
      meta: "Restore & backup",
      icon: () => iconSvg("history"),
      action: () => openHistoryDialog().catch(report),
    },
    {
      group: "Tools",
      title: "Manage browser profiles…",
      meta: "Chrome & Edge",
      icon: () => iconSvg("openExternal"),
      action: () => openBrowserProfilesDialog(),
    },
    {
      group: "Tools",
      title: "Chrome connection…",
      meta: "Extension",
      icon: () => iconSvg("link"),
      action: () => openConnection(),
    },
  );

  return cmds.filter((c) =>
    needle
      ? [c.title, c.meta, c.group].some((text) =>
        text?.toLowerCase().includes(needle)
      )
      : !c.searchOnly
  );
}

function runCommand(cmd) {
  if (!cmd || (cmd.mutation && state.busy)) return;
  closeSuggest();
  cmd.action();
}

export function suggestNavItems() {
  const suggest = $("suggest");
  if (!suggest || suggest.hidden) return [];
  const selector = isCommandMode()
    ? ".cmd-item:not(:disabled)"
    : ".chip-btn:not(:disabled), .suggest-cmd:not(:disabled)";
  return [...suggest.querySelectorAll(selector)];
}

export function setSuggestSelection(index, { scroll = true } = {}) {
  const items = suggestNavItems();
  const next = items.length
    ? Math.max(-1, Math.min(index, items.length - 1))
    : -1;
  state.suggestIndex = next;
  for (
    const node of $("suggest").querySelectorAll(
      ".cmd-item, .chip-btn, .suggest-cmd",
    )
  ) {
    node.classList.remove("suggest-active");
  }
  if (next >= 0 && items[next]) {
    items[next].classList.add("suggest-active");
    if (scroll) items[next].scrollIntoView({ block: "nearest" });
  }
}

export function moveSuggestSelection(direction) {
  const items = suggestNavItems();
  if (!items.length) return;
  const idx = state.suggestIndex;
  let nextIndex = 0;
  if (direction === "next") {
    nextIndex = idx < 0 ? 0 : (idx + 1) % items.length;
  } else if (direction === "prev") {
    nextIndex = idx < 0
      ? items.length - 1
      : (idx - 1 + items.length) % items.length;
  } else if (idx < 0) {
    nextIndex = direction === "down" ? 0 : items.length - 1;
  } else {
    const rects = items.map((node) => node.getBoundingClientRect());
    const tops = rects.map((r) => r.top);
    const singleRow = Math.max(...tops) - Math.min(...tops) <= 8;
    if (singleRow) {
      nextIndex = direction === "down"
        ? (idx + 1) % items.length
        : (idx - 1 + items.length) % items.length;
    } else {
      const cur = rects[idx];
      const cx = (cur.left + cur.right) / 2;
      const isDown = direction === "down";
      const candidates = [];
      for (let i = 0; i < rects.length; i++) {
        if (
          isDown
            ? rects[i].top >= cur.bottom - 4
            : rects[i].bottom <= cur.top + 4
        ) {
          candidates.push(i);
        }
      }
      if (!candidates.length) {
        nextIndex = isDown ? 0 : items.length - 1;
      } else {
        const edgeTop = isDown
          ? Math.min(...candidates.map((i) => rects[i].top))
          : Math.max(...candidates.map((i) => rects[i].top));
        const row = candidates.filter((i) =>
          Math.abs(rects[i].top - edgeTop) <= 8
        );
        nextIndex = row.reduce((best, i) => {
          const dist = Math.abs((rects[i].left + rects[i].right) / 2 - cx);
          const bestDist = Math.abs(
            (rects[best].left + rects[best].right) / 2 - cx,
          );
          return dist < bestDist ? i : best;
        }, row[0]);
      }
    }
  }
  setSuggestSelection(nextIndex, { scroll: true });
}

export function activateSuggestSelection() {
  const items = suggestNavItems();
  if (state.suggestIndex < 0 || state.suggestIndex >= items.length) {
    return false;
  }
  items[state.suggestIndex].click();
  return true;
}

function renderCommandSuggest(commands) {
  const needle = state.query.trim();
  const nodes = [];
  const startIndex = !commands.length ? -1 : Math.max(
    0,
    Math.min(Math.max(0, state.suggestIndex), commands.length - 1),
  );
  if (!commands.length) {
    nodes.push(
      el(
        "p",
        "cmd-empty",
        needle ? `No commands match “${needle}”` : "No commands available",
      ),
    );
  } else {
    const groups = new Map();
    for (const groupName of ["Pages", "Libraries", "Vault", "Tools"]) {
      groups.set(groupName, []);
    }
    for (const cmd of commands) {
      if (!groups.has(cmd.group)) groups.set(cmd.group, []);
      groups.get(cmd.group).push(cmd);
    }
    for (const [groupName, items] of groups) {
      if (!items.length) continue;
      nodes.push(el("h3", "", groupName));
      const list = el("div", "cmd-list");
      for (const cmd of items) {
        const button = el("button", "cmd-item");
        button.type = "button";
        button.disabled = Boolean(cmd.mutation && state.busy);
        const glyph = el("span", "cmd-glyph");
        glyph.setAttribute("aria-hidden", "true");
        glyph.append(cmd.icon());
        button.append(glyph, el("span", "cmd-title", cmd.title));
        if (cmd.meta) button.append(el("span", "cmd-meta", cmd.meta));
        button.addEventListener("click", () => runCommand(cmd));
        list.append(button);
      }
      nodes.push(list);
    }
  }
  $("suggest").replaceChildren(renderSuggestTabs("commands"), ...nodes);
  setSuggestSelection(startIndex, { scroll: false });
}

export function focusSearch() {
  $("q").focus();
}

export function openSuggest({ forceMenu = false, mode = "filters" } = {}) {
  closeContextMenus();
  hideIconTip();
  if (mode === "libraries") {
    state.suggestMode = "libraries";
    $("suggest").hidden = false;
    renderLibrarySuggest();
    return;
  }
  if (!forceMenu && mode === "commands") {
    state.suggestMode = "commands";
    $("suggest").hidden = false;
    renderCommandSuggest(getCommandMatches(state.query));
    return;
  }
  state.suggestMode = "filters";
  if (state.screen === "logins") {
    if (state.query.trim() && !forceMenu) return closeSuggest();
    $("suggest").hidden = false;
    $("suggest").replaceChildren(
      renderSuggestTabs("filters"),
      ...loginSuggestNodes(),
    );
    setSuggestSelection(-1, { scroll: false });
    return;
  }
  const context = forceMenu ? null : operatorContext();
  const options = context ? operatorSuggestions(context) : [];
  if (state.query.trim() && !options.length && !forceMenu) {
    return closeSuggest();
  }
  $("suggest").hidden = false;
  if (options.length) renderOperatorSuggest(context, options);
  else renderSuggest(buildUrlCounts(state.tabs));
}

export function closeSuggest() {
  const wasCommands = isCommandMode();
  $("suggest").hidden = true;
  state.suggestMode = "filters";
  state.suggestIndex = -1;
  if (wasCommands) {
    $("q").value = state.query = preCommandQuery;
    preCommandQuery = "";
    updateSearchPlaceholder();
    renderSearchChips();
  }
}

export function activeScopeSummary() {
  const parts = [];
  if (state.categories.length) parts.push(state.categories.join(" or "));
  if (state.pinnedOnly) parts.push("Pinned");
  if (state.dupesOnly) parts.push("Duplicates");
  return parts.join(" + ");
}

function makeRemovableChip(
  label,
  { dotName = null, glyph = null, neg = false, keepFocus = true, onRemove },
) {
  const btn = el("button", neg ? "filter-chip neg" : "filter-chip");
  btn.type = "button";
  btn.tabIndex = -1;
  btn.dataset.tip = `Remove filter: ${label}`;
  btn.setAttribute("aria-label", `Remove filter ${label}`);
  if (dotName) btn.append(dot(dotName));
  else if (glyph) btn.append(el("span", `glyph ${glyph}`));
  btn.append(el("span", "label", label), el("span", "chip-x", "×"));
  btn.addEventListener("mousedown", (event) => event.preventDefault());
  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    onRemove();
    if (keepFocus) focusSearch();
    if (!$("suggest").hidden) {
      openSuggest({ forceMenu: true, mode: state.suggestMode });
    }
  });
  return btn;
}

export function renderSearchChips() {
  const searchActive = hasSearchFilters();
  $("clear-search").hidden = !searchActive;
  $("search-kbd").hidden = searchActive;

  const libContainer = $("lib-chips");
  const libNodes = [];
  for (const libId of state.selectedLibraries) {
    const ws = workspaceById(libId);
    if (!ws) continue;
    const chipBtn = makeRemovableChip(ws.name, {
      dotName: null,
      keepFocus: false,
      onRemove: () => {
        setSelectedLibraries(
          state.selectedLibraries.filter((id) => id !== libId),
        );
      },
    });
    chipBtn.tabIndex = 0;
    chipBtn.classList.add("lib-chip");
    chipBtn.prepend(workspaceDot(ws));
    libNodes.push(chipBtn);
  }
  if (!libNodes.length) {
    const allChip = el(
      "button",
      "filter-chip lib-chip lib-all",
      "All libraries",
    );
    allChip.type = "button";
    allChip.title = "Choose libraries";
    allChip.addEventListener("mousedown", (event) => event.preventDefault());
    allChip.addEventListener("click", (event) => {
      event.stopPropagation();
      if (!$("suggest").hidden && state.suggestMode === "libraries") {
        closeSuggest();
      } else {
        openSuggest({ mode: "libraries" });
      }
    });
    libNodes.push(allChip);
  }
  libContainer.replaceChildren(...libNodes);

  const libDefaultSlot = $("lib-default-badge");
  if (libDefaultSlot) {
    const singleWs = singleEffectiveWorkspace();
    const libResolved = singleWs ? resolveLibraryOpenTarget(singleWs) : null;
    if (singleWs && (state.browsers.length || libResolved?.target)) {
      libDefaultSlot.replaceChildren(
        makeProfileBadge({
          target: libResolved.target,
          prefix: "Default:",
          onClick: () => openWorkspaceDialog(singleWs, { focusOpensIn: true }),
        }),
      );
      libDefaultSlot.hidden = false;
    } else {
      libDefaultSlot.replaceChildren();
      libDefaultSlot.hidden = true;
    }
  }

  const field = $("search-field");
  for (const old of field.querySelectorAll(".filter-chip")) old.remove();
  const input = $("q");

  for (const cat of state.categories) {
    field.insertBefore(
      makeRemovableChip(cat === REVIEW ? "Needs review" : cat, {
        dotName: cat,
        onRemove: () => {
          state.categories = state.categories.filter((c) => c !== cat);
          state.selected = 0;
          render();
          syncUrl({ pushHistory: true });
        },
      }),
      input,
    );
  }
  if (state.pinnedOnly) {
    field.insertBefore(
      makeRemovableChip("Pinned", {
        glyph: "pinned",
        onRemove: () => {
          state.pinnedOnly = false;
          state.selected = 0;
          render();
          syncUrl({ pushHistory: true });
        },
      }),
      input,
    );
  }
  if (state.dupesOnly) {
    field.insertBefore(
      makeRemovableChip("Duplicates", {
        glyph: "dupes",
        onRemove: () => {
          state.dupesOnly = false;
          state.selected = 0;
          render();
          syncUrl({ pushHistory: true });
        },
      }),
      input,
    );
  }
  for (const token of state.filterTokens) {
    field.insertBefore(
      makeRemovableChip(token.label, {
        dotName: token.dot,
        neg: token.negated,
        onRemove: () => {
          state.filterTokens = state.filterTokens.filter((t) =>
            t.raw !== token.raw
          );
          state.selected = 0;
          syncQueryParam();
          render();
        },
      }),
      input,
    );
  }
}

export const PALETTE = [
  252,
  210,
  158,
  18,
  330,
  190,
  45,
  285,
  125,
  0,
  228,
  95,
  305,
  172,
];
