// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { normalizeHttpsOrigin } from "./autofill.js";
import { VAULT_OPTIONAL_PERMISSIONS } from "./vault-bridge.js";

const $ = (id) => document.getElementById(id);

let activeTabUrl = "";
let activeHttpsOrigin = null;
let usingRecoveryKey = false;

function showStatus(message, { ok = false } = {}) {
  const node = $("status");
  node.textContent = message;
  node.classList.toggle("ok", ok);
  node.hidden = false;
}

function clearStatus() {
  const node = $("status");
  node.textContent = "";
  node.hidden = true;
}

async function send(message) {
  const reply = await chrome.runtime.sendMessage(message);
  if (!reply?.ok) throw new Error(reply?.error || "Action failed.");
  return reply;
}

function updatePortUi(port) {
  $("port-badge").textContent = `:${port}`;
  $("port-input").value = String(port);
}

function setPopupTab(tab) {
  const isVault = tab === "vault";
  $("view-library").setAttribute("aria-selected", String(!isVault));
  $("view-vault").setAttribute("aria-selected", String(isVault));
  $("library-panel").hidden = isVault;
  $("vault-panel").hidden = !isVault;
  clearStatus();
  if (isVault) {
    refreshVaultUi().catch((error) => showStatus(error.message));
  }
}

function showVaultSubView(id) {
  for (
    const viewId of [
      "vault-onboard",
      "vault-host-missing",
      "vault-pair-form",
      "vault-unlock-form",
      "vault-unlocked-view",
    ]
  ) {
    $(viewId).hidden = viewId !== id;
  }
}

async function renderUnlockedEntries() {
  const strip = $("vault-origin-strip");
  const list = $("vault-entries-list");
  if (!activeHttpsOrigin) {
    strip.className = "origin-strip blocked";
    strip.textContent = "✕ Non-HTTPS / restricted page — fill disabled";
    list.replaceChildren();
    $("vault-add-details").hidden = true;
    return;
  }
  strip.className = "origin-strip";
  strip.textContent = `✓ ${activeHttpsOrigin}`;
  $("vault-add-details").hidden = false;

  const res = await send({
    type: "VAULT_LIST_FOR_ORIGIN",
    originUrl: activeHttpsOrigin,
  });
  const entries = Array.isArray(res.entries) ? res.entries : [];
  if (!entries.length) {
    const empty = document.createElement("p");
    empty.className = "vault-note";
    empty.textContent = "No saved logins match this exact HTTPS origin yet.";
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(
    ...entries.map((entry) => {
      const card = document.createElement("div");
      card.className = "vault-entry";
      const meta = document.createElement("div");
      meta.className = "vault-entry-meta";
      const title = document.createElement("span");
      title.className = "vault-entry-title";
      title.textContent = entry.label;
      const user = document.createElement("span");
      user.className = "vault-entry-user";
      user.textContent = entry.username || entry.tenantHint || entry.kind;
      meta.append(title, user);
      const fillBtn = document.createElement("button");
      fillBtn.type = "button";
      fillBtn.className = "btn primary small";
      fillBtn.textContent = "Fill";
      fillBtn.addEventListener("click", async () => {
        clearStatus();
        try {
          const outcome = await send({
            type: "VAULT_FILL_ACTIVE_TAB",
            entryId: entry.id,
            expectedOrigin: activeHttpsOrigin,
          });
          const parts = [
            outcome.filledUsername ? "username" : "",
            outcome.filledPassword ? "password" : "",
          ].filter(Boolean).join(" & ");
          showStatus(`Filled ${parts} (not submitted).`, { ok: true });
        } catch (error) {
          showStatus(error.message);
        }
      });
      card.append(meta, fillBtn);
      return card;
    }),
  );
}

async function refreshVaultUi() {
  const status = await send({ type: "VAULT_STATUS" });
  const unlocked = Boolean(
    status.hostConnected && status.paired && status.broker &&
      status.broker.initialized && !status.broker.locked,
  );
  $("vault-lock-btn").hidden = !unlocked;

  if (!status.permissionsGranted) {
    showVaultSubView("vault-onboard");
    return;
  }
  if (!status.hostConnected) {
    $("vault-host-msg").textContent = status.hostError ||
      "Local vault native messaging host is not connected.";
    showVaultSubView("vault-host-missing");
    return;
  }
  if (!status.broker?.initialized) {
    $("vault-host-msg").textContent =
      "Local vault is not initialized yet. Run the command below to create it:";
    showVaultSubView("vault-host-missing");
    return;
  }
  if (!status.paired) {
    showVaultSubView("vault-pair-form");
    return;
  }
  if (status.broker.locked) {
    $("vault-totp-wrap").hidden = !status.broker.totpEnabled ||
      usingRecoveryKey;
    $("vault-pass-wrap").hidden = usingRecoveryKey;
    $("vault-recovery-wrap").hidden = !usingRecoveryKey;
    showVaultSubView("vault-unlock-form");
    return;
  }
  showVaultSubView("vault-unlocked-view");
  await renderUnlockedEntries();
}

async function init() {
  try {
    const info = await send({ type: "POPUP_GET_PORT" });
    updatePortUi(info.port);
    $("port-reset").hidden = info.port === info.defaultPort;
  } catch (error) {
    showStatus(error.message);
  }

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabUrl = tab?.url || tab?.pendingUrl || "";
    activeHttpsOrigin = normalizeHttpsOrigin(activeTabUrl);
    const openable = ["http:", "https:"].includes(new URL(activeTabUrl).protocol);
    $("save-current").disabled = !openable;
    if (!openable) {
      $("save-current").title = "Only HTTP(S) pages can be saved";
    }
  } catch {
    $("save-current").disabled = true;
  }
}

$("view-library").addEventListener("click", () => setPopupTab("library"));
$("view-vault").addEventListener("click", () => setPopupTab("vault"));

for (
  const [id, type] of [
    ["open-library", "POPUP_OPEN_LIBRARY"],
    ["import-open", "POPUP_IMPORT_OPEN"],
    ["save-current", "POPUP_SAVE_CURRENT"],
    ["export-json", "POPUP_EXPORT_JSON"],
  ]
) {
  $(id).addEventListener("click", async () => {
    try {
      await send({ type });
      globalThis.close();
    } catch (error) {
      showStatus(error.message);
    }
  });
}

$("port-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  clearStatus();
  try {
    const res = await send({
      type: "POPUP_SET_PORT",
      port: Number($("port-input").value),
    });
    updatePortUi(res.port);
    $("port-reset").hidden = res.port === res.defaultPort;
    $("settings").open = false;
  } catch (error) {
    showStatus(error.message);
  }
});

$("port-reset").addEventListener("click", async () => {
  clearStatus();
  try {
    const res = await send({ type: "POPUP_SET_PORT", port: null });
    updatePortUi(res.port);
    $("port-reset").hidden = true;
  } catch (error) {
    showStatus(error.message);
  }
});

$("vault-enable-btn").addEventListener("click", async () => {
  clearStatus();
  try {
    const granted = await chrome.permissions.request({
      permissions: VAULT_OPTIONAL_PERMISSIONS,
    });
    if (!granted) {
      showStatus("Permissions were not granted.");
      return;
    }
    await refreshVaultUi();
  } catch (error) {
    showStatus(error.message);
  }
});

$("vault-retry-btn").addEventListener("click", () => {
  clearStatus();
  refreshVaultUi().catch((error) => showStatus(error.message));
});

$("vault-pair-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  clearStatus();
  try {
    await send({
      type: "VAULT_PAIR",
      label: $("vault-pair-label").value.trim() || "Browser profile",
    });
    await refreshVaultUi();
  } catch (error) {
    showStatus(error.message);
  }
});

$("vault-toggle-recovery").addEventListener("click", () => {
  usingRecoveryKey = !usingRecoveryKey;
  $("vault-toggle-recovery").textContent = usingRecoveryKey
    ? "Use passphrase"
    : "Recovery key";
  refreshVaultUi().catch(() => {});
});

$("vault-unlock-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  clearStatus();
  try {
    if (usingRecoveryKey) {
      await send({
        type: "VAULT_UNLOCK",
        recoveryKey: $("vault-recovery").value,
      });
      $("vault-recovery").value = "";
    } else {
      await send({
        type: "VAULT_UNLOCK",
        passphrase: $("vault-passphrase").value,
        totpCode: $("vault-totp").value,
      });
      $("vault-passphrase").value = "";
      $("vault-totp").value = "";
    }
    await refreshVaultUi();
  } catch (error) {
    showStatus(error.message);
  }
});

$("vault-lock-btn").addEventListener("click", async () => {
  clearStatus();
  try {
    await send({ type: "VAULT_LOCK" });
    await refreshVaultUi();
    showStatus("Vault locked.", { ok: true });
  } catch (error) {
    showStatus(error.message);
  }
});

$("vault-gen-btn").addEventListener("click", async () => {
  clearStatus();
  try {
    const res = await send({ type: "VAULT_GENERATE" });
    const gen = res.generated;
    $("vault-add-pass").value = gen.value;
    $("vault-add-pass").type = "text";
    $("vault-gen-meta").textContent =
      `Generated ${gen.value.length} chars (${gen.entropyBits} bits, OS CSPRNG).`;
    $("vault-gen-meta").hidden = false;
  } catch (error) {
    showStatus(error.message);
  }
});

$("vault-add-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  clearStatus();
  if (!activeHttpsOrigin) {
    showStatus("Only https:// origins can be saved.");
    return;
  }
  try {
    await send({
      type: "VAULT_UPSERT_ENTRY",
      entry: {
        id: "",
        kind: "login",
        label: $("vault-add-label").value.trim(),
        username: $("vault-add-user").value.trim() || null,
        password: $("vault-add-pass").value || null,
        loginUrl: activeHttpsOrigin,
        approvedOrigins: [activeHttpsOrigin],
        createdAt: "",
        updatedAt: "",
      },
    });
    $("vault-add-label").value = "";
    $("vault-add-user").value = "";
    $("vault-add-pass").value = "";
    $("vault-add-pass").type = "password";
    $("vault-gen-meta").hidden = true;
    $("vault-add-details").open = false;
    await renderUnlockedEntries();
    showStatus("Saved login to Local Vault.", { ok: true });
  } catch (error) {
    showStatus(error.message);
  }
});

await init();
