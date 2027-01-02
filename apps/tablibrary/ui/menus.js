// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Context and status menus, and global pointer and keyboard handling.

import {
  formatOpenTargetShort,
  groupTabsByResolvedTarget,
  isOpenTargetAvailable,
  openTargetLabelParts,
} from "../open-targets.js";
import { isPinnedTab } from "./categories.js";
import { openEditCategoryDialog } from "./category-dialogs.js";
import { syncQueryParam, syncWorkspaceSelection } from "./data.js";
import { el, host, toast } from "./dom.js";
import { exportDisplayedJson } from "./downloads.js";
import {
  hideIconTip,
  iconSvg,
  makeIconAction,
  makeProfileDot,
  showIconTip,
  tipAnchor,
} from "./icons.js";
import { dismissLoginPane, loginPaneOpen } from "./login-pane.js";
import { saveActiveNote, setNotesMode } from "./notes-ui.js";
import {
  buildOpenInMenuItems,
  MAX_OPEN_TABS,
  openBackgroundTab,
  openDisplayedPages,
  openUrlsInBrowser,
} from "./opening.js";
import { isPageOrdering } from "./ordering.js";
import {
  closeEditorCategoryPopover,
  editorCombo,
  notesState,
} from "./page-editor.js";
import {
  closeNotesDrawer,
  defaultPagePanel,
  openPageDetails,
  toggleVaultLockInApp,
} from "./page-pane.js";
import { copy } from "./page-rows.js";
import {
  activateSuggestSelection,
  closeSuggest,
  focusSearch,
  moveSuggestSelection,
  openCommandPalette,
  openFilterPalette,
  openLibraryPalette,
  openSuggest,
  setSuggestSelection,
  singleEffectiveWorkspace,
  suggestNavItems,
} from "./palette.js";
import { openSelected, render, select } from "./render.js";
import { syncUrl } from "./routing.js";
import {
  clearSearchFilters,
  completeOperator,
  hasSearchFilters,
  hasSearchUiFilters,
  isCommandMode,
  operatorContext,
  operatorSuggestions,
  promoteQueryTokens,
} from "./search.js";
import { flushSecureSave, secureState, setSecureMode } from "./secure-notes.js";
import { $, saveOpenNewWindowPref, state } from "./state.js";
import { currentWorkspace, workspaceById } from "./workspaces.js";

let ctxAnchor = null;

let ctxBackAction = null;

export function closeContextMenus({ returnFocus = false } = {}) {
  ctxBackAction = null;
  hideIconTip();
  const menu = $("ctx-menu");
  if (!menu) return;
  menu.hidden = true;
  menu.classList.remove("is-above", "is-list", "is-compact");
  menu.replaceChildren();
  if (ctxAnchor) {
    const prev = ctxAnchor;
    prev.setAttribute("aria-expanded", "false");
    prev.closest(".row")?.classList.remove("is-menu-open");
    ctxAnchor = null;
    if (returnFocus && prev.isConnected) prev.focus();
  }
}

export function bindContextMenuButton(button, buildItems, options = {}) {
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    const items = buildItems();
    if (!items.length) return;
    if (!$("ctx-menu").hidden && ctxAnchor === button) {
      closeContextMenus({ returnFocus: true });
      return;
    }
    openContextMenu(button, items, options);
  });
}

function makeContextAction(item, extraClass = "") {
  const btn = el(
    "button",
    [
      "ctx-act",
      extraClass,
      item.primary ? "primary" : "",
      item.active ? "is-active" : "",
      item.hasDropdown ? "has-dropdown" : "",
      item.danger ? "danger" : "",
    ].filter(Boolean).join(" "),
  );
  btn.type = "button";
  btn.setAttribute("role", "menuitem");
  if (item.id) btn.dataset.act = item.id;
  btn.disabled = Boolean(item.disabled);
  btn.setAttribute("aria-label", item.tip || item.label);
  if (item.hasDropdown) btn.setAttribute("aria-haspopup", "menu");
  if (!item.disabled) btn.dataset.tip = item.tip || item.label;
  if (item.glyph instanceof Node) btn.append(item.glyph.cloneNode(true));
  else if (item.glyph) btn.append(el("span", "", item.glyph));
  btn.append(el("span", "ctx-act-label", item.label));
  if (item.shortcut) {
    btn.append(el("kbd", "ctx-shortcut", item.shortcut));
  }
  if (item.hasDropdown) {
    const chev = iconSvg("caret");
    chev.classList.add("ctx-act-caret");
    btn.append(chev);
  }
  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    if (!item.hasDropdown) closeContextMenus();
    item.action();
  });
  return btn;
}

export function openTargetLabelNodes(target) {
  const { profile, browser } = openTargetLabelParts(target, state.browsers);
  return profile
    ? [el("b", "", profile), ` ${browser}`]
    : [el("b", "", browser)];
}

export function openTargetLabelText(target) {
  const { profile, browser } = openTargetLabelParts(target, state.browsers);
  return profile ? `${profile} ${browser}` : browser;
}

function renderContextDest(dest) {
  const wrap = el("div", dest.warn ? "ctx-dest warn" : "ctx-dest");
  if (dest.groups) {
    const inner = el("div");
    inner.append(
      el("div", "", `${dest.total} pages open in their saved profiles:`),
    );
    const chips = el("div", "ctx-dest-chips");
    for (const group of dest.groups) {
      const avail = isOpenTargetAvailable(
        group.target,
        state.browsers,
        state.browsersLoaded,
      );
      const chip = el("span", "ctx-dest-chip");
      chip.append(
        avail ? makeProfileDot(group.target) : iconSvg("warn"),
        document.createTextNode(
          `${group.tabs.length} ${
            formatOpenTargetShort(group.target, state.browsers)
          }${avail ? "" : " (not found)"}`,
        ),
      );
      chips.append(chip);
    }
    inner.append(chips);
    wrap.append(inner);
    return wrap;
  }
  if (dest.warn) {
    wrap.append(iconSvg("warn"));
  } else if ("target" in dest) {
    wrap.append(makeProfileDot(dest.target));
  }
  if (dest.nodes) {
    const span = el("span");
    for (const part of dest.nodes) {
      span.append(part instanceof Node ? part : document.createTextNode(part));
    }
    wrap.append(span);
  } else if (dest.text) {
    wrap.append(el("span", "", dest.text));
  }
  return wrap;
}

export function openContextMenu(
  anchor,
  items,
  {
    align = "right",
    isList = false,
    isCompact = false,
    focusSel = null,
  } = {},
) {
  const menu = $("ctx-menu");
  if (!menu || !items.length) return;
  closeContextMenus();
  hideIconTip();
  closeSuggest();
  ctxAnchor = anchor;
  anchor.setAttribute("aria-expanded", "true");
  anchor.closest(".row")?.classList.add("is-menu-open");
  menu.classList.toggle("is-list", Boolean(isList));
  menu.classList.toggle("is-compact", Boolean(isCompact));

  const scroll = el("div", "ctx-scroll");
  for (const item of items) {
    if (item === "sep") {
      const sep = el("div", "menu-sep");
      sep.setAttribute("role", "separator");
      scroll.append(sep);
      continue;
    }
    if (item.subHead) {
      const head = el("div", "ctx-sub-head");
      if (item.onBack) {
        ctxBackAction = item.onBack;
        const back = el("button", "ctx-back");
        back.type = "button";
        back.dataset.act = "back";
        back.dataset.tip = "Back";
        back.setAttribute("aria-label", "Back");
        back.append(iconSvg("back"));
        back.addEventListener("click", (event) => {
          event.stopPropagation();
          item.onBack();
        });
        head.append(back);
      }
      const title = el("span", "", item.subHead);
      if (!item.onBack) title.style.padding = "4px 7px";
      head.append(title);
      scroll.append(head);
      continue;
    }
    if (item.windowToggle) {
      const wrap = el("label", "ctx-toggle");
      const input = el("input");
      input.type = "checkbox";
      input.checked = state.openInNewWindow;
      input.addEventListener("change", () => {
        saveOpenNewWindowPref(input.checked);
      });
      wrap.addEventListener("click", (event) => event.stopPropagation());
      const labelText = globalThis.chrome?.runtime?.sendMessage
        ? "Group tabs in a new window"
        : "Open in a new window";
      wrap.append(input, el("span", "", labelText));
      scroll.append(wrap);
      continue;
    }
    if (item.subWarn) {
      const warn = el("div", "ctx-sub-warn");
      warn.append(iconSvg("warn"), el("span", "", item.subWarn));
      scroll.append(warn);
      continue;
    }
    if (item.actions) {
      const row = el("div", "ctx-actions");
      for (const action of item.actions) {
        row.append(makeContextAction(action));
      }
      scroll.append(row);
      continue;
    }
    if (item.dest) {
      scroll.append(renderContextDest(item.dest));
      continue;
    }
    if (item.footer) {
      const foot = el("div", "ctx-foot");
      foot.append(el("span", "", item.footer.text));
      if (item.footer.linkLabel) {
        const link = el("button", "link-btn", item.footer.linkLabel);
        link.type = "button";
        link.addEventListener("click", (event) => {
          event.stopPropagation();
          closeContextMenus();
          item.footer.action();
        });
        foot.append(link);
      }
      scroll.append(foot);
      continue;
    }
    if (item.heading) {
      const heading = el("div", "ctx-heading", item.heading);
      heading.setAttribute("role", "presentation");
      scroll.append(heading);
      continue;
    }
    const className = [
      "ctx-item",
      item.danger ? "danger" : "",
      item.active ? "is-active" : "",
      item.workspace ? "ctx-ws" : "",
    ].filter(Boolean).join(" ");
    const btn = el("button", className);
    btn.type = "button";
    btn.setAttribute("role", "menuitem");
    if (item.id) btn.dataset.act = item.id;
    btn.disabled = Boolean(item.disabled);
    if (item.active) btn.setAttribute("aria-checked", "true");
    if (item.dot !== undefined) {
      btn.append(makeProfileDot(item.dot));
    } else if (item.glyph) {
      const glyphWrap = el("span", "ctx-glyph");
      if (item.glyph instanceof Node) {
        glyphWrap.append(item.glyph.cloneNode(true));
      } else glyphWrap.textContent = item.glyph;
      btn.append(glyphWrap);
    }
    if (item.detail) {
      const two = el("span", "ctx-two");
      two.append(
        el("span", "", item.label),
        el("span", "ctx-detail", item.detail),
      );
      btn.append(two);
    } else {
      btn.append(el("span", "ctx-label", item.label));
    }
    if (item.savedBadge) {
      const saved = el("span", "ctx-saved-badge");
      saved.append(iconSvg("check"), document.createTextNode("Saved"));
      btn.append(saved);
    }
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      closeContextMenus();
      item.action();
    });
    scroll.append(btn);
  }
  menu.replaceChildren(scroll);
  menu.hidden = false;
  const anchorRect = anchor.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const rawLeft = align === "left"
    ? anchorRect.left
    : anchorRect.right - menuRect.width;
  const left = Math.max(
    8,
    Math.min(rawLeft, globalThis.innerWidth - menuRect.width - 8),
  );
  const flipAbove = anchorRect.bottom + 4 + menuRect.height >
      globalThis.innerHeight - 8 &&
    anchorRect.top - menuRect.height - 4 >= 8;
  const top = flipAbove
    ? Math.max(8, anchorRect.top - menuRect.height - 4)
    : Math.max(
      8,
      Math.min(
        anchorRect.bottom + 4,
        globalThis.innerHeight - menuRect.height - 8,
      ),
    );
  menu.classList.toggle("is-above", flipAbove);
  menu.style.setProperty("--ctx-left", `${left}px`);
  menu.style.setProperty("--ctx-top", `${top}px`);
  const focusTarget = (focusSel && menu.querySelector(focusSel)) ||
    menu.querySelector("button:not([disabled])");
  focusTarget?.focus();
}

function buildStatusMenuItems() {
  const openable = state.visibleTabs.filter((tab) => host(tab.url).openable);
  const pinned = openable.filter(isPinnedTab);
  const items = [];
  if (openable.length) {
    items.push({
      label: "Open all",
      glyph: iconSvg("openExternal"),
      action: () => openDisplayedPages({ pinnedOnly: false }),
    });
  }
  if (pinned.length && pinned.length < openable.length) {
    items.push({
      label: "Open pinned",
      glyph: iconSvg("openPinned"),
      action: () => openDisplayedPages({ pinnedOnly: true }),
    });
  }
  if (state.visibleTabs.length) {
    items.push({
      label: "Export JSON",
      glyph: iconSvg("export"),
      action: () => exportDisplayedJson(),
    });
  }
  const cat = state.categories.length === 1 &&
      !state.pinnedOnly &&
      !state.dupesOnly
    ? state.categories[0]
    : null;
  if (cat && state.visibleTabs.length) {
    const wsIds = [...new Set(state.visibleTabs.map((t) => t.workspaceId))];
    const catWsId = singleEffectiveWorkspace()?.id ||
      (wsIds.length === 1 ? wsIds[0] : null);
    if (catWsId) {
      if (items.length) items.push("sep");
      items.push({
        label: `Edit “${cat}”`,
        glyph: iconSvg("edit"),
        action: () => openEditCategoryDialog(cat, catWsId),
      });
    }
  }
  return items;
}

export function renderStatusActions() {
  if (isPageOrdering()) {
    $("status-actions").replaceChildren();
    $("status-actions").hidden = true;
    $("status-menu-btn").hidden = true;
    return;
  }
  const openable = state.visibleTabs.filter((tab) => host(tab.url).openable);
  const items = buildStatusMenuItems();
  const nodes = [];
  if (openable.length) {
    const groups = groupTabsByResolvedTarget(openable, workspaceById, {
      maxUrls: MAX_OPEN_TABS,
      browsers: state.browsers,
      browsersLoaded: state.browsersLoaded,
    });
    const uniqueCount = groups.reduce((n, g) => n + g.tabs.length, 0);
    const openBtn = el("button", "status-open-btn");
    openBtn.type = "button";
    openBtn.dataset.tip = "Open in…";
    openBtn.setAttribute("aria-label", "Open in…");
    openBtn.setAttribute("aria-haspopup", "menu");
    openBtn.setAttribute("aria-expanded", "false");
    const caretSvg = iconSvg("caret");
    caretSvg.classList.add("status-open-caret");
    openBtn.append(iconSvg("openExternal"), caretSvg);
    openBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      if (!$("ctx-menu").hidden && ctxAnchor === openBtn) {
        closeContextMenus({ returnFocus: true });
        return;
      }
      const ws = currentWorkspace();
      const title = hasSearchFilters()
        ? "displayed results"
        : ws
        ? ws.name
        : "All libraries";
      openContextMenu(
        openBtn,
        buildOpenInMenuItems([], null, {
          heading: "Open in",
          showWindowToggle: uniqueCount > 1,
          savedGroupsOption: {
            groups,
            onSelect: () => openDisplayedPages({ pinnedOnly: false }),
          },
          onPick: (pickedTarget) =>
            openUrlsInBrowser(title, openable, {
              presetTarget: pickedTarget,
            }),
        }),
        { isList: true, focusSel: ".ctx-item" },
      );
    });
    nodes.push(openBtn);
  }
  const remaining = items.filter((item) =>
    item !== "sep" && item.label !== "Open all"
  );
  for (const item of remaining) {
    nodes.push(makeIconAction(item.label, item.glyph, item.action));
  }
  $("status-actions").replaceChildren(...nodes);
  $("status-actions").hidden = !nodes.length;
  $("status-menu-btn").hidden = !items.length;
}

const ctxMenuEl = $("ctx-menu");

/** Wires this feature's controls; called once at startup. */
export function initMenus() {
  ctxMenuEl.addEventListener("click", (event) => event.stopPropagation());

  ctxMenuEl.addEventListener("keydown", (event) => {
    const buttons = [...ctxMenuEl.querySelectorAll("button:not([disabled])")];
    if (!buttons.length) return;
    const idx = buttons.indexOf(document.activeElement);
    const move = (nextIdx) => {
      event.preventDefault();
      buttons[(nextIdx + buttons.length) % buttons.length].focus();
    };
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      move(idx + 1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      move(idx < 0 ? buttons.length - 1 : idx - 1);
    } else if (event.key === "Home") {
      move(0);
    } else if (event.key === "End") {
      move(buttons.length - 1);
    } else if (event.key === "Backspace" && ctxBackAction) {
      event.preventDefault();
      ctxBackAction();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (ctxBackAction) ctxBackAction();
      else closeContextMenus({ returnFocus: true });
    } else if (event.key === "Tab") {
      event.preventDefault();
      closeContextMenus({ returnFocus: true });
    }
  });

  bindContextMenuButton($("status-menu-btn"), () => buildStatusMenuItems(), {
    align: "right",
  });

  document.addEventListener("pointerover", (event) => {
    if (event.pointerType !== "mouse") return;
    const target = event.target instanceof Element
      ? event.target.closest("[data-tip]")
      : null;
    if (target instanceof HTMLElement) showIconTip(target);
  });

  document.addEventListener("pointerout", (event) => {
    if (event.pointerType !== "mouse" || !tipAnchor) return;
    const next = event.relatedTarget instanceof Element
      ? event.relatedTarget.closest("[data-tip]")
      : null;
    if (next !== tipAnchor) hideIconTip();
  });

  document.addEventListener("focusin", (event) => {
    const target = event.target instanceof Element
      ? event.target.closest("[data-tip]")
      : null;
    if (target instanceof HTMLElement) showIconTip(target);
  });

  document.addEventListener("focusout", (event) => {
    if (!tipAnchor) return;
    const next = event.relatedTarget instanceof Element
      ? event.relatedTarget.closest("[data-tip]")
      : null;
    if (next !== tipAnchor) hideIconTip();
  });

  $("main").addEventListener("scroll", () => {
    closeContextMenus();
    hideIconTip();
  });

  globalThis.addEventListener("resize", () => {
    closeContextMenus();
    hideIconTip();
  });

  document.addEventListener("click", () => {
    closeContextMenus();
    hideIconTip();
  });

  $("clear-search").addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    hideIconTip();
    clearSearchFilters();
    closeSuggest();
    focusSearch();
  });

  $("search-box").addEventListener("click", (event) => {
    event.stopPropagation();
    if (event.target.closest("button")) {
      return;
    }
    focusSearch();
    openSuggest({
      forceMenu: true,
      mode: isCommandMode() ? "commands" : "filters",
    });
  });

  $("q").addEventListener("click", (event) => {
    event.stopPropagation();
    openSuggest({
      forceMenu: true,
      mode: isCommandMode() ? "commands" : "filters",
    });
  });

  $("suggest").addEventListener("mousedown", (event) => event.preventDefault());

  $("suggest").addEventListener("mousemove", (event) => {
    const target = event.target instanceof Element
      ? event.target.closest(".cmd-item, .chip-btn, .suggest-cmd")
      : null;
    if (!target || target.disabled) return;
    const idx = suggestNavItems().indexOf(target);
    if (idx >= 0 && idx !== state.suggestIndex) {
      setSuggestSelection(idx, { scroll: false });
    }
  });

  $("suggest").addEventListener("click", (event) => event.stopPropagation());

  document.addEventListener("click", (event) => {
    if (
      event.target instanceof Element &&
      (event.target.closest("#search-wrap") ||
        event.target.closest("#lib-chips"))
    ) {
      return;
    }
    closeSuggest();
  });

  $("vault-lock-btn").addEventListener("click", () => {
    hideIconTip();
    toggleVaultLockInApp();
  });

  $("q").addEventListener("input", (event) => {
    state.query = event.target.value;
    if (isCommandMode()) {
      state.suggestIndex = 0;
      openSuggest({ mode: "commands" });
      return;
    }
    state.suggestIndex = -1;
    state.selected = 0;
    if (state.screen === "logins") {
      render();
      openSuggest();
      return;
    }
    let catAdded = false;
    let libAdded = false;
    if (/\s$/.test(state.query) && !operatorContext()) {
      ({ catAdded, libAdded } = promoteQueryTokens({
        preserveTrailingSpace: true,
      }));
    }
    if (libAdded) {
      syncWorkspaceSelection({ pushHistory: true });
    }
    syncQueryParam();
    render();
    if (catAdded && !libAdded) syncUrl({ pushHistory: true });
    openSuggest({ forceMenu: !$("suggest").hidden });
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.isComposing) {
      const openDialogs = [...document.querySelectorAll("dialog[open]")];
      if (openDialogs.length) {
        const top = openDialogs[openDialogs.length - 1];
        if (top.id === "editor" && editorCombo.open) {
          event.preventDefault();
          event.stopPropagation();
          closeEditorCategoryPopover(true);
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        top.close();
        return;
      }
    }
    if (loginPaneOpen()) {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        dismissLoginPane();
      }
      return;
    }
    if (!$("notes-backdrop").hidden) {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        closeNotesDrawer();
        return;
      }
      const mod = event.metaKey || event.ctrlKey;
      if (notesState.panel === "secure" && !$("secure-seg").hidden) {
        if (
          mod && !event.altKey && !event.shiftKey &&
          event.key.toLowerCase() === "e"
        ) {
          event.preventDefault();
          setSecureMode(secureState.mode === "read" ? "edit" : "read", {
            focus: true,
          });
          return;
        }
        if (
          mod && !event.altKey && !event.shiftKey &&
          event.key.toLowerCase() === "s"
        ) {
          event.preventDefault();
          flushSecureSave();
          return;
        }
      }
      if (notesState.panel === "notes") {
        if (
          mod && !event.altKey && !event.shiftKey &&
          event.key.toLowerCase() === "e"
        ) {
          event.preventDefault();
          setNotesMode(notesState.mode === "read" ? "edit" : "read");
          return;
        }
        if (
          mod && !event.altKey && !event.shiftKey &&
          event.key.toLowerCase() === "s"
        ) {
          event.preventDefault();
          saveActiveNote({ immediate: true });
          return;
        }
      }
      return;
    }
    if (event.key === "Escape" && !event.isComposing) {
      if (!$("ctx-menu").hidden) {
        event.preventDefault();
        if (ctxBackAction) ctxBackAction();
        else closeContextMenus({ returnFocus: true });
        return;
      }
      if (!$("suggest").hidden) {
        event.preventDefault();
        closeSuggest();
        return;
      }
    }
    const isCmdShiftL = (event.metaKey || event.ctrlKey) &&
      event.shiftKey &&
      !event.altKey &&
      !event.repeat &&
      event.key.toLowerCase() === "l";
    if (isCmdShiftL) {
      if (document.querySelector("dialog[open]")) return;
      if (
        state.credStatus?.provider !== "external" &&
        state.credStatus?.vaultInitialized
      ) {
        event.preventDefault();
        toggleVaultLockInApp();
      }
      return;
    }
    const isCmdGreater = (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      (event.key === ">" || (event.shiftKey && event.code === "Period"));
    if (isCmdGreater) {
      if (document.querySelector("dialog[open]")) return;
      event.preventDefault();
      openCommandPalette();
      return;
    }
    const isCmdSemicolon = (event.metaKey || event.ctrlKey) &&
      !event.shiftKey &&
      !event.altKey &&
      (event.key === ";" || event.code === "Semicolon");
    if (isCmdSemicolon) {
      if (document.querySelector("dialog[open]")) return;
      event.preventDefault();
      openLibraryPalette();
      return;
    }
    const isCmdSlash = (event.metaKey || event.ctrlKey) &&
      !event.shiftKey &&
      !event.altKey &&
      (event.key === "/" || event.code === "Slash");
    if (isCmdSlash) {
      if (document.querySelector("dialog[open]")) return;
      event.preventDefault();
      openFilterPalette();
      return;
    }
    const inSearch = event.target === $("q");
    const typing = !inSearch && event.target.matches("input, textarea, select");
    if (typing || event.isComposing || document.querySelector("dialog[open]")) {
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    const rowActionKey = mod && !event.altKey && !event.shiftKey &&
        !event.repeat && (!inSearch || !isCommandMode())
      ? event.key.toLowerCase()
      : "";
    if (
      rowActionKey === "enter" ||
      rowActionKey === "i" ||
      rowActionKey === "k"
    ) {
      const tab = state.rows[state.selected];
      if (tab) {
        event.preventDefault();
        closeSuggest();
        const selectedRow = $("results").querySelector(
          `.row[data-index="${state.selected}"]`,
        );
        if (rowActionKey === "enter") {
          if (host(tab.url).openable) {
            openBackgroundTab(tab).catch((error) => {
              console.error(
                "Could not open the page in a background tab:",
                error,
              );
              toast(error.message);
            });
          } else {
            copy(tab.url);
          }
        } else if (rowActionKey === "i") {
          openPageDetails(tab, {
            panel: defaultPagePanel(tab),
            opener: selectedRow?.querySelector(".row-page-btn") || null,
          });
        } else {
          selectedRow?.querySelector(".row-menu-btn")?.click();
        }
        return;
      }
    }
    if (event.key === "Escape" && !$("ctx-menu").hidden) {
      closeContextMenus();
      return;
    }
    if (event.key === "Escape" && !$("suggest").hidden) {
      closeSuggest();
      return;
    }
    if (
      inSearch &&
      !isCommandMode() &&
      event.key === "Backspace" &&
      !state.query &&
      $("q").selectionStart === 0 &&
      $("q").selectionEnd === 0 &&
      hasSearchUiFilters()
    ) {
      event.preventDefault();
      let urlChanged = false;
      if (state.filterTokens.length) {
        state.filterTokens = state.filterTokens.slice(0, -1);
        syncQueryParam();
      } else if (state.dupesOnly) {
        state.dupesOnly = false;
        urlChanged = true;
      } else if (state.pinnedOnly) {
        state.pinnedOnly = false;
        urlChanged = true;
      } else if (state.categories.length) {
        state.categories = state.categories.slice(0, -1);
        urlChanged = true;
      }
      state.selected = 0;
      render();
      if (urlChanged) syncUrl({ pushHistory: true });
      if (!$("suggest").hidden) openSuggest();
      return;
    }
    if (!$("suggest").hidden) {
      if (inSearch && isCommandMode()) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          moveSuggestSelection(event.key === "ArrowDown" ? "down" : "up");
          return;
        }
        if (event.key === "Tab") {
          event.preventDefault();
          moveSuggestSelection(event.shiftKey ? "prev" : "next");
          return;
        }
        if (event.key === "Enter" && activateSuggestSelection()) {
          event.preventDefault();
          return;
        }
      } else {
        const context = inSearch && operatorContext();
        const options = context ? operatorSuggestions(context) : [];
        if (context && options.length) {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            moveSuggestSelection(event.key === "ArrowDown" ? "down" : "up");
            return;
          }
          const atEnd = $("q").selectionStart === $("q").value.length &&
            $("q").selectionEnd === $("q").value.length;
          if (
            atEnd &&
            (event.key === "ArrowRight" ||
              (event.key === "ArrowLeft" && state.suggestIndex > 0))
          ) {
            event.preventDefault();
            moveSuggestSelection(event.key === "ArrowRight" ? "next" : "prev");
            return;
          }
          if (
            event.key === "Tab" ||
            (event.key === "Enter" && state.suggestIndex >= 0)
          ) {
            const picked = options[
              Math.max(
                0,
                Math.min(state.suggestIndex, options.length - 1),
              )
            ];
            if (picked) {
              event.preventDefault();
              completeOperator(context, picked);
              return;
            }
          }
        } else {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            moveSuggestSelection(event.key === "ArrowDown" ? "down" : "up");
            return;
          }
          if (
            (event.key === "ArrowRight" || event.key === "ArrowLeft") &&
            (!inSearch || !state.query)
          ) {
            event.preventDefault();
            moveSuggestSelection(event.key === "ArrowRight" ? "next" : "prev");
            return;
          }
          if (event.key === "Tab") {
            event.preventDefault();
            moveSuggestSelection(event.shiftKey ? "prev" : "next");
            return;
          }
          if (event.key === "Enter" && state.suggestIndex >= 0) {
            event.preventDefault();
            activateSuggestSelection();
            return;
          }
          if (
            event.key === " " &&
            state.suggestIndex >= 0 &&
            (!inSearch || !state.query)
          ) {
            event.preventDefault();
            activateSuggestSelection();
            return;
          }
        }
      }
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      closeSuggest();
      select(state.selected + (event.key === "ArrowDown" ? 1 : -1));
    } else if (
      event.key === "Enter" && (inSearch || event.target === document.body)
    ) {
      event.preventDefault();
      closeSuggest();
      openSelected();
    } else if (event.key === "Escape") {
      let filterCleared = false;
      if (state.query) {
        $("q").value = state.query = "";
        syncQueryParam();
      } else if (hasSearchUiFilters()) {
        state.filterTokens = [];
        state.categories = [];
        state.pinnedOnly = false;
        state.dupesOnly = false;
        syncQueryParam();
        filterCleared = true;
      } else return $("q").blur();
      state.selected = 0;
      render();
      if (filterCleared) syncUrl({ pushHistory: true });
      focusSearch();
    }
  });
}
