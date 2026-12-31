// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Connecting an AI app: what to copy, and where to paste it. TabLibrary never
// edits another app's files.

import { apiRequest, showDialog } from "./data.js";
import { el } from "./dom.js";
import { confirmOnButton } from "./organize.js";
import { $, IS_WINDOWS } from "./state.js";

const POLL_MS = 3000;

const HAS_SERVERS =
  "If the file already has other servers, add only the “tablibrary” part.";

/** `command` apps are set up by one command instead of a settings file. */
const APPS = [
  {
    id: "claude-desktop",
    name: "Claude Desktop",
    steps: [
      "In Claude, open Settings, then Developer, and choose Edit Config.",
      "Open claude_desktop_config.json in a text editor, paste the setup, and save.",
      HAS_SERVERS,
      IS_WINDOWS
        ? "Quit Claude and open it again. Closing its window is not enough: right-click the Claude icon in the system tray, near the clock, and choose Quit."
        : "Quit Claude with ⌘Q and open it again. Closing its window is not enough.",
    ],
    // On Windows the folder depends on how Claude was installed; Edit Config
    // opens the right one.
    file: IS_WINDOWS
      ? null
      : "~/Library/Application Support/Claude/claude_desktop_config.json",
  },
  {
    id: "claude-code",
    name: "Claude Code",
    command: true,
    steps: [
      "Paste this command into the terminal where you use Claude Code, and run it.",
      "Start a new Claude Code session.",
    ],
  },
  {
    id: "cursor",
    name: "Cursor",
    steps: [
      "Open the settings file below in a text editor. Create it if it is not there.",
      "Paste the setup and save.",
      HAS_SERVERS,
      "In Cursor’s settings, check that “tablibrary” is on under MCP.",
    ],
    file: IS_WINDOWS
      ? "%USERPROFILE%\\.cursor\\mcp.json"
      : "~/.cursor/mcp.json",
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    steps: [
      "Open the settings file below in a text editor. Create it if it is not there.",
      "Paste the setup and save.",
      HAS_SERVERS,
      "Start Gemini CLI again.",
    ],
    file: IS_WINDOWS
      ? "%USERPROFILE%\\.gemini\\settings.json"
      : "~/.gemini/settings.json",
  },
  {
    id: "antigravity",
    name: "Antigravity",
    steps: [
      "Open the settings file below in a text editor. Create it if it is not there.",
      "Paste the setup and save.",
      HAS_SERVERS,
      "In Antigravity, check the connection under Additional Options (…), MCP Servers.",
    ],
    file: IS_WINDOWS
      ? "%USERPROFILE%\\.gemini\\config\\mcp_config.json"
      : "~/.gemini/config/mcp_config.json",
  },
  {
    id: "other",
    name: "Another app",
    steps: [
      "In the app’s settings, look for MCP servers and add a local (stdio) server.",
      "Paste the setup, or enter its command and arguments.",
    ],
  },
];

let setup = null;
let pollTimer = 0;

/** "Claude Desktop connected today at 14:05", or null when none has. */
export function describeClient(client) {
  if (!client) return null;
  const at = new Date(client.connectedAt);
  const time = at.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
  const day = at.toDateString() === new Date().toDateString()
    ? "today"
    : `on ${at.toLocaleDateString()}`;
  return `${client.name || "An AI app"} last connected ${day} at ${time}`;
}

function renderApp() {
  const app = APPS.find((item) => item.id === $("connect-ai-app").value);
  $("connect-ai-steps").replaceChildren(
    ...app.steps.map((step) => el("li", "", step)),
  );
  $("connect-ai-file").hidden = !app.file;
  $("connect-ai-file").textContent = app.file || "";
  $("connect-ai-setup").textContent = app.command
    ? setup.claudeCodeCommand
    : setup.config;
  $("connect-ai-copy").textContent = app.command
    ? "Copy command"
    : "Copy setup";
  delete $("connect-ai-copy").dataset.label;
}

function renderClient(client) {
  const text = describeClient(client);
  $("connect-ai-status").textContent = text
    ? `✓ ${text}.`
    : "No AI app has connected yet.";
}

function poll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    if (!$("connect-ai-dialog").open) return;
    try {
      renderClient((await fetchSetup()).client);
    } catch (error) {
      console.error(error);
    }
    poll();
  }, POLL_MS);
}

const fetchSetup = () =>
  apiRequest("/api/organize/setup", {
    fallbackError: "Unable to prepare the setup.",
  });

export async function openConnectAiDialog() {
  setup = await fetchSetup();
  $("connect-ai-error").textContent = "";
  renderApp();
  renderClient(setup.client);
  showDialog("connect-ai-dialog");
  poll();
}

/** Wires this feature's controls; called once at startup. */
export function initConnectAi() {
  $("connect-ai-app").replaceChildren(...APPS.map((app) => {
    const option = el("option", "", app.name);
    option.value = app.id;
    return option;
  }));
  $("connect-ai-app").addEventListener("change", renderApp);
  $("connect-ai-copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("connect-ai-setup").textContent);
      confirmOnButton($("connect-ai-copy"), "Copied");
    } catch (error) {
      console.error(error);
      $("connect-ai-error").textContent =
        "Copying was blocked. Select the text and copy it instead.";
    }
  });
  $("connect-ai-dialog").addEventListener(
    "close",
    () => clearTimeout(pollTimer),
  );
}
