// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Status line, messaging, icons, and view switching shared by the popup.

import { $, state } from "./state.js";

export function showStatus(message, { ok = false } = {}) {
  const node = $("status");
  node.textContent = message;
  node.classList.toggle("ok", ok);
  node.hidden = false;
}

export function clearStatus() {
  $("status").hidden = true;
  $("status").textContent = "";
}

/** Sends a message to the background worker and returns its successful reply. */
export async function send(message) {
  const reply = await chrome.runtime.sendMessage(message);
  if (!reply?.ok) throw new Error(reply?.error || "Action failed.");
  return reply;
}

export function onClick(id, handler) {
  $(id).addEventListener("click", handler);
}

export function icon(name) {
  const svg = $("icon-defs").content.querySelector(`[data-name="${name}"]`);
  return svg.cloneNode(true);
}

export function fillIcons(root = document) {
  for (const node of root.querySelectorAll("[data-icon]")) {
    if (!node.querySelector("svg")) node.append(icon(node.dataset.icon));
  }
}

export function iconButton(name, label, handler) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "icon-btn";
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.append(icon(name));
  btn.addEventListener("click", handler);
  return btn;
}

export function setPasswordVisible(input, toggle, visible) {
  input.type = visible ? "text" : "password";
  toggle.querySelector(".eye-open").hidden = visible;
  toggle.querySelector(".eye-off").hidden = !visible;
  const label = visible ? "Hide password" : "Show password";
  toggle.title = label;
  toggle.setAttribute("aria-label", label);
}

export async function copyText(text, label) {
  await navigator.clipboard.writeText(text);
  showStatus(`Copied ${label}.`, { ok: true });
}

/** Copies a vault secret through the native host, which clears the
 * clipboard after the configured delay unless something else was copied. */
export async function copySecret(request, label) {
  const res = await send({ type: "VAULT_COPY_SECRET", ...request });
  showStatus(`Copied ${label} · clears in ${res.clearAfterSeconds}s.`, {
    ok: true,
  });
}

export function armDelete(btn) {
  btn.dataset.armed = "";
  btn.textContent = "Delete";
}

/** Returns true on the second click so a single click never deletes. */
export function confirmDelete(btn) {
  if (btn.dataset.armed === "1") return true;
  btn.dataset.armed = "1";
  btn.textContent = "Confirm delete";
  return false;
}

/** Shows one view and drops drafts and decrypted text from the views it hides. */
export function showView(view, { title = "", ctx = "" } = {}) {
  const isMain = view === "main";
  $("main-head").hidden = !isMain;
  $("sub-head").hidden = isMain;
  $("sub-title").textContent = title;
  $("sub-ctx").textContent = ctx;
  $("main-view").hidden = !isMain;
  $("notes-form").hidden = view !== "notes";
  $("login-form").hidden = view !== "login";
  $("secure-view").hidden = view !== "secure";
  $("settings-view").hidden = view !== "settings";
  if (view !== "notes") {
    state.noteDraft = null;
    $("notes-editor").value = "";
  }
  if (view !== "secure") {
    state.secure.entry = null;
    state.secure.text = "";
    $("secure-read").textContent = "";
    $("secure-edit").value = "";
  }
  clearStatus();
}
