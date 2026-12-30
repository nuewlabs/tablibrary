// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Popup state shared by the feature modules, and the element lookup.

export const $ = (id) => document.getElementById(id);

/** The OS approval prompt the local vault host shows. */
export const PRESENCE_NAME = /Win/i.test(
    navigator.platform || navigator.userAgent || "",
  )
  ? "Windows Hello"
  : "Touch ID";

/**
 * Vault data as the background worker returns it.
 * @typedef {Record<string, any>} Reply
 */

export const state = {
  /** The active tab the popup opened on. */
  tab: {
    url: "",
    title: "",
    httpsOrigin: /** @type {string | null} */ (null),
    isWebPage: false,
  },
  /** The vault status reply, its `vaultStage`, and the decrypted entry list. */
  vault: {
    status: /** @type {Reply | null} */ (null),
    stage: "unavailable",
    entries: /** @type {Reply[]} */ ([]),
  },
  /** The key that fills a login, as set in the browser; empty when unset. */
  fillShortcut: "",
  /** The saved TabLibrary page for the tab; `known` is false if lookup failed. */
  page: { context: /** @type {Reply | null} */ (null), known: false },
  /** A login form on the page and a sign-in to offer saving. */
  capture: {
    detection: /** @type {Reply | null} */ (null),
    pending: /** @type {Reply | null} */ (null),
    updateTarget: /** @type {Reply | null} */ (null),
    draftId: /** @type {string | null} */ (null),
  },
  unlock: { usingRecoveryKey: false, preferPassphrase: false, inFlight: false },
  /** The open note editor's page and the notes it started from. */
  noteDraft: /** @type {Reply | null} */ (null),
  loginDraftId: /** @type {string | null} */ (null),
  secure: {
    entry: /** @type {Reply | null} */ (null),
    text: "",
    draftId: /** @type {string | null} */ (null),
  },
  /** Guards against double submits while a save is running. */
  busy: { note: false, save: false },
};

export function vaultUnlocked() {
  return state.vault.stage === "unlocked";
}

export function vaultReady() {
  return ["locked", "unlocked"].includes(state.vault.stage);
}
