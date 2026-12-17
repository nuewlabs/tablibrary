// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Offering to save or update a sign-in the user just typed on the page.

import { findMatchingLoginForCapture } from "../autofill.js";
import {
  captureBannerText,
  captureEntry,
  captureFromDetection,
} from "./model.js";
import { saveVaultEntry } from "./page.js";
import { $, state, vaultUnlocked } from "./state.js";
import { clearStatus, onClick, send, showStatus } from "./ui.js";
import { reloadEntries } from "./vault.js";

/** Clears the saved-login prompt; it also expires on its own after two minutes. */
export function dismissPendingCapture() {
  return send({ type: "VAULT_DISMISS_PENDING_CAPTURE" }).catch((error) =>
    console.warn("Could not clear the pending login capture:", error)
  );
}

/** Forgets the offered sign-in once it is saved, dismissed, or superseded. */
export async function clearCapture() {
  await dismissPendingCapture();
  state.capture.pending = null;
  state.capture.updateTarget = null;
}

export async function detectPageLoginContext() {
  const { tab, capture } = state;
  capture.detection = null;
  capture.pending = null;
  capture.updateTarget = null;
  if (!tab.httpsOrigin) return;
  try {
    const reply = await send({ type: "VAULT_DETECT_ACTIVE_TAB" });
    const found = captureFromDetection(reply, {
      httpsOrigin: tab.httpsOrigin,
      tabUrl: tab.url,
      tabTitle: tab.title,
    });
    capture.detection = found.detection;
    capture.pending = found.capture;
  } catch (error) {
    // Pages the extension cannot script, like the web store, have no detection.
    console.warn("Could not check this page for a login form:", error);
  }
}

/**
 * Matches the offered sign-in to a saved login: drops the offer when the
 * password is already saved, or targets that login for a password update.
 */
export async function resolveCaptureAgainstVault() {
  const capture = state.capture;
  capture.updateTarget = null;
  const pending = capture.pending;
  if (!pending?.password) return;
  const candidate = findMatchingLoginForCapture(
    state.vault.entries,
    pending.origin,
    pending.username,
    Boolean(pending.isPasswordChange),
  );
  if (!candidate) return;
  try {
    const res = await send({
      type: "VAULT_GET_ENTRY_SECRET",
      entryId: candidate.id,
    });
    if ((res.entry?.password || "") === pending.password) {
      await clearCapture();
      return;
    }
    capture.updateTarget = res.entry || null;
  } catch (error) {
    console.warn("Could not compare the sign-in with the saved login:", error);
  }
}

export function renderCaptureBanner() {
  const { pending, updateTarget } = state.capture;
  const banner = $("capture-banner");
  banner.hidden = !(vaultUnlocked() && pending);
  if (banner.hidden) return;
  const text = captureBannerText(pending, updateTarget);
  banner.classList.toggle("new", !updateTarget);
  $("capture-title").textContent = text.title;
  $("capture-sub").textContent = text.subtitle;
  $("capture-save").textContent = text.action;
}

async function saveCapture() {
  const capture = state.capture;
  if (!capture.pending || state.busy.save) return;
  state.busy.save = true;
  clearStatus();
  try {
    const target = capture.updateTarget;
    const changes = captureEntry(capture.pending, {
      target,
      newId: capture.draftId ??= crypto.randomUUID(),
    });
    if (target) await send({ type: "VAULT_UPSERT_ENTRY", entry: changes });
    else await saveVaultEntry(changes, { linkToPage: true });
    await clearCapture();
    capture.draftId = null;
    await reloadEntries();
    showStatus(target ? "Password updated." : "Login saved.", { ok: true });
  } catch (error) {
    showStatus(error.message);
  } finally {
    state.busy.save = false;
  }
}

export function initCapture() {
  onClick("capture-save", saveCapture);
  onClick("capture-dismiss", async () => {
    await clearCapture();
    renderCaptureBanner();
  });
}
