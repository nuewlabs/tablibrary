// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

const $ = (id) => document.getElementById(id);

function showError(message) {
  const node = $("status");
  node.textContent = message;
  node.hidden = false;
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

async function init() {
  try {
    const info = await send({ type: "POPUP_GET_PORT" });
    updatePortUi(info.port);
    $("port-reset").hidden = info.port === info.defaultPort;
  } catch (error) {
    showError(error.message);
  }

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const raw = tab?.url || tab?.pendingUrl || "";
    const openable = ["http:", "https:"].includes(new URL(raw).protocol);
    $("save-current").disabled = !openable;
    if (!openable) {
      $("save-current").title = "Only HTTP(S) pages can be saved";
    }
  } catch {
    $("save-current").disabled = true;
  }
}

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
      showError(error.message);
    }
  });
}

$("port-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("status").hidden = true;
  try {
    const res = await send({
      type: "POPUP_SET_PORT",
      port: Number($("port-input").value),
    });
    updatePortUi(res.port);
    $("port-reset").hidden = res.port === res.defaultPort;
    $("settings").open = false;
  } catch (error) {
    showError(error.message);
  }
});

$("port-reset").addEventListener("click", async () => {
  $("status").hidden = true;
  try {
    const res = await send({ type: "POPUP_SET_PORT", port: null });
    updatePortUi(res.port);
    $("port-reset").hidden = true;
  } catch (error) {
    showError(error.message);
  }
});

await init();
