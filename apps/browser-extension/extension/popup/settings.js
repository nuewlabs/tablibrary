// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// The settings view: login monitoring and the TabLibrary port.

import { VAULT_AUTO_MONITOR_ORIGINS } from "../vault-bridge.js";
import { $ } from "./state.js";
import { clearStatus, onClick, send, showStatus } from "./ui.js";

function updatePortUi(port, defaultPort) {
  $("port-input").value = String(port);
  $("port-reset").hidden = port === defaultPort;
}

export async function loadPortSetting() {
  try {
    const info = await send({ type: "POPUP_GET_PORT" });
    updatePortUi(info.port, info.defaultPort);
  } catch (error) {
    console.warn("Could not read the TabLibrary port setting:", error);
  }
}

async function setPort(port) {
  const res = await send({ type: "POPUP_SET_PORT", port });
  updatePortUi(res.port, res.defaultPort);
  return res;
}

export function initSettings() {
  $("automonitor-toggle").addEventListener("change", async (event) => {
    clearStatus();
    const wantEnabled = event.target.checked;
    try {
      if (wantEnabled) {
        const granted = await chrome.permissions.request({
          permissions: ["scripting"],
          origins: VAULT_AUTO_MONITOR_ORIGINS,
        });
        if (!granted) {
          event.target.checked = false;
          showStatus("Site access was not granted.");
          return;
        }
      }
      await send({ type: "VAULT_SET_AUTO_MONITOR", enabled: wantEnabled });
      if (!wantEnabled) {
        await chrome.permissions.remove?.({
          origins: VAULT_AUTO_MONITOR_ORIGINS,
        }).catch((error) =>
          console.warn("Could not remove the login monitor permission:", error)
        );
      }
    } catch (error) {
      event.target.checked = !wantEnabled;
      showStatus(error.message);
    }
  });

  $("port-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    clearStatus();
    try {
      const res = await setPort(Number($("port-input").value));
      showStatus(`Port set to ${res.port}.`, { ok: true });
    } catch (error) {
      showStatus(error.message);
    }
  });
  onClick("port-reset", async () => {
    clearStatus();
    try {
      await setPort(null);
    } catch (error) {
      showStatus(error.message);
    }
  });
}
