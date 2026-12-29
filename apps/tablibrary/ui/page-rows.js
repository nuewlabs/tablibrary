// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Page rows: site tiles, kind icons, URLs, and status indicators.

import { hasNote } from "../notes.js";
import {
  isOpenTargetAvailable,
  resolveEffectiveOpenTarget,
  resolvePageOpenTarget,
} from "../open-targets.js";
import { canonicalUrlKey } from "../organizer.js";
import { cleanTitle, PAGE_KINDS } from "../page-signals.js";
import { noteMatchSnippet, REVIEW_CATEGORY as REVIEW } from "../query.js";
import { alphabeticalCategories } from "./categories.js";
import { el, host, hue, toast } from "./dom.js";
import {
  iconSvg,
  makeProfileBadge,
  moreVerticalIcon,
  svgIcon,
} from "./icons.js";
import {
  bindContextMenuButton,
  openContextMenu,
  openTargetLabelNodes,
  openTargetLabelText,
} from "./menus.js";
import { buildOpenInMenuItems, openSingleTab } from "./opening.js";
import { openRemove } from "./page-editor.js";
import { defaultPagePanel, openPageDetails } from "./page-pane.js";
import { PALETTE } from "./palette.js";
import { select } from "./render.js";
import { highlight } from "./search.js";
import { IS_MAC, MOD_KEY, state } from "./state.js";
import { pageCredentialTotal, savedCountText } from "./vault-ui.js";
import { workspaceById, workspaceDot } from "./workspaces.js";

export function catHue(name) {
  if (name === REVIEW) return 32;
  const index = alphabeticalCategories().indexOf(name);
  return index < 0 ? hue(name) : PALETTE[index % PALETTE.length];
}

export function dot(name) {
  const node = el("span", "dot");
  node.style.setProperty("--h", String(catHue(name)));
  return node;
}

const STALE_TAG = "stale";

const KIND_ICON_PATHS = {
  pr: [
    "M4 5.5v5",
    "M4 2.5a1.5 1.5 0 1 1 0 3a1.5 1.5 0 1 1 0-3",
    "M4 10.5a1.5 1.5 0 1 1 0 3a1.5 1.5 0 1 1 0-3",
    "M12 10.5a1.5 1.5 0 1 1 0 3a1.5 1.5 0 1 1 0-3",
    "M12 10.5V6.5a2 2 0 0 0-2-2H8",
    "M9.5 3 8 4.5 9.5 6",
  ],
  issue: [
    "M8 2.5a5.5 5.5 0 1 1 0 11a5.5 5.5 0 1 1 0-11",
    "M8 7a1 1 0 1 1 0 2a1 1 0 1 1 0-2",
  ],
  ticket: ["M2.5 4h11v2a2 2 0 0 0 0 4v2h-11v-2a2 2 0 0 0 0-4Z", "M9.5 4v8"],
  doc: ["M4 1.5h5l3 3v10H4Z", "M9 1.5v3h3", "M6 8h4", "M6 10.5h4"],
  sheet: ["M2.5 3h11v10h-11Z", "M2.5 6.5h11", "M2.5 10h11", "M6.5 3v10"],
  dashboard: ["M2.5 13.5h11", "M4.5 11V8", "M8 11V4.5", "M11.5 11V6.5"],
  search: ["M7 2.5a4.5 4.5 0 1 1 0 9a4.5 4.5 0 1 1 0-9", "M10.5 10.5l3 3"],
  pdf: ["M4 1.5h5l3 3v10H4Z", "M9 1.5v3h3", "M6 11h4"],
  video: ["M2.5 3.5h11v9h-11Z", "M6.5 6v4l3.5-2Z"],
};

function kindIcon(kind) {
  const svg = svgIcon(KIND_ICON_PATHS[kind]);
  svg.setAttribute("class", "kind-svg");
  return svg;
}

function letterTile(hostName) {
  const tile = el("span", "avatar", hostName.charAt(0).toUpperCase());
  tile.style.setProperty("--h", String(hue(hostName)));
  return tile;
}

/** The site icon when one is stored, else the colored letter tile. */
function siteTile(hostName) {
  const icon = state.siteIcons[hostName];
  if (!icon) return letterTile(hostName);
  const tile = el("span", "avatar site");
  const img = el("img");
  img.src = icon;
  img.alt = "";
  img.width = 18;
  img.height = 18;
  img.addEventListener("error", () => {
    tile.replaceWith(letterTile(hostName));
  }, { once: true });
  tile.append(img);
  return tile;
}

function pageLead(info, kind, { nested = false } = {}) {
  const lead = el("span", nested ? "lead nested" : "lead");
  if (nested) {
    if (kind) {
      lead.append(kindIcon(kind));
      lead.title = PAGE_KINDS[kind];
    }
    return lead;
  }
  lead.append(siteTile(info.name));
  if (kind) {
    const badge = el("span", "kind-badge");
    badge.setAttribute("role", "img");
    badge.setAttribute("aria-label", PAGE_KINDS[kind]);
    badge.title = PAGE_KINDS[kind];
    badge.append(kindIcon(kind));
    lead.append(badge);
  }
  return lead;
}

function displayUrlParts(url, { omitHost = false } = {}) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      const rest = `${
        parsed.pathname === "/" ? "" : parsed.pathname
      }${parsed.search}${parsed.hash}`;
      if (omitHost) return { host: "", rest: rest || "/" };
      return { host: parsed.host.replace(/^www\./, ""), rest };
    }
  } catch {
    // Unparseable URLs display as stored.
  }
  return { host: "", rest: url || "" };
}

function rowIndicator(className, icon, label, onOpen) {
  const button = el("button", `row-ind ${className}`);
  button.type = "button";
  button.dataset.tip = label;
  button.setAttribute("aria-label", label);
  button.append(iconSvg(icon));
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    onOpen();
  });
  return button;
}

export function domainGroupHeader(hostName, count, collapsed, onToggle) {
  const li = el("li", "domain-group");
  li.setAttribute("role", "presentation");
  const name = el("span", "domain-name", hostName);
  const countLabel = el("span", "domain-count", `${count} pages`);
  const toggle = el(
    "button",
    collapsed ? "domain-toggle collapsed" : "domain-toggle",
  );
  toggle.type = "button";
  toggle.tabIndex = -1;
  toggle.setAttribute("aria-expanded", String(!collapsed));
  toggle.setAttribute(
    "aria-label",
    `${collapsed ? "Expand" : "Collapse"} ${hostName}`,
  );
  toggle.append(svgIcon(["M4 6l4 4 4-4"]));
  toggle.addEventListener("click", (event) => {
    event.stopPropagation();
    onToggle();
  });
  li.append(siteTile(hostName), name, countLabel, toggle);
  return li;
}

export function row(
  tab,
  words,
  index,
  {
    showCategoryPill = false,
    onCategoryClick = null,
    showWorkspacePill = false,
    nested = false,
    dupes = null,
    noteTerms = [],
  } = {},
) {
  const info = host(tab.url);
  const li = el("li", nested ? "row nested" : "row");
  li.id = `row-${index}`;
  li.setAttribute("role", "option");
  li.dataset.index = String(index);
  const fullTitle = tab.title || tab.url || "Untitled";
  const { title: shortTitle, token, kind } = cleanTitle(tab.title, tab.url);
  const lead = pageLead(info, kind, { nested });
  const body = el("div", "body");
  const titleLine = el("div", "title-line");
  const title = el(info.openable ? "a" : "button", "title");
  title.append(highlight(shortTitle || fullTitle, words));
  title.title = fullTitle;
  const ws = workspaceById(tab.workspaceId);
  const resolved = resolvePageOpenTarget(tab, ws);
  const defaultTarget = resolved.target;
  if (info.openable) {
    title.href = tab.url;
    title.target = "_blank";
    title.rel = "noopener noreferrer";
    title.addEventListener("click", (event) => {
      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey &&
        event.button === 0
      ) {
        event.preventDefault();
        openSingleTab(tab);
      }
    });
  } else {
    title.title = "Chrome can't open this from a web page; click to copy";
    title.addEventListener("click", () => copy(tab.url));
  }
  title.tabIndex = -1;
  if (state.openUrlKeys.has(canonicalUrlKey(tab.url))) {
    const openDot = el("span", "open-dot");
    openDot.setAttribute("role", "img");
    openDot.setAttribute("aria-label", "Open in a browser tab");
    openDot.dataset.tip = "Open in a browser tab";
    titleLine.append(openDot);
  }
  titleLine.append(title);
  if (token) titleLine.append(el("span", "id-token", token));
  const meta = el("div", "meta");
  const urlEl = el("span", "page-url");
  const urlParts = displayUrlParts(tab.url, { omitHost: nested });
  if (urlParts.host) {
    const hostSpan = el("span", "u-host");
    hostSpan.append(highlight(urlParts.host, words));
    urlEl.append(hostSpan);
  }
  if (urlParts.rest) urlEl.append(highlight(urlParts.rest, words));
  urlEl.dataset.tip = tab.url || "";
  const chips = el("span", "row-chips");
  const credCount = state.credStatus?.pageCounts?.[tab.libraryId];
  const count = pageCredentialTotal(credCount);
  if (count > 0) {
    const label = credCount.loginCount === 1 && count === 1
      ? "Login"
      : savedCountText(credCount);
    const loginInd = rowIndicator(
      "login-ind",
      "key",
      label,
      () => openPageDetails(tab, { panel: "logins", opener: loginInd }),
    );
    if (count > 1) loginInd.append(el("span", "ind-count", String(count)));
    chips.append(loginInd);
  }
  if (hasNote(tab)) {
    const noteInd = rowIndicator(
      "note-ind",
      "note",
      "Note",
      () => openPageDetails(tab, { panel: "notes", opener: noteInd }),
    );
    chips.append(noteInd);
  }
  if (credCount?.hasSensitiveNote) {
    const secureInd = rowIndicator(
      "secure-ind",
      "lock",
      "Secure note",
      () => openPageDetails(tab, { panel: "secure", opener: secureInd }),
    );
    chips.append(secureInd);
  }
  if (showCategoryPill && tab.category) {
    const catPill = el("button", "cat-pill");
    catPill.type = "button";
    catPill.dataset.tip = `Filter to “${tab.category}”`;
    catPill.append(dot(tab.category), el("span", "", tab.category));
    catPill.addEventListener("click", (event) => {
      event.stopPropagation();
      if (onCategoryClick) onCategoryClick(tab.category);
    });
    chips.append(catPill);
  }
  if (showWorkspacePill) {
    const ws = workspaceById(tab.workspaceId);
    if (ws) {
      const pill = el("span", "ws-pill");
      pill.append(workspaceDot(ws), el("span", "", ws.name));
      chips.append(pill);
    }
  }
  const savedCount = dupes?.get(tab.url) || 0;
  if (savedCount > 1) {
    const dupe = el("span", "flag dupe", `×${savedCount}`);
    dupe.dataset.tip = `Saved ${savedCount} times`;
    chips.append(dupe);
  }
  const tags = tab.tags || [];
  const isStale = tags.some((tag) => tag.toLowerCase() === STALE_TAG);
  if (isStale) chips.append(el("span", "flag stale", STALE_TAG));
  if (words.length || state.tagHits.size) {
    for (const tag of tags) {
      if (isStale && tag.toLowerCase() === STALE_TAG) continue;
      const hit = state.tagHits.has(tag.toLowerCase());
      const chip = el("span", hit ? "tag hit" : "tag", `#${tag}`);
      chip.style.setProperty("--h", String(hue(tag.toLowerCase())));
      chips.append(chip);
    }
  }
  const profileSlot = el("span", "row-profile-slot");
  if (resolved.own) {
    profileSlot.append(
      makeProfileBadge({
        target: defaultTarget,
        onClick: () =>
          openPageDetails(tab, { panel: "page", focusOpensIn: true }),
      }),
    );
  }
  meta.append(urlEl, chips, profileSlot);
  body.append(titleLine, meta);
  const snippet = noteTerms.length
    ? noteMatchSnippet(tab.notesMarkdown, noteTerms)
    : "";
  if (snippet) {
    const noteHit = el("button", "note-hit");
    noteHit.type = "button";
    noteHit.dataset.tip = "Open note";
    noteHit.append(iconSvg("note"), el("span", "note-hit-text"));
    noteHit.lastChild.append(highlight(snippet, noteTerms));
    noteHit.addEventListener("click", (event) => {
      event.stopPropagation();
      openPageDetails(tab, { panel: "notes", opener: noteHit });
    });
    body.append(noteHit);
  }
  const pageBtn = el("button", "row-page-btn");
  pageBtn.type = "button";
  pageBtn.dataset.tip = `Page details · ${MOD_KEY}I`;
  pageBtn.setAttribute("aria-label", `Page details for ${fullTitle}`);
  pageBtn.setAttribute("aria-keyshortcuts", IS_MAC ? "Meta+I" : "Control+I");
  pageBtn.append(iconSvg("pane"));
  pageBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    openPageDetails(tab, {
      panel: defaultPagePanel(tab),
      opener: pageBtn,
    });
  });
  const menuBtn = el("button", "ctx-btn row-menu-btn");
  menuBtn.append(moreVerticalIcon());
  const buildPageMenu = () => {
    const pageActions = [];
    if (info.openable && state.browsers.length) {
      pageActions.push({
        id: "choose",
        label: "Open in…",
        tip: "Open once in another profile",
        glyph: iconSvg("profile"),
        hasDropdown: true,
        action: () =>
          openContextMenu(
            menuBtn,
            buildOpenInMenuItems([tab.url], defaultTarget, {
              heading: "Open once in",
              showSaved: true,
              onBack: () =>
                openContextMenu(menuBtn, buildPageMenu(), {
                  focusSel: '[data-act="choose"]',
                }),
            }),
            { isList: true, focusSel: ".ctx-item" },
          ),
      });
    }
    pageActions.push(
      {
        id: "copy",
        label: "Copy",
        tip: "Copy URL",
        glyph: iconSvg("copy"),
        action: () => copy(tab.url),
      },
      {
        id: "remove",
        label: "Remove",
        tip: "Remove page",
        glyph: iconSvg("trash"),
        danger: true,
        action: () => openRemove(tab),
      },
    );
    const items = [{ actions: pageActions }];
    if (!info.openable) {
      items.push({ dest: { text: "Clicking the name copies the URL." } });
    } else if (
      !isOpenTargetAvailable(
        defaultTarget,
        state.browsers,
        state.browsersLoaded,
      )
    ) {
      const fallbackTarget = resolveEffectiveOpenTarget(
        tab,
        workspaceById(tab.workspaceId),
        state.browsers,
        state.browsersLoaded,
      );
      items.push({
        dest: {
          target: fallbackTarget,
          nodes: [
            "Opens in ",
            ...openTargetLabelNodes(fallbackTarget),
            ` · ${openTargetLabelText(defaultTarget)} unavailable`,
          ],
        },
      });
    } else if (state.browsers.length || defaultTarget || resolved.own) {
      items.push({
        dest: {
          target: defaultTarget,
          nodes: ["Opens in ", ...openTargetLabelNodes(defaultTarget)],
        },
      });
    }
    return items;
  };
  menuBtn.type = "button";
  menuBtn.dataset.tip = `Page actions · ${MOD_KEY}K`;
  menuBtn.setAttribute("aria-haspopup", "menu");
  menuBtn.setAttribute("aria-expanded", "false");
  menuBtn.setAttribute(
    "aria-label",
    `Actions for ${tab.title || tab.url || "page"}`,
  );
  menuBtn.setAttribute("aria-keyshortcuts", IS_MAC ? "Meta+K" : "Control+K");
  bindContextMenuButton(menuBtn, buildPageMenu);
  const rowActions = el("span", "row-actions");
  rowActions.append(pageBtn, menuBtn);
  li.append(lead, body, rowActions);
  li.addEventListener("click", (event) => {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      (event.target instanceof Element &&
        event.target.closest("a, button, input, select, textarea"))
    ) return;
    select(index, false);
    openPageDetails(tab, {
      panel: defaultPagePanel(tab),
      opener: pageBtn,
    });
  });
  li.addEventListener("mousemove", () => {
    if (state.selected !== index) select(index, false);
  });
  return li;
}

export async function copy(text, okMessage = "URL copied") {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMessage);
  } catch (error) {
    console.error(error);
    toast("Could not copy to clipboard");
  }
}

export const CATEGORY_SORT_OPTIONS = [
  ["custom", "Custom order"],
  ["name-asc", "Name (A–Z)"],
  ["name-desc", "Name (Z–A)"],
  ["count-desc", "Most pages"],
  ["count-asc", "Fewest pages"],
];

export const PAGE_SORT_OPTIONS = [
  ["category", "Category order"],
  ["title-asc", "Title (A–Z)"],
  ["host-asc", "Domain (A–Z)"],
];
