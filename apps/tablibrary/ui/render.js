// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Renders the category cards, search results, and view controls.

import {
  groupTabsByResolvedTarget,
  isOpenTargetAvailable,
  resolveCategoryOpenTarget,
} from "../open-targets.js";
import { groupByHost } from "../page-signals.js";
import {
  buildUrlCounts,
  matchesStructuredFilters,
  scoreWords,
} from "../query.js";
import {
  isCategoryPinnedInWorkspace,
  orderCategoryNames,
  pinnedCategoriesByWorkspaceMap,
  togglePinCategory,
} from "./categories.js";
import { openEditCategoryDialog } from "./category-dialogs.js";
import { sharedBadge, shareMenuAction } from "./shared-categories.js";
import { switchWorkspace } from "./data.js";
import { count, el, host, openableHost } from "./dom.js";
import {
  hideIconTip,
  iconSvg,
  makeProfileBadge,
  moreVerticalIcon,
} from "./icons.js";
import {
  bindContextMenuButton,
  closeContextMenus,
  openContextMenu,
  openTargetLabelNodes,
  renderStatusActions,
} from "./menus.js";
import {
  buildOpenInMenuItems,
  importJsonFile,
  MAX_OPEN_TABS,
  openSingleTab,
  openUrlsInBrowser,
  saveOpenPages,
} from "./opening.js";
import {
  beginPageOrder,
  decoratePageOrderRow,
  isPageOrdering,
  openReorderCategoriesDialog,
  pageOrderTarget,
  renderPageOrderActions,
  resetPageOrderState,
  usesPageSortControls,
} from "./ordering.js";
import {
  loginTotal,
  openSelectedLogin,
  renderLogins,
  renderScreen,
} from "./logins-view.js";
import { openEditor } from "./page-editor.js";
import {
  loginPageIdsSet,
  openPageIdsSet,
  renderVaultLockButton,
  securePageIdsSet,
} from "./page-pane.js";
import {
  CATEGORY_SORT_OPTIONS,
  copy,
  domainGroupHeader,
  dot,
  PAGE_SORT_OPTIONS,
  row,
} from "./page-rows.js";
import {
  activeScopeSummary,
  renderSearchChips,
  singleEffectiveWorkspace,
} from "./palette.js";
import { syncUrl } from "./routing.js";
import {
  allTags,
  effectiveQuery,
  hasSearchUiFilters,
  isCommandMode,
  matchesUiFilters,
  parseQuery,
  tagTest,
  workspaceNamesMap,
  workspaceTags,
} from "./search.js";
import {
  $,
  ALL_WORKSPACES,
  PREVIEW_ROWS,
  saveViewPrefs,
  state,
} from "./state.js";
import {
  activeWorkspaces,
  currentWorkspace,
  workspaceById,
  workspaceDot,
  workspaceHue,
} from "./workspaces.js";
import { vaultUiState } from "./vault-ui.js";

function renderViewControls() {
  const controls = $("view-controls");
  if (!state.tabs.length || isPageOrdering()) {
    controls.hidden = true;
    return;
  }
  controls.hidden = false;
  const pageTarget = pageOrderTarget();
  const pageSorting = usesPageSortControls();
  const label = pageTarget
    ? "Order pages"
    : pageSorting
    ? "Sort pages"
    : "Order categories";
  const button = $("order-menu-btn");
  button.dataset.tip = label;
  button.setAttribute("aria-label", label);
  if (pageTarget) {
    button.removeAttribute("aria-haspopup");
  } else {
    button.setAttribute("aria-haspopup", "menu");
  }
}

function buildOrderMenuItems() {
  const isPages = state.viewMode === "pages";
  const usesPageSort = usesPageSortControls();
  const options = usesPageSort
    ? PAGE_SORT_OPTIONS.map(([value, label]) => [
      value,
      value === "category" && !isPages ? "Saved order" : label,
    ])
    : CATEGORY_SORT_OPTIONS;
  const activeKey = usesPageSort ? state.pageSort : state.categorySort;
  const items = [
    { heading: "View" },
    {
      label: "Categories",
      glyph: !isPages ? "✓" : "\u00a0",
      active: !isPages,
      action: () => {
        if (state.viewMode === "categories") return;
        state.viewMode = "categories";
        saveViewPrefs();
        render();
      },
    },
    {
      label: "Pages",
      glyph: isPages ? "✓" : "\u00a0",
      active: isPages,
      action: () => {
        if (state.viewMode === "pages") return;
        state.viewMode = "pages";
        saveViewPrefs();
        render();
      },
    },
    "sep",
    { heading: usesPageSort ? "Sort pages" : "Order categories" },
    ...options.map(([value, label]) => {
      const active = value === activeKey;
      return {
        label,
        glyph: active ? "✓" : "\u00a0",
        active,
        action: () => {
          if (usesPageSort) state.pageSort = value;
          else state.categorySort = value;
          saveViewPrefs();
          render();
        },
      };
    }),
  ];
  items.push(
    "sep",
    { heading: "Rows" },
    ...[["comfortable", "Comfortable"], ["compact", "Compact"]].map(
      ([value, label]) => ({
        label,
        glyph: state.density === value ? "✓" : "\u00a0",
        active: state.density === value,
        action: () => {
          if (state.density === value) return;
          state.density = value;
          saveViewPrefs();
          render();
        },
      }),
    ),
  );
  const singleWs = singleEffectiveWorkspace();
  const catCount = new Set(state.tabs.map((tab) => tab.category)).size;
  if (singleWs && !state.categories.length && catCount >= 2) {
    items.push("sep", {
      id: "customize-category-order",
      label: "Order categories…",
      glyph: iconSvg("order"),
      disabled: state.busy,
      action: () => openReorderCategoriesDialog(singleWs.id),
    });
  }
  return items;
}

let lastMasonryCols = 0;

let lastCategoryCardCount = 0;

function masonryColumnCount(categoryCount) {
  if (categoryCount <= 1) return 1;
  const mainEl = $("main");
  const avail = Math.min(
    2360,
    Math.max(320, (mainEl?.clientWidth || globalThis.innerWidth) - 48),
  );
  const cols = Math.max(1, Math.min(5, Math.floor((avail + 18) / 398)));
  return Math.min(cols, categoryCount);
}

export function render() {
  if (state.screen === "logins") {
    renderLogins();
    return;
  }
  renderScreen();
  if (
    isPageOrdering() &&
    (
      state.categories.length !== 1 ||
      state.categories[0] !== state.reorderingPageCategory ||
      state.query ||
      state.filterTokens.length ||
      state.pinnedOnly ||
      state.dupesOnly ||
      !state.tabs.some((tab) =>
        tab.workspaceId === state.reorderingPageWorkspaceId &&
        tab.category === state.reorderingPageCategory
      )
    )
  ) {
    resetPageOrderState();
  }
  // Categories disappear once their last page is moved or removed.
  const remainingCats = state.categories.filter((cat) =>
    state.tabs.some((tab) => tab.category === cat)
  );
  if (remainingCats.length !== state.categories.length) {
    state.categories = remainingCats;
    syncUrl({ pushHistory: false });
  }
  const query = parseQuery();
  const words = query.words;
  const noteTerms = [...new Set(query.notes.flat().filter(Boolean))];
  const known = allTags();
  const tests = query.tags.flat().map((name) => tagTest(name, known));
  const hitTags = [...known.keys()].filter((tag) =>
    tests.some((test) => test(tag))
  );
  if (query.states.flat().includes("stale") && known.has("stale")) {
    hitTags.push("stale");
  }
  state.tagHits = new Set(hitTags);
  const dupes = buildUrlCounts(state.tabs);
  const workspaceNames = workspaceNamesMap();
  const loginPageIds = loginPageIdsSet();
  const securePageIds = securePageIdsSet();
  const openPageIds = openPageIdsSet();
  const pinnedCategoriesByWorkspace = pinnedCategoriesByWorkspaceMap();
  const scored = state.tabs
    .map((tab, order) => ({
      tab,
      order,
      score: matchesStructuredFilters(tab, query, {
          knownTags: known,
          dupes,
          workspaceNames,
          loginPageIds,
          securePageIds,
          openPageIds,
          pinnedCategoriesByWorkspace,
        })
        ? scoreWords(tab, words)
        : 0,
    }))
    .filter((entry) => entry.score > 0);
  const visible = scored.filter((entry) => matchesUiFilters(entry.tab, dupes));
  if (words.length) {
    visible.sort((a, b) => b.score - a.score || a.order - b.order);
  }

  closeContextMenus();
  hideIconTip();
  renderVaultLockButton();
  const uiActive = hasSearchUiFilters();
  const searching = Boolean(words.length || query.hasStructured);
  const filtering = searching ||
    state.categories.length > 0 ||
    state.pinnedOnly ||
    state.dupesOnly;
  const useFlatPages = state.viewMode === "pages" && visible.length > 0;
  const resultsEl = $("results");
  resultsEl.classList.toggle("is-flat-list", useFlatPages);
  resultsEl.classList.toggle("is-compact", state.density === "compact");
  resultsEl.classList.toggle("is-page-ordering", isPageOrdering());
  renderViewControls();
  renderPageOrderActions();

  const showWorkspacePill =
    new Set(visible.map((entry) => entry.tab.workspaceId)).size > 1;
  const nodes = [];
  state.rows = [];
  const add = (list, tab, rowOpts) => {
    const rowEl = row(
      tab,
      words,
      state.rows.length,
      { dupes, noteTerms, ...rowOpts },
    );
    if (isPageOrdering()) decoratePageOrderRow(rowEl, tab);
    list.append(rowEl);
    state.rows.push(tab);
  };
  const show = (name) => {
    state.categories = [name];
    state.pinnedOnly = false;
    state.dupesOnly = false;
    state.selected = 0;
    render();
    syncUrl({ pushHistory: true });
    $("main").scrollTop = 0;
  };
  const makeCardActions = (
    header,
    buildItems,
    ariaLabel,
    { badgeEl = null } = {},
  ) => {
    const actions = el("div", "card-actions");
    if (badgeEl) actions.append(badgeEl);
    const menuBtn = el("button", "ctx-btn card-menu-btn");
    menuBtn.append(moreVerticalIcon());
    if (buildItems(menuBtn).length) {
      menuBtn.type = "button";
      menuBtn.dataset.tip = ariaLabel;
      menuBtn.setAttribute("aria-haspopup", "menu");
      menuBtn.setAttribute("aria-expanded", "false");
      menuBtn.setAttribute("aria-label", ariaLabel);
      bindContextMenuButton(menuBtn, () => buildItems(menuBtn));
      actions.append(menuBtn);
    }
    if (actions.childNodes.length) header.append(actions);
  };

  const singleWs = singleEffectiveWorkspace();
  const byCategory = Map.groupBy(visible, (entry) => entry.tab.category);
  const categoryCounts = new Map(
    [...byCategory.entries()].map(([name, list]) => [name, list.length]),
  );
  const categoryOrder = words.length
    ? [...byCategory.keys()].sort((a, b) => {
      const scoreA = byCategory.get(a)[0]?.score || 0;
      const scoreB = byCategory.get(b)[0]?.score || 0;
      return scoreB - scoreA || a.localeCompare(b);
    })
    : orderCategoryNames([...byCategory.keys()], categoryCounts);

  if (useFlatPages) {
    resultsEl.classList.remove("is-masonry");
    resultsEl.style.removeProperty("--masonry-cols");
    lastMasonryCols = 1;
    lastCategoryCardCount = 0;

    const flatEntries = [...visible];
    if (!words.length) {
      const catRank = new Map(categoryOrder.map((name, idx) => [name, idx]));
      const pageRank = isPageOrdering()
        ? new Map(
          state.reorderingPageIds.map((id, index) => [id, index]),
        )
        : null;
      flatEntries.sort((a, b) => {
        if (pageRank) {
          return (pageRank.get(a.tab.libraryId) ?? Number.MAX_SAFE_INTEGER) -
              (pageRank.get(b.tab.libraryId) ?? Number.MAX_SAFE_INTEGER) ||
            a.order - b.order;
        }
        if (state.pageSort === "title-asc") {
          return (a.tab.title || a.tab.url).localeCompare(
            b.tab.title || b.tab.url,
          ) || a.order - b.order;
        }
        if (state.pageSort === "host-asc") {
          return host(a.tab.url).name.localeCompare(host(b.tab.url).name) ||
            (a.tab.title || a.tab.url).localeCompare(
              b.tab.title || b.tab.url,
            ) ||
            a.order - b.order;
        }
        const ra = catRank.get(a.tab.category) ?? Number.MAX_SAFE_INTEGER;
        const rb = catRank.get(b.tab.category) ?? Number.MAX_SAFE_INTEGER;
        return ra - rb || a.order - b.order;
      });
    }

    state.visibleTabs = flatEntries.map((entry) => entry.tab);
    const section = el("li", "card wide");
    section.setAttribute("role", "presentation");
    const singleCat = state.categories.length === 1 &&
        !state.pinnedOnly &&
        !state.dupesOnly
      ? state.categories[0]
      : null;
    const headerTitle = singleCat || activeScopeSummary() || "All pages";
    const header = el("div", "card-head");
    if (singleCat) {
      header.append(dot(singleCat), el("h2", "", singleCat));
    } else {
      const glyphWrap = el("span", "ctx-glyph");
      glyphWrap.append(iconSvg("layers"));
      header.append(glyphWrap, el("h2", "", headerTitle));
    }
    header.append(el("span", "count", String(flatEntries.length)));
    const list = el("ul", "rows");
    list.setAttribute("role", "group");
    list.setAttribute("aria-label", headerTitle);
    const showCatPill = state.categories.length !== 1;
    for (const entry of flatEntries) {
      add(list, entry.tab, {
        showCategoryPill: showCatPill,
        onCategoryClick: show,
        showWorkspacePill,
      });
    }
    section.append(header, list);
    nodes.push(section);
  } else {
    const buildCategorySection = (spec, orderedVisible) => {
      const { name, entries, shown, hasFooter } = spec;
      for (const entry of entries) orderedVisible.push(entry.tab);

      const wsIds = [...new Set(entries.map((e) => e.tab.workspaceId))];
      const targetPinWsIds = singleWs ? [singleWs.id] : wsIds;
      const isCardPinned = targetPinWsIds.some((id) =>
        isCategoryPinnedInWorkspace(workspaceById(id), name)
      );
      const allTargetPinned = targetPinWsIds.length > 0 &&
        targetPinWsIds.every((id) =>
          isCategoryPinnedInWorkspace(workspaceById(id), name)
        );

      const section = el("li", isCardPinned ? "card is-pinned" : "card");
      section.setAttribute("role", "presentation");
      const list = el("ul", "rows");
      list.setAttribute("role", "group");
      list.setAttribute("aria-label", name);
      const header = el("div", "card-head");
      const canFilterCat = !(state.categories.length === 1 &&
        state.categories[0] === name);
      if (canFilterCat) {
        const titleBtn = el("button", "card-title-btn");
        titleBtn.type = "button";
        titleBtn.title = `Show all in “${name}”`;
        titleBtn.append(dot(name), el("h2", "", name));
        titleBtn.addEventListener("click", () => show(name));
        header.append(titleBtn);
      } else {
        header.append(dot(name), el("h2", "", name));
      }
      if (isCardPinned) {
        const pinBadge = el("span", "cat-pin-badge");
        pinBadge.dataset.tip = "Pinned category";
        pinBadge.setAttribute("aria-label", "Pinned category");
        pinBadge.append(iconSvg("pin"));
        header.append(pinBadge);
      }
      const shared = sharedBadge(name);
      if (shared) header.append(shared);
      header.append(el("span", "count", String(entries.length)));

      for (
        const item of groupByHost(shown, (entry) => openableHost(entry.tab))
      ) {
        if (!item.host) {
          add(list, item.entries[0].tab, { showWorkspacePill });
          continue;
        }
        const groupKey = `${name}\u0000${item.host}`;
        const collapsed = state.collapsedHosts.has(groupKey);
        list.append(
          domainGroupHeader(item.host, item.entries.length, collapsed, () => {
            if (collapsed) state.collapsedHosts.delete(groupKey);
            else state.collapsedHosts.add(groupKey);
            render();
          }),
        );
        if (collapsed) continue;
        for (const entry of item.entries) {
          add(list, entry.tab, { showWorkspacePill, nested: true });
        }
      }

      const openableTabs = entries.map((e) => e.tab).filter((t) =>
        host(t.url).openable
      );
      const catWsId = singleWs?.id || (wsIds.length === 1 ? wsIds[0] : null);
      const catWs = catWsId ? workspaceById(catWsId) : null;
      const catResolved = catWs ? resolveCategoryOpenTarget(catWs, name) : null;
      const catBadge = catResolved?.own
        ? makeProfileBadge({
          target: catResolved.target,
          onClick: () =>
            openEditCategoryDialog(name, catWsId, { focusOpensIn: true }),
        })
        : null;
      const buildCatMenu = (menuBtn) => {
        const catActions = [];
        const groups = groupTabsByResolvedTarget(openableTabs, workspaceById, {
          maxUrls: MAX_OPEN_TABS,
          browsers: state.browsers,
          browsersLoaded: state.browsersLoaded,
        });
        const uniqueCount = groups.reduce((n, g) => n + g.tabs.length, 0);
        const empty = uniqueCount === 0;
        const openTip = empty ? "No openable pages" : "Open in…";
        catActions.push({
          id: "choose",
          label: "Open in…",
          tip: openTip,
          glyph: iconSvg("openExternal"),
          primary: true,
          hasDropdown: true,
          disabled: empty,
          action: () =>
            openContextMenu(
              menuBtn,
              buildOpenInMenuItems([], null, {
                heading: "Open in",
                showWindowToggle: uniqueCount > 1,
                savedGroupsOption: {
                  groups,
                  onSelect: () => openUrlsInBrowser(name, openableTabs),
                },
                onPick: (pickedTarget) =>
                  openUrlsInBrowser(name, openableTabs, {
                    presetTarget: pickedTarget,
                  }),
                onBack: () =>
                  openContextMenu(menuBtn, buildCatMenu(menuBtn), {
                    focusSel: '[data-act="choose"]',
                  }),
              }),
              { isList: true, focusSel: ".ctx-item" },
            ),
        });
        if (targetPinWsIds.length) {
          catActions.push({
            id: "pin",
            label: allTargetPinned ? "Unpin" : "Pin",
            tip: allTargetPinned ? "Unpin category" : "Pin category",
            glyph: iconSvg("pin"),
            active: allTargetPinned,
            action: () => togglePinCategory(name, targetPinWsIds),
          });
        }
        const share = shareMenuAction(name, targetPinWsIds);
        if (share) catActions.push(share);
        if (catWsId) {
          catActions.push({
            id: "edit",
            label: "Edit",
            tip: "Edit category",
            glyph: iconSvg("edit"),
            action: () => openEditCategoryDialog(name, catWsId),
          });
        }
        const items = [{ actions: catActions }];
        if (empty) {
          items.push({ dest: { text: "No openable pages." } });
        } else if (groups.length === 1) {
          const only = groups[0];
          const avail = isOpenTargetAvailable(
            only.target,
            state.browsers,
            state.browsersLoaded,
          );
          const count = uniqueCount === 1 ? "1 page" : `${uniqueCount} pages`;
          items.push({
            dest: {
              target: only.target,
              warn: !avail,
              nodes: [
                ...openTargetLabelNodes(only.target),
                avail ? ` · ${count}` : ` not found · ${count}`,
              ],
            },
          });
        } else {
          items.push({ dest: { groups, total: uniqueCount } });
        }
        return items;
      };
      makeCardActions(header, buildCatMenu, `Actions for ${name}`, {
        badgeEl: catBadge,
      });

      section.append(header, list);
      if (hasFooter) {
        const footer = el("div", "card-footer");
        const moreBtn = el("button", "card-more-btn");
        moreBtn.type = "button";
        const hiddenCount = entries.length - PREVIEW_ROWS;
        moreBtn.textContent = `+${hiddenCount} more →`;
        moreBtn.setAttribute(
          "aria-label",
          `Show ${hiddenCount} more ${
            hiddenCount === 1 ? "page" : "pages"
          } in ${name}`,
        );
        moreBtn.addEventListener("click", () => show(name));
        footer.append(moreBtn);
        section.append(footer);
      }
      return section;
    };

    const cardSpecs = categoryOrder.map((name) => {
      const rawEntries = byCategory.get(name);
      const entries = words.length
        ? rawEntries
        : [...rawEntries].sort((a, b) => {
          if (state.categories.length) {
            if (state.pageSort === "title-asc") {
              return (a.tab.title || a.tab.url).localeCompare(
                b.tab.title || b.tab.url,
              ) || a.order - b.order;
            }
            if (state.pageSort === "host-asc") {
              return host(a.tab.url).name.localeCompare(host(b.tab.url).name) ||
                (a.tab.title || a.tab.url).localeCompare(
                  b.tab.title || b.tab.url,
                ) ||
                a.order - b.order;
            }
          }
          return a.order - b.order;
        });
      const shown = filtering ? entries : entries.slice(0, PREVIEW_ROWS);
      const hasFooter = !filtering && entries.length > PREVIEW_ROWS;
      const rowHeight = state.density === "compact" ? 41 : 65;
      const groupCount = groupByHost(shown, (entry) => openableHost(entry.tab))
        .filter((item) => item.host).length;
      const estHeight = 64 + shown.length * rowHeight + groupCount * 52 +
        (hasFooter ? 47 : 0) + 18;
      return { name, entries, shown, hasFooter, estHeight };
    });

    const colCount = masonryColumnCount(cardSpecs.length);
    lastCategoryCardCount = cardSpecs.length;
    lastMasonryCols = colCount;

    const orderedVisible = [];
    if (colCount <= 1) {
      resultsEl.classList.remove("is-masonry");
      resultsEl.style.removeProperty("--masonry-cols");
      for (const spec of cardSpecs) {
        nodes.push(buildCategorySection(spec, orderedVisible));
      }
    } else {
      resultsEl.classList.add("is-masonry");
      resultsEl.style.setProperty("--masonry-cols", String(colCount));
      const colBuckets = Array.from({ length: colCount }, () => []);
      const heights = Array(colCount).fill(0);
      for (const spec of cardSpecs) {
        let targetIdx = 0;
        for (let i = 1; i < colCount; i += 1) {
          if (heights[i] < heights[targetIdx]) targetIdx = i;
        }
        colBuckets[targetIdx].push(spec);
        heights[targetIdx] += spec.estHeight;
      }
      for (const bucket of colBuckets) {
        const colLi = el("li", "masonry-col-slot");
        colLi.setAttribute("role", "presentation");
        const colList = el("ul", "masonry-col");
        colList.setAttribute("role", "presentation");
        for (const spec of bucket) {
          colList.append(buildCategorySection(spec, orderedVisible));
        }
        colLi.append(colList);
        nodes.push(colLi);
      }
    }
    state.visibleTabs = orderedVisible;
  }

  if (!state.tabs.length && !searching && !uiActive) {
    nodes.push(renderEmptyState());
  }
  $("results").replaceChildren(...nodes);
  state.selected = Math.min(state.selected, Math.max(0, state.rows.length - 1));
  select(state.selected, false);

  const n = visible.length;
  const tagScope = query.tags.length
    ? ` tagged ${query.tags.map((group) => group.join(" or ")).join(" and ")}`
    : "";
  const uiSummary = activeScopeSummary();
  const scope = `${tagScope}${uiSummary ? ` in ${uiSummary}` : ""}`;
  renderStatusActions();
  const activeText = effectiveQuery().trim();
  $("status").textContent = searching
    ? n
      ? `${n} ${
        n === 1 ? "match" : "matches"
      }${scope} · Enter opens the highlighted page`
      : `Nothing matches${
        activeText ? ` “${activeText}”` : ""
      }${scope}. Press Esc to clear.`
    : `${n} ${n === 1 ? "page" : "pages"}${scope}`;
  renderCrossWorkspace(words, query);
  renderSearchChips();
  updateSearchPlaceholder();
}

export function updateSearchPlaceholder() {
  $("q").placeholder = isCommandMode()
    ? "Type a command…"
    : state.screen === "logins"
    ? vaultUiState.unlocked
      ? `Search ${count(loginTotal(), "login")}…`
      : "Search logins…"
    : hasSearchUiFilters()
    ? "Add filter or search…"
    : state.selectedLibraries.length === 1 || activeWorkspaces().length <= 1
    ? `Search ${state.tabs.length} pages…`
    : `Search ${state.tabs.length} pages across libraries…`;
}

function renderEmptyState() {
  const ws = currentWorkspace();
  const item = el("li", "card wide empty-state");
  item.setAttribute("role", "presentation");
  const emblem = el("div", "empty-emblem");
  emblem.setAttribute("aria-hidden", "true");
  emblem.style.setProperty("--h", String(ws ? workspaceHue(ws) : 252));
  emblem.append(iconSvg("libraryEmpty"));
  const title = ws
    ? `“${ws.name}” has no pages yet`
    : state.selectedLibraries.length > 1
    ? "No pages in selected libraries yet"
    : "No pages in active libraries yet";
  const subtitle =
    "Save your open pages, import a JSON file, or add a page to get started.";
  const actions = el("div", "empty-actions");
  for (
    const [label, iconName, primary, handler] of [
      ["Save open pages…", "importTabs", true, () => saveOpenPages()],
      ["Add a page…", "plus", false, () => openEditor()],
      ["Import JSON file…", "importJson", false, () => importJsonFile()],
    ]
  ) {
    const button = el("button", primary ? "button primary" : "button");
    button.type = "button";
    button.dataset.mutation = "";
    button.disabled = state.busy;
    button.append(iconSvg(iconName), el("span", "", label));
    button.addEventListener("click", handler);
    actions.append(button);
  }
  item.append(emblem, el("h2", "", title), el("p", "", subtitle), actions);
  return item;
}

function renderCrossWorkspace(words, query) {
  const banner = $("cross-workspace");
  if (
    state.selectedLibraries.length !== 1 ||
    (!words.length && !query.hasStructured)
  ) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  const activeLibId = state.selectedLibraries[0];
  const workspaceNames = workspaceNamesMap();
  const hits = [];
  for (const ws of activeWorkspaces()) {
    if (ws.id === activeLibId) continue;
    const wsTabs = state.allTabs.filter((tab) => tab.workspaceId === ws.id);
    const known = workspaceTags(wsTabs);
    const dupes = buildUrlCounts(wsTabs);
    const loginPageIds = loginPageIdsSet();
    const securePageIds = securePageIdsSet();
    const openPageIds = openPageIdsSet();
    const pinnedCategoriesByWorkspace = pinnedCategoriesByWorkspaceMap();
    const count = wsTabs.filter((tab) =>
      matchesStructuredFilters(tab, query, {
        knownTags: known,
        dupes,
        workspaceNames,
        loginPageIds,
        securePageIds,
        openPageIds,
        pinnedCategoriesByWorkspace,
      }) &&
      scoreWords(tab, words) > 0
    ).length;
    if (count) hits.push({ ws, count });
  }
  if (!hits.length) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  const chips = el("div", "chips");
  for (const { ws, count } of hits) {
    const button = el("button", "chip-btn");
    button.type = "button";
    button.append(
      workspaceDot(ws),
      el("span", "label", ws.name),
      el("span", "count", String(count)),
    );
    button.addEventListener(
      "click",
      () => switchWorkspace(ws.id, { keepQuery: true }),
    );
    chips.append(button);
  }
  const allBtn = el("button", "link-btn", "Show all libraries");
  allBtn.type = "button";
  allBtn.addEventListener(
    "click",
    () => switchWorkspace(ALL_WORKSPACES, { keepQuery: true }),
  );
  banner.replaceChildren(
    el("span", "", "Also in other libraries:"),
    chips,
    allBtn,
  );
  banner.hidden = false;
}

export function select(index, scroll = true) {
  const list = $(state.screen === "logins" ? "logins-view" : "results");
  const rows = list.querySelectorAll(".row");
  if (!rows.length) {
    $("q").removeAttribute("aria-activedescendant");
    return;
  }
  state.selected = Math.max(0, Math.min(index, rows.length - 1));
  for (const node of rows) {
    node.setAttribute(
      "aria-selected",
      String(Number(node.dataset.index) === state.selected),
    );
  }
  const current = rows[state.selected];
  $("q").setAttribute("aria-activedescendant", current.id);
  if (scroll) current.scrollIntoView({ block: "nearest" });
}

export function openSelected() {
  if (state.screen === "logins") {
    openSelectedLogin();
    return;
  }
  const tab = state.rows[state.selected];
  if (!tab) return;
  if (host(tab.url).openable) {
    openSingleTab(tab);
  } else copy(tab.url);
}

/** Wires this feature's controls; called once at startup. */
export function initRender() {
  $("order-menu-btn").addEventListener("click", (event) => {
    event.stopPropagation();
    const target = pageOrderTarget();
    if (target) {
      beginPageOrder(target.workspaceId, target.category);
      return;
    }
    openContextMenu($("order-menu-btn"), buildOrderMenuItems(), {
      align: "left",
    });
  });

  if (typeof ResizeObserver !== "undefined" && $("main")) {
    new ResizeObserver(() => {
      if (
        !state.data ||
        state.viewMode !== "categories" ||
        lastCategoryCardCount <= 1
      ) {
        return;
      }
      if (masonryColumnCount(lastCategoryCardCount) !== lastMasonryCols) {
        render();
      }
    }).observe($("main"));
  }
}
