// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// The browser profiles settings dialog.

import { decodeOpenSetting, decodeOpenTarget } from "../open-targets.js";
import { updateRenameDialogState } from "./category-dialogs.js";
import { apiRequest, handleForm, showDialog } from "./data.js";
import { el, toast } from "./dom.js";
import {
  loadBrowsers,
  populateOpenSettingSelect,
  populateOpenTargetSelect,
} from "./opening.js";
import { updateEditorOpenTargetState } from "./page-editor.js";
import { render } from "./render.js";
import { $, IS_MAC, IS_WINDOWS, PRESENCE_METHODS, state } from "./state.js";
import { updateWorkspaceOpenHelp } from "./workspace-dialogs.js";

let bpActiveBrowserId = "chrome";

let bpDraftRows = [];

export function applyBrowsersPayload(result) {
  const list = Array.isArray(result?.browsers) ? result.browsers : [];
  const configured = result?.configuredProfiles &&
      typeof result.configuredProfiles === "object" &&
      !Array.isArray(result.configuredProfiles)
    ? result.configuredProfiles
    : {};
  const configPath = typeof result?.configPath === "string"
    ? result.configPath
    : "";
  const exe = typeof result?.serviceExecutable === "string"
    ? result.serviceExecutable
    : "";
  const nextSnapshot = JSON.stringify({
    browsers: list,
    configuredProfiles: configured,
    configPath,
    serviceExecutable: exe,
  });
  const prevSnapshot = JSON.stringify({
    browsers: state.browsers,
    configuredProfiles: state.configuredProfiles,
    configPath: state.configPath,
    serviceExecutable: state.serviceExecutable,
  });
  const prevLoaded = state.browsersLoaded;
  state.browsersLoaded = true;
  state.configuredProfiles = configured;
  state.configPath = configPath;
  state.serviceExecutable = exe;
  if (nextSnapshot !== prevSnapshot || !prevLoaded) {
    state.browsers = list;
    if (state.data) render();
  }
  return list;
}

function configurableBrowserOptions() {
  const installed = state.browsers.filter((b) => b.id !== "safari");
  if (installed.length) {
    return installed.map((b) => ({ id: b.id, name: b.name }));
  }
  return [
    { id: "chrome", name: "Google Chrome" },
    { id: "edge", name: "Microsoft Edge" },
  ];
}

function defaultManageBrowserId(preferredId = null) {
  const options = configurableBrowserOptions();
  if (preferredId && options.some((o) => o.id === preferredId)) {
    return preferredId;
  }
  const denied = state.browsers.find(
    (b) => b.permissionDenied && options.some((o) => o.id === b.id),
  );
  return denied?.id || options[0]?.id || "chrome";
}

function nextDefaultProfileDir(existingRows) {
  const used = new Set(existingRows.map((r) => r.id.trim()));
  if (!used.has("Default")) return "Default";
  for (let i = 1; i <= 50; i++) {
    const candidate = `Profile ${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return "";
}

function renderBpRows() {
  const container = $("bp-rows");
  $("bp-rows-head").hidden = bpDraftRows.length === 0;
  if (!bpDraftRows.length) {
    const empty = el(
      "p",
      "field-note",
      'No manual profiles configured for this browser. Click "+ Add profile" or import Chrome\'s Local State file below.',
    );
    container.replaceChildren(empty);
    return;
  }
  container.replaceChildren(
    ...bpDraftRows.map((row, idx) => {
      const wrap = el("div", "bp-row");
      const nameInput = el("input");
      nameInput.type = "text";
      nameInput.maxLength = 120;
      nameInput.placeholder = idx === 0 ? "e.g. Personal" : "e.g. Work";
      nameInput.value = row.name;
      nameInput.setAttribute("aria-label", "Display name");
      nameInput.addEventListener("input", () => {
        bpDraftRows[idx].name = nameInput.value;
      });

      const idInput = el("input");
      idInput.type = "text";
      idInput.maxLength = 128;
      idInput.placeholder = idx === 0 ? "Default" : "Profile 1";
      idInput.value = row.id;
      idInput.autocomplete = "off";
      idInput.spellcheck = false;
      idInput.setAttribute("aria-label", "Profile directory");
      idInput.addEventListener("input", () => {
        bpDraftRows[idx].id = idInput.value;
      });

      const emailInput = el("input");
      emailInput.type = "text";
      emailInput.maxLength = 160;
      emailInput.placeholder = "you@example.com";
      emailInput.value = row.email || "";
      emailInput.autocomplete = "off";
      emailInput.spellcheck = false;
      emailInput.setAttribute("aria-label", "Email");
      emailInput.addEventListener("input", () => {
        bpDraftRows[idx].email = emailInput.value;
      });

      const rmBtn = el("button", "bp-remove", "×");
      rmBtn.type = "button";
      rmBtn.dataset.tip = "Remove profile";
      rmBtn.setAttribute("aria-label", "Remove profile");
      rmBtn.addEventListener("click", () => {
        bpDraftRows.splice(idx, 1);
        renderBpRows();
      });

      wrap.append(nameInput, idInput, emailInput, rmBtn);
      return wrap;
    }),
  );
}

function loadBpDraftForBrowser(browserId) {
  bpActiveBrowserId = browserId;
  const saved = Array.isArray(state.configuredProfiles?.[browserId])
    ? state.configuredProfiles[browserId]
    : [];
  if (saved.length) {
    bpDraftRows = saved.map((p) => ({
      name: p.name || "",
      id: p.id || "",
      email: p.email || "",
    }));
  } else {
    const discovered = state.browsers.find((b) => b.id === browserId);
    if (discovered?.profiles?.length) {
      bpDraftRows = discovered.profiles.map((p) => ({
        name: p.name || "",
        id: p.id || "",
        email: p.email || "",
      }));
    } else {
      bpDraftRows = [{ name: "Default", id: "Default", email: "" }];
    }
  }
  renderBpRows();
}

function syncBpAdvancedSection() {
  $("bp-config-path").textContent = state.configPath || "";
  $("bp-config-path-wrap").hidden = !state.configPath;
  const exe = state.serviceExecutable || "";
  $("bp-exe").textContent = exe;
  // Full Disk Access only gates profile discovery on macOS.
  $("bp-fda-wrap").hidden = !exe || !IS_MAC;
  $("bp-fda-status").hidden = true;
  $("bp-fda-status").textContent = "";
}

/** Replaces macOS-specific static copy with the current platform's wording. */
export function applyPlatformCopy() {
  $("vault-touchid-label").textContent = `Unlock with ${PRESENCE_METHODS}`;
  $("vu-quick-hint").textContent = `Approve with ${PRESENCE_METHODS}.`;
  if (IS_MAC) return;
  $("bp-desc").textContent =
    "Configure browser profiles in TabLibrary's local config file so pages can open in specific profiles that automatic discovery misses.";
  $("bp-advanced-label").textContent = "Config file";
  if (IS_WINDOWS) {
    const tip = $("bp-local-state-tip");
    const code = (text) => {
      const el = document.createElement("code");
      el.textContent = text;
      return el;
    };
    const strong = (text) => {
      const el = document.createElement("strong");
      el.textContent = text;
      return el;
    };
    tip.replaceChildren(
      "Tip: In Chrome, open ",
      code("chrome://version"),
      " and check ",
      strong("Profile Path"),
      " (the folder name at the end, e.g. ",
      code("Default"),
      " or ",
      code("Profile 1"),
      "), or click ",
      strong("Import from Local State…"),
      " and paste ",
      code("%LOCALAPPDATA%\\Google\\Chrome\\User Data\\Local State"),
      " into the file name box.",
    );
  }
}

function syncOpenTargetDialogsAfterRefresh() {
  if ($("workspace-dialog").open) {
    const selected = decodeOpenTarget($("ws-open-target").value);
    populateOpenTargetSelect($("ws-open-target"), selected);
    renderBrowserPermissionNote($("ws-open-target-note"));
    updateWorkspaceOpenHelp();
  }
  if ($("editor").open) {
    const selected = decodeOpenSetting($("page-open-target").value);
    populateOpenSettingSelect($("page-open-target"), selected);
    renderBrowserPermissionNote($("page-open-target-note"));
    updateEditorOpenTargetState();
  }
  if ($("rename-dialog").open) {
    const selected = decodeOpenSetting($("cat-open-target").value);
    populateOpenSettingSelect($("cat-open-target"), selected);
    renderBrowserPermissionNote($("cat-open-target-note"));
    updateRenameDialogState();
  }
}

export function renderBrowserPermissionNote(noteEl) {
  if (!noteEl) return;
  const denied = state.browsers.filter(
    (b) => b.permissionDenied && !b.profiles?.length,
  );
  if (!denied.length) {
    noteEl.hidden = true;
    noteEl.replaceChildren();
    return;
  }
  const names = denied.map((b) => b.name).join(" / ");
  const btn = el("button", "link-btn", "Configure profiles…");
  btn.type = "button";
  btn.addEventListener("click", () => openBrowserProfilesDialog(denied[0].id));
  noteEl.replaceChildren(
    document.createTextNode(
      `${names} profiles need setup. `,
    ),
    btn,
  );
  noteEl.hidden = false;
}

export function openBrowserProfilesDialog(browserId = null) {
  const options = configurableBrowserOptions();
  const select = $("bp-browser-select");
  select.replaceChildren(
    ...options.map((opt) => {
      const optionEl = el("option", "", opt.name);
      optionEl.value = opt.id;
      return optionEl;
    }),
  );
  $("bp-browser-wrap").hidden = options.length <= 1;
  const targetId = defaultManageBrowserId(browserId);
  select.value = targetId;
  $("bp-error").textContent = "";
  $("bp-advanced").open = false;
  syncBpAdvancedSection();
  loadBpDraftForBrowser(targetId);
  showDialog("browser-profiles-dialog");
}

/** Wires this feature's controls; called once at startup. */
export function initBrowserProfiles() {
  $("bp-browser-select").addEventListener("change", () => {
    $("bp-error").textContent = "";
    loadBpDraftForBrowser($("bp-browser-select").value);
  });

  $("bp-add-row").addEventListener("click", () => {
    const id = nextDefaultProfileDir(bpDraftRows);
    bpDraftRows.push({
      name: id || "",
      id,
      email: "",
    });
    renderBpRows();
    const rows = $("bp-rows").querySelectorAll("input");
    const lastRowFirstInput = rows[rows.length - 3];
    if (lastRowFirstInput) lastRowFirstInput.focus();
  });

  $("bp-import-btn").addEventListener("click", () => {
    $("bp-local-state-file").click();
  });

  $("bp-local-state-file").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    $("bp-error").textContent = "";
    try {
      const parsed = JSON.parse(await file.text());
      const cache = parsed?.profile?.info_cache;
      if (!cache || typeof cache !== "object" || Array.isArray(cache)) {
        throw new Error(
          "That file does not contain Chromium profile.info_cache metadata. Select Chrome or Edge's Local State file.",
        );
      }
      const imported = [];
      for (const [dirName, meta] of Object.entries(cache)) {
        if (
          dirName === "System Profile" ||
          dirName === "Guest Profile" ||
          !dirName ||
          dirName.startsWith("-") ||
          dirName.includes("..") ||
          dirName.includes("/") ||
          dirName.includes("\\") ||
          !meta ||
          typeof meta !== "object"
        ) {
          continue;
        }
        imported.push({
          id: dirName,
          name: typeof meta.name === "string" && meta.name.trim()
            ? meta.name.trim()
            : dirName,
          email: typeof meta.user_name === "string"
            ? meta.user_name.trim()
            : "",
        });
      }
      if (!imported.length) {
        throw new Error(
          "No user profiles were found in that Local State file.",
        );
      }
      imported.sort((a, b) => {
        if (a.id === "Default" && b.id !== "Default") return -1;
        if (b.id === "Default" && a.id !== "Default") return 1;
        return a.name.localeCompare(b.name, undefined, {
          sensitivity: "base",
        }) ||
          a.id.localeCompare(b.id);
      });
      bpDraftRows = imported;
      renderBpRows();
      toast(
        `Loaded ${imported.length} profile${
          imported.length === 1 ? "" : "s"
        } — click Save profiles to apply`,
      );
    } catch (error) {
      console.error(error);
      $("bp-error").textContent = error instanceof SyntaxError
        ? `Not valid JSON: ${error.message}`
        : error.message;
    }
  });

  $("bp-copy-config").addEventListener("click", async () => {
    if (!state.configPath) return;
    try {
      await navigator.clipboard.writeText(state.configPath);
      toast("Config path copied");
    } catch (error) {
      console.error(error);
      toast("Could not copy config path");
    }
  });

  $("bp-copy-exe").addEventListener("click", async () => {
    if (!state.serviceExecutable) return;
    try {
      await navigator.clipboard.writeText(state.serviceExecutable);
      toast("Executable path copied");
    } catch (error) {
      console.error(error);
      toast("Could not copy executable path");
    }
  });

  $("bp-refresh-browsers").addEventListener("click", async () => {
    const btn = $("bp-refresh-browsers");
    btn.disabled = true;
    try {
      const list = await loadBrowsers();
      syncBpAdvancedSection();
      syncOpenTargetDialogsAfterRefresh();
      const targetBrowser = list.find((b) => b.id === bpActiveBrowserId) ||
        list.find((b) => b.permissionDenied);
      if (
        !targetBrowser || !targetBrowser.permissionDenied ||
        targetBrowser.profiles?.length
      ) {
        loadBpDraftForBrowser(bpActiveBrowserId);
        toast("Browser profiles refreshed");
      } else {
        const status = $("bp-fda-status");
        status.textContent =
          "Still blocked by macOS — add profiles above instead, or restart the service after granting Full Disk Access.";
        status.hidden = false;
      }
    } finally {
      btn.disabled = false;
    }
  });

  handleForm(
    "browser-profiles-form",
    "browser-profiles-dialog",
    "bp-error",
    async () => {
      const browserId = bpActiveBrowserId;
      const existingSaved = Array.isArray(state.configuredProfiles?.[browserId])
        ? state.configuredProfiles[browserId]
        : [];
      const workspacesById = new Map(
        existingSaved
          .filter((p) => Array.isArray(p.workspaces) && p.workspaces.length)
          .map((p) => [p.id, p.workspaces]),
      );

      const profiles = [];
      for (const row of bpDraftRows) {
        const id = (row.id || "").trim();
        const name = (row.name || "").trim();
        const email = (row.email || "").trim();
        if (!id && !name && !email) continue;
        if (!id) {
          throw new Error(
            `Enter a Profile directory (e.g. Default or Profile 1) for "${
              name || email
            }".`,
          );
        }
        const existingWs = browserId === "edge" ? workspacesById.get(id) : null;
        profiles.push({
          id,
          name: name || id,
          ...(email ? { email } : {}),
          ...(existingWs ? { workspaces: existingWs } : {}),
        });
      }

      const result = await apiRequest("/api/browser-profiles", {
        method: "PUT",
        auth: true,
        body: { browserId, profiles },
        fallbackError: "Could not save browser profiles.",
      });
      applyBrowsersPayload(result);
      syncOpenTargetDialogsAfterRefresh();
      toast(
        profiles.length
          ? "Browser profiles saved"
          : "Manual browser profiles cleared",
      );
    },
  );
}
