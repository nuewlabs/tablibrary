// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Small DOM, color, and notification helpers.

import { $ } from "./state.js";

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function host(url) {
  try {
    const parsed = new URL(url);
    return {
      name: parsed.hostname.replace(/^www\./, "") ||
        parsed.protocol.replace(":", ""),
      openable: ["http:", "https:"].includes(parsed.protocol),
    };
  } catch {
    return { name: "invalid URL", openable: false };
  }
}

/** A click the browser would follow in this tab, not one asking for a new
 * tab, window, or download. */
export function isPlainClick(event) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey &&
    !event.shiftKey && !event.altKey;
}

export function openableHost(tab) {
  const info = host(tab.url);
  return info.openable ? info.name : null;
}

export function hue(text) {
  let value = 0;
  for (const char of text) value = (value * 31 + char.charCodeAt(0)) % 360;
  return value;
}

let toastTimer;

/** "1 page", "3 pages". */
export const count = (n, one, many = `${one}s`) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

export const inLibraries = (n) => count(n, "library", "libraries");

export function toast(message, action = null) {
  const node = $("toast");
  const children = [el("span", "", message)];
  if (action) {
    const button = el("button", "toast-action", action.label);
    button.type = "button";
    button.addEventListener("click", () => {
      clearTimeout(toastTimer);
      node.hidden = true;
      Promise.resolve(action.onClick()).catch(report);
    });
    children.push(button);
  }
  node.replaceChildren(...children);
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.hidden = true, action ? 8000 : 2600);
}

export function report(error) {
  console.error(error);
  $("error-message").textContent = error.message;
  $("error-banner").hidden = false;
}
