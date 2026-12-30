// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Unlocking the vault with the OS prompt, passphrase and code, or recovery key.

import {
  lockedSummary,
  totpDigits,
  unlockOptions,
  unlockRequest,
} from "./model.js";
import { $, PRESENCE_NAME, state } from "./state.js";
import { clearStatus, onClick, send, showStatus } from "./ui.js";
import { refresh } from "./vault.js";

export function renderLocked() {
  const broker = state.vault.status.broker;
  const { usingRecoveryKey } = state.unlock;
  $("locked-sum").textContent = lockedSummary({
    hasCapture: Boolean(state.capture.pending),
    pageContext: state.page.context,
    isWebPage: state.tab.isWebPage,
  });
  const options = unlockOptions(broker, state.unlock);
  $("quick-unlock-box").hidden = !options.quick;
  $("unlock-form").hidden = options.quick;
  $("unlock-pass").hidden = usingRecoveryKey;
  $("unlock-recovery").hidden = !usingRecoveryKey;
  $("unlock-totp").hidden = !options.totp;
  $("unlock-hint").hidden = !options.presenceHint;
  $("toggle-recovery").textContent = usingRecoveryKey
    ? "Use master passphrase"
    : "Use offline recovery key";
}

async function unlockWith(fields, { presence = false } = {}) {
  if (state.unlock.inFlight) return;
  state.unlock.inFlight = true;
  clearStatus();
  // The OS approval sheet can close the popup; the broker request keeps running in
  // the service worker, so reopening shows the vault unlocked.
  if (presence) showStatus(`Approve with ${PRESENCE_NAME}…`, { ok: true });
  try {
    await send({ type: "VAULT_UNLOCK", ...fields });
    $("unlock-pass").value = "";
    $("unlock-totp").value = "";
    $("unlock-recovery").value = "";
    clearStatus();
    await refresh();
  } catch (error) {
    showStatus(error.message);
  } finally {
    state.unlock.inFlight = false;
  }
}

/** Starts the OS prompt, or shows the passphrase form when that is the way in. */
export function startUnlock() {
  $("locked-sec").hidden = false;
  renderLocked();
  if (!$("quick-unlock-box").hidden) {
    unlockWith({ quickUnlock: true }, { presence: true });
    return;
  }
  $(state.unlock.usingRecoveryKey ? "unlock-recovery" : "unlock-pass").focus();
}

export function initUnlock() {
  $("quick-unlock-label").textContent = `Unlock with ${PRESENCE_NAME}`;
  $("unlock-hint").textContent =
    `Leave the code empty to approve with ${PRESENCE_NAME}.`;

  onClick(
    "quick-unlock-btn",
    () => unlockWith({ quickUnlock: true }, { presence: true }),
  );
  onClick("use-passphrase", () => {
    state.unlock.preferPassphrase = true;
    renderLocked();
    $("unlock-pass").focus();
  });
  onClick("toggle-recovery", () => {
    state.unlock.usingRecoveryKey = !state.unlock.usingRecoveryKey;
    renderLocked();
    $(state.unlock.usingRecoveryKey ? "unlock-recovery" : "unlock-pass")
      .focus();
  });
  $("unlock-totp").addEventListener("input", () => {
    const input = $("unlock-totp");
    const digits = totpDigits(input.value);
    if (input.value !== digits) input.value = digits;
    if (digits.length === 6 && $("unlock-pass").value) {
      $("unlock-form").requestSubmit();
    }
  });
  $("unlock-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const request = unlockRequest({
      usingRecoveryKey: state.unlock.usingRecoveryKey,
      recoveryKey: $("unlock-recovery").value,
      passphrase: $("unlock-pass").value,
      totpCode: $("unlock-totp").value,
    }, state.vault.status?.broker);
    if (request.focus) $(request.focus).focus();
    else unlockWith(request.fields, { presence: request.presence });
  });
}
