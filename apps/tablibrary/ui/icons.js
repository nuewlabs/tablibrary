// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// SVG icons, profile badges, and icon tooltips.

import {
  formatOpenTarget,
  formatOpenTargetShort,
  isOpenTargetAvailable,
  openTargetColor,
} from "../open-targets.js";
import { el } from "./dom.js";
import { closeContextMenus } from "./menus.js";
import { $, state } from "./state.js";

export let tipAnchor = null;

export function hideIconTip() {
  const tip = $("icon-tip");
  if (!tip) return;
  tip.hidden = true;
  tipAnchor = null;
}

export function showIconTip(anchor) {
  const label = anchor?.dataset?.tip;
  const tip = $("icon-tip");
  if (
    !tip ||
    !label ||
    anchor.getAttribute("aria-expanded") === "true"
  ) {
    hideIconTip();
    return;
  }
  tipAnchor = anchor;
  // Modal dialogs render in the top layer, so the tip must live inside the open dialog to stay visible.
  const host = anchor.closest("dialog[open]") || document.body;
  if (tip.parentElement !== host) host.append(tip);
  tip.textContent = label;
  tip.style.setProperty("--tip-left", "0px");
  tip.hidden = false;
  const anchorRect = anchor.getBoundingClientRect();
  const tipRect = tip.getBoundingClientRect();
  const left = Math.max(
    8,
    Math.min(
      anchorRect.left + anchorRect.width / 2 - tipRect.width / 2,
      globalThis.innerWidth - tipRect.width - 8,
    ),
  );
  let top = anchorRect.top - tipRect.height - 6;
  if (top < 8) top = anchorRect.bottom + 6;
  tip.style.setProperty("--tip-left", `${left}px`);
  tip.style.setProperty("--tip-top", `${top}px`);
}

export function svgIcon(paths) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "act-svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

const ICON_PATHS = {
  filter: ["M2.2 3h11.6L9.4 8.2v4.3l-2.8-1.4V8.2L2.2 3Z"],
  export: [
    "M8 10V2.5",
    "m5 5.5 3-3 3 3",
    "M3 11.5v1.8a.7.7 0 0 0 .7.7h8.6a.7.7 0 0 0 .7-.7v-1.8",
  ],
  plus: ["M8 3.2v9.6", "M3.2 8h9.6"],
  pin: [
    "M5.5 2.5h5",
    "M6.2 2.5v3.7L4.4 8.4a.8.8 0 0 0 .6 1.3h6a.8.8 0 0 0 .6-1.3L9.8 6.2V2.5",
    "M8 9.7v4.1",
  ],
  openPinned: [
    "M3.2 4.5h4.6",
    "M3.8 4.5v3L2.3 9.4a.7.7 0 0 0 .5 1.1h5.4a.7.7 0 0 0 .5-1.1L7.2 7.5v-3",
    "M5.5 10.5v3.3",
    "M10.2 2.2h3.6v3.6",
    "M13.8 2.2 9.4 6.6",
  ],
  edit: ["M11.4 2.6a1.4 1.4 0 0 1 2 2L5.5 12.5 2.5 13.5l1-3Z"],
  page: ["M4 1.5h5l3 3v10H4Z", "M9 1.5v3h3", "M6 8h4", "M6 10.5h4"],
  sparkle: ["M8 2 9.4 6.6 14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4Z"],
  importTabs: [
    "M8 2.5v7.5",
    "m5 7 3 3 3-3",
    "M3 11.5v1.8a.7.7 0 0 0 .7.7h8.6a.7.7 0 0 0 .7-.7v-1.8",
  ],
  importJson: [
    "M4 2.5h5l3 3v8a.7.7 0 0 1-.7.7H4.7a.7.7 0 0 1-.7-.7v-11Z",
    "M8 11.5V7",
    "m6 9 2-2 2 2",
  ],
  libraryEmpty: [
    "M3 5.5A1.5 1.5 0 0 1 4.5 4h7A1.5 1.5 0 0 1 13 5.5v6A1.5 1.5 0 0 1 11.5 13h-7A1.5 1.5 0 0 1 3 11.5Z",
    "M5.5 7.2h5",
    "M5.5 9.8h3.2",
  ],
  history: [
    "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Z",
    "M8 5.2V8l2 1.4",
  ],
  link: [
    "m6.5 9.5 3-3",
    "m5.5 7.5-1.5 1.5a2.5 2.5 0 0 0 3.5 3.5L9 11",
    "m10.5 8.5 1.5-1.5a2.5 2.5 0 0 0-3.5-3.5L7 5",
  ],
  unlink: [
    "m5.5 7.5-1.5 1.5a2.5 2.5 0 0 0 3.5 3.5L9 11",
    "m10.5 8.5 1.5-1.5a2.5 2.5 0 0 0-3.5-3.5L7 5",
    "m3 3 10 10",
  ],
  openExternal: [
    "M9.5 2.5h4v4",
    "M13.5 2.5 7.5 8.5",
    "M11.5 9v3.8a.7.7 0 0 1-.7.7H3.2a.7.7 0 0 1-.7-.7V5.2a.7.7 0 0 1 .7-.7H7",
  ],
  clear: ["M4.2 4.2 11.8 11.8", "M11.8 4.2 4.2 11.8"],
  layers: [
    "M8 2.5 2.5 5.5 8 8.5l5.5-3Z",
    "M2.5 8.2 8 11.2l5.5-3",
    "M2.5 10.8 8 13.8l5.5-3",
  ],
  shared: [
    "M4 6.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 1 0 0-3.6Z",
    "M12 2.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 1 0 0-3.6Z",
    "M12 10.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 1 0 0-3.6Z",
    "m5.6 7.2 4.8-2.4",
    "m5.6 8.8 4.8 2.4",
  ],
  merge: [
    "M4 3.5v2.3a2.2 2.2 0 0 0 1 1.8L8 9.6l3-2a2.2 2.2 0 0 0 1-1.8V3.5",
    "M8 9.6V13.5",
    "m5.8 11.3 2.2 2.2 2.2-2.2",
  ],
  order: [
    "M3 4.5h6",
    "M3 8h6",
    "M3 11.5h6",
    "M12 4v8",
    "m10.2 5.8 1.8-1.8 1.8 1.8",
    "m10.2 10.2 1.8 1.8 1.8-1.8",
  ],
  profile: [
    "M8 2.5a2.6 2.6 0 1 1 0 5.2 2.6 2.6 0 1 1 0-5.2Z",
    "M3 13.5c.9-2.6 2.8-3.9 5-3.9s4.1 1.3 5 3.9",
  ],
  copy: [
    "M5.5 5.5h7v8h-7Z",
    "M3.5 10.5v-8h7",
  ],
  note: [
    "M10 2H4a1.2 1.2 0 0 0-1.2 1.2v9.6A1.2 1.2 0 0 0 4 14h8a1.2 1.2 0 0 0 1.2-1.2V5.2L10 2Z",
    "M9.8 2v3.2H13",
    "M5.5 8.5h5",
    "M5.5 11.2h3.2",
  ],
  key: [
    "M5.4 5.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 1 0 0-5.2Z",
    "M8 8h6",
    "M11.6 8v2",
    "M13.6 8v1.5",
  ],
  terminal: [
    "M2.5 3h11v10h-11Z",
    "m5 6.2 1.8 1.8L5 9.8",
    "M8.4 10h2.6",
  ],
  timer: [
    "M8 4.2a4.6 4.6 0 1 0 0 9.2 4.6 4.6 0 1 0 0-9.2Z",
    "M8 6.6v2.3l1.5 1",
    "M6.4 2h3.2",
  ],
  pane: [
    "M2.2 3.2A1.2 1.2 0 0 1 3.4 2h9.2a1.2 1.2 0 0 1 1.2 1.2v9.6a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2Z",
    "M9.8 2v12",
  ],
  trash: [
    "M2.5 4.5h11",
    "M6 4.5V2.8h4v1.7",
    "M4 4.5l.7 9h6.6l.7-9",
  ],
  caret: ["m5 6.5 3 3 3-3"],
  back: ["M10 3.5 5.5 8l4.5 4.5"],
  warn: [
    "M8 2.4 14 13.2H2Z",
    "M8 6.5v3.2",
    "M8 11.4v.4",
  ],
  check: ["m3.5 8.5 3 3 6-6.5"],
  info: [
    "M8 2a6 6 0 1 0 0 12A6 6 0 1 0 8 2Z",
    "M8 7.4v3.8",
    "M8 4.9v.2",
  ],
  lock: [
    "M3.4 8.2A1.2 1.2 0 0 1 4.6 7h6.8a1.2 1.2 0 0 1 1.2 1.2v4.6a1.2 1.2 0 0 1-1.2 1.2H4.6a1.2 1.2 0 0 1-1.2-1.2Z",
    "M5.5 7V5a2.5 2.5 0 0 1 5 0v2",
  ],
  lockOpen: [
    "M3.4 8.2A1.2 1.2 0 0 1 4.6 7h6.8a1.2 1.2 0 0 1 1.2 1.2v4.6a1.2 1.2 0 0 1-1.2 1.2H4.6a1.2 1.2 0 0 1-1.2-1.2Z",
    "M5.5 7V5a2.5 2.5 0 0 1 4.8-1",
  ],
  moreVertical: [
    "M8 2.4a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 1 0 0-2.4Z",
    "M8 6.8a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 1 0 0-2.4Z",
    "M8 11.2a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 1 0 0-2.4Z",
  ],
  expand: [
    "M5.5 5 2.5 8l3 3",
    "M10.5 5l3 3-3 3",
    "M2.5 8h11",
  ],
  collapse: [
    "M2.5 5 5.5 8l-3 3",
    "M13.5 5l-3 3 3 3",
    "M8 3.5v9",
  ],
};

export function iconSvg(name) {
  return svgIcon(ICON_PATHS[name]);
}

export function moreVerticalIcon() {
  const svg = iconSvg("moreVertical");
  svg.classList.add("more-v-svg");
  return svg;
}

export function makeProfileDot(target) {
  const dotEl = el("span", "profile-dot");
  dotEl.setAttribute("aria-hidden", "true");
  const color = openTargetColor(target);
  if (color) dotEl.style.background = color;
  return dotEl;
}

export function makeProfileBadge({ target, prefix = "", onClick }) {
  const available = isOpenTargetAvailable(
    target,
    state.browsers,
    state.browsersLoaded,
  );
  const shortLabel = formatOpenTargetShort(target, state.browsers);
  const fullLabel = formatOpenTarget(target, state.browsers);
  const btn = el("button", available ? "profile-badge" : "profile-badge warn");
  btn.type = "button";
  btn.dataset.tip = available
    ? `${
      prefix ? "Library default: " : "Opens in "
    }${fullLabel} · Click to edit`
    : `${shortLabel} isn't available · Click to edit`;
  btn.setAttribute(
    "aria-label",
    `Opens in ${fullLabel}${
      available ? "" : " (not found)"
    }. Edit where it opens.`,
  );
  btn.append(available ? makeProfileDot(target) : iconSvg("warn"));
  if (prefix) btn.append(el("span", "profile-badge-prefix", prefix));
  btn.append(
    el(
      "span",
      "profile-badge-text",
      available ? shortLabel : `${shortLabel} (not found)`,
    ),
  );
  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    hideIconTip();
    closeContextMenus();
    onClick();
  });
  return btn;
}

export function renderOpenChain(container, steps) {
  if (!container) return;
  if (!steps?.length) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  container.hidden = false;
  const nodes = [];
  steps.forEach((step, idx) => {
    if (idx > 0) {
      const arrow = el("span", "open-chain-arrow", "›");
      arrow.setAttribute("aria-hidden", "true");
      nodes.push(arrow);
    }
    const cls = [
      "open-chain-step",
      step.active ? (step.warn ? "warn" : "active") : "",
    ].filter(Boolean).join(" ");
    const pill = el("span", cls);
    if (step.showDot) {
      pill.append(step.warn ? iconSvg("warn") : makeProfileDot(step.target));
    }
    pill.append(document.createTextNode(`${step.label}: ${step.value}`));
    nodes.push(pill);
  });
  container.replaceChildren(...nodes);
}

export function makeIconAction(label, glyph, handler, { danger = false } = {}) {
  const button = el("button", danger ? "act danger" : "act");
  if (glyph instanceof Node) button.append(glyph.cloneNode(true));
  else button.textContent = glyph;
  button.type = "button";
  button.tabIndex = -1;
  button.dataset.tip = label;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    hideIconTip();
    handler(button);
  });
  return button;
}
