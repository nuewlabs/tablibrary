// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Opening pages in chosen browsers and profiles, directly or through the extension.

import {
  encodeOpenSetting,
  encodeOpenTarget,
  formatOpenTarget,
  formatOpenTargetShort,
  groupTabsByResolvedTarget,
  INHERIT_TARGET_VALUE,
  isOpenTargetAvailable,
  normalizeOpenSetting,
  normalizeOpenTarget,
  resolveEffectiveOpenTarget,
  sameOpenTarget,
  SYSTEM_TARGET_VALUE,
  targetKey,
} from "../open-targets.js";
import { applyBrowsersPayload } from "./browser-profiles.js";
import { isPinnedTab } from "./categories.js";
import { apiRequest, handleForm, showDialog } from "./data.js";
import { el, host, report, toast } from "./dom.js";
import { iconSvg } from "./icons.js";
import { prepareImport } from "./import.js";
import { focusOpenTab } from "./page-pane.js";
import { activeScopeSummary } from "./palette.js";
import { $, state } from "./state.js";
import { currentWorkspace, workspaceById } from "./workspaces.js";

export const EXTENSION_KEY = "tab-library-extension-id";

const DEFAULT_EXTENSION_ID = "knamkfagnbeolkffeiphkomdbkncoebe";

export const MAX_OPEN_TABS = 50;

export async function sendExtensionMessage(id, payload) {
  if (!/^[a-p]{32}$/.test(id)) {
    throw new Error(
      "Paste the 32-letter extension ID from chrome://extensions.",
    );
  }
  if (!globalThis.chrome?.runtime?.sendMessage) {
    throw new Error(
      "Open this page in Chrome/Edge with the TabLibrary extension installed, or import an exported JSON file instead.",
    );
  }
  const response = await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () =>
        reject(
          new Error("Browser did not respond. Reload the extension and retry."),
        ),
      10000,
    );
    chrome.runtime.sendMessage(id, payload, (reply) => {
      clearTimeout(timeout);
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else resolve(reply);
    });
  });
  if (!response?.ok) {
    throw new Error(response?.error || "The extension returned an error.");
  }
  return response;
}

export async function requestChromeTabs(id) {
  const response = await sendExtensionMessage(id, {
    type: "TAB_LIBRARY_SNAPSHOT",
  });
  return response.snapshot;
}

function appendBrowserTargetOptions(nodes, knownValues) {
  for (const browser of state.browsers) {
    const group = el("optgroup");
    group.label = browser.name;
    if (!browser.profiles?.length) {
      const val = encodeOpenTarget({ browserId: browser.id });
      const opt = el("option", "", browser.name);
      opt.value = val;
      knownValues.add(val);
      group.append(opt);
    } else {
      for (const profile of browser.profiles) {
        const pVal = encodeOpenTarget({
          browserId: browser.id,
          profileId: profile.id,
        });
        const pLabel = profile.email
          ? `${profile.name} (${profile.email})`
          : profile.name;
        const pOpt = el("option", "", pLabel);
        pOpt.value = pVal;
        knownValues.add(pVal);
        group.append(pOpt);

        for (const ws of profile.workspaces || []) {
          const wVal = encodeOpenTarget({
            browserId: browser.id,
            profileId: profile.id,
            workspaceId: ws.id,
          });
          const wOpt = el(
            "option",
            "",
            `${profile.name} › ${ws.name} (workspace)`,
          );
          wOpt.value = wVal;
          knownValues.add(wVal);
          group.append(wOpt);
        }
      }
    }
    nodes.push(group);
  }
}

export function populateOpenTargetSelect(
  select,
  currentTarget,
  {
    defaultLabel = "System default",
    defaultValue = "",
    extraLeadingOption = null,
    placeholderOption = null,
  } = {},
) {
  const normalized = normalizeOpenTarget(currentTarget);
  const selectedVal = normalized ? encodeOpenTarget(normalized) : defaultValue;
  const nodes = [];
  const knownValues = new Set();

  if (placeholderOption) {
    const ph = el("option", "", placeholderOption.label);
    ph.value = placeholderOption.value;
    knownValues.add(ph.value);
    nodes.push(ph);
  }
  if (extraLeadingOption) {
    const lead = el("option", "", extraLeadingOption.label);
    lead.value = extraLeadingOption.value;
    knownValues.add(lead.value);
    nodes.push(lead);
  }
  const defaultOpt = el("option", "", defaultLabel);
  defaultOpt.value = defaultValue;
  knownValues.add(defaultValue);
  nodes.push(defaultOpt);

  appendBrowserTargetOptions(nodes, knownValues);

  if (normalized && !knownValues.has(selectedVal)) {
    const fallbackOpt = el(
      "option",
      "",
      `${formatOpenTarget(normalized, state.browsers)} (not found)`,
    );
    fallbackOpt.value = selectedVal;
    nodes.push(fallbackOpt);
  }

  select.replaceChildren(...nodes);
  select.value = selectedVal;
}

export function populateOpenSettingSelect(
  select,
  currentSetting,
  { inheritLabel = "Inherit" } = {},
) {
  const norm = normalizeOpenSetting(currentSetting);
  const selectedVal = encodeOpenSetting(norm);
  const nodes = [];
  const knownValues = new Set([INHERIT_TARGET_VALUE, SYSTEM_TARGET_VALUE]);

  const inheritOpt = el("option", "", inheritLabel);
  inheritOpt.value = INHERIT_TARGET_VALUE;
  nodes.push(inheritOpt);

  const systemOpt = el("option", "", "System default");
  systemOpt.value = SYSTEM_TARGET_VALUE;
  nodes.push(systemOpt);

  appendBrowserTargetOptions(nodes, knownValues);

  if (
    norm !== null &&
    norm !== SYSTEM_TARGET_VALUE &&
    !knownValues.has(selectedVal)
  ) {
    const fallbackOpt = el(
      "option",
      "",
      `${formatOpenTarget(norm, state.browsers)} (not found)`,
    );
    fallbackOpt.value = selectedVal;
    nodes.splice(0, 0, fallbackOpt);
  }

  select.replaceChildren(...nodes);
  select.value = selectedVal;
}

function runTargetedOpen(urls, target, { newWindow = false, label = "" } = {}) {
  openUrlsViaServer(urls, {
    newWindow,
    target,
    targetLabel: label || formatOpenTarget(target, state.browsers),
  }).catch((error) => {
    console.error(error);
    toast(error.message || "Could not open page in target browser");
  });
}

export function buildOpenInMenuItems(
  urls,
  defaultTarget = null,
  {
    heading = "Open once in",
    onBack = null,
    onPick = null,
    showSaved = false,
    showWindowToggle = false,
    savedGroupsOption = null,
  } = {},
) {
  const normDefault = normalizeOpenTarget(defaultTarget);
  const pick = (target, label = "") => () => {
    if (onPick) {
      onPick(target);
      return;
    }
    if (!target) {
      runTargetedOpen(urls, null, {
        newWindow: false,
        label: label || "System default",
      });
    } else {
      runTargetedOpen(urls, target, {
        newWindow: false,
        label: label || formatOpenTarget(target, state.browsers),
      });
    }
  };
  const items = [{ subHead: heading, onBack }];
  if (showWindowToggle) {
    items.push({ windowToggle: true });
  }
  if (
    showSaved &&
    normDefault &&
    !isOpenTargetAvailable(normDefault, state.browsers, state.browsersLoaded)
  ) {
    items.push({
      subWarn: `Saved profile “${
        formatOpenTargetShort(normDefault, state.browsers)
      }” isn't available.`,
    });
  }
  if (savedGroupsOption?.groups?.length) {
    const { groups, onSelect } = savedGroupsOption;
    const summary = groups.length === 1
      ? formatOpenTargetShort(groups[0].target, state.browsers)
      : groups.map((g) =>
        `${g.tabs.length} ${formatOpenTargetShort(g.target, state.browsers)}`
      ).join(" · ");
    items.push({
      label: "Saved profiles",
      detail: summary,
      dot: groups.length === 1 ? groups[0].target : undefined,
      glyph: groups.length > 1 ? iconSvg("layers") : undefined,
      active: true,
      savedBadge: true,
      action: () => onSelect(),
    });
    items.push("sep");
  }
  const sysSaved = showSaved && !normDefault;
  items.push({
    label: "System default",
    detail: "Default OS browser",
    dot: null,
    active: sysSaved,
    savedBadge: sysSaved,
    action: pick(null, "System default"),
  });
  for (const browser of state.browsers) {
    items.push({ heading: browser.name });
    if (!browser.profiles?.length) {
      const target = { browserId: browser.id };
      const saved = showSaved && sameOpenTarget(normDefault, target);
      items.push({
        label: browser.name,
        dot: target,
        active: saved,
        savedBadge: saved,
        action: pick(target),
      });
      continue;
    }
    for (const profile of browser.profiles) {
      const pTarget = { browserId: browser.id, profileId: profile.id };
      const pSaved = showSaved && sameOpenTarget(normDefault, pTarget);
      items.push({
        label: profile.name,
        detail: profile.email || "",
        dot: pTarget,
        active: pSaved,
        savedBadge: pSaved,
        action: pick(pTarget),
      });
      for (const ws of profile.workspaces || []) {
        const wTarget = {
          browserId: browser.id,
          profileId: profile.id,
          workspaceId: ws.id,
        };
        const wSaved = showSaved && sameOpenTarget(normDefault, wTarget);
        items.push({
          label: ws.name,
          detail: `${profile.name} workspace`,
          dot: wTarget,
          workspace: true,
          active: wSaved,
          savedBadge: wSaved,
          action: pick(wTarget),
        });
      }
    }
  }
  return items;
}

export async function loadBrowsers() {
  try {
    const result = await apiRequest("/api/browsers", {
      fallbackError: "",
    });
    return applyBrowsersPayload(result);
  } catch (error) {
    console.error("Browser discovery failed:", error);
    return state.browsers;
  }
}

export async function openUrlsViaServer(
  urls,
  { newWindow = false, silent = false, target = null, targetLabel = "" } = {},
) {
  if (!state.token) {
    throw new Error("Missing local session token.");
  }
  const normalizedTarget = normalizeOpenTarget(target);
  const response = await fetch("/api/open", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Library-Token": state.token,
    },
    body: JSON.stringify({
      urls,
      newWindow,
      ...(normalizedTarget ? { target: normalizedTarget } : {}),
    }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(payload?.error || `HTTP ${response.status}`);
  }
  const count = Number(payload?.opened) || urls.length;
  const openedInNewWindow = Boolean(payload?.newWindow);
  if (!silent) {
    const destSuffix = targetLabel
      ? ` in ${targetLabel}`
      : openedInNewWindow
      ? " in a new window"
      : "";
    toast(`Opened ${count} ${count === 1 ? "page" : "pages"}${destSuffix}`);
  }
  return { opened: count, newWindow: openedInNewWindow };
}

/**
 * Opens one page. Without an explicit destination, an already open tab for the
 * page is focused instead of opening another.
 */
export async function openSingleTab(tab, explicitTarget = undefined) {
  const target = explicitTarget !== undefined
    ? normalizeOpenTarget(explicitTarget)
    : resolveEffectiveOpenTarget(
      tab,
      workspaceById(tab.workspaceId),
      state.browsers,
      state.browsersLoaded,
    );
  if (!target) {
    if (
      !globalThis.chrome?.runtime?.sendMessage ||
      explicitTarget !== undefined ||
      !/^https?:/i.test(tab.url)
    ) {
      globalThis.open(tab.url, "_blank", "noopener,noreferrer");
    } else if (await focusOpenTab(tab.url)) {
      toast("Switched to the open page");
    } else {
      try {
        await openUrlsViaServer([tab.url], { silent: true });
      } catch (error) {
        toast(error.message);
      }
    }
    return;
  }
  runTargetedOpen([tab.url], target, {
    newWindow: false,
    label: formatOpenTarget(target, state.browsers),
  });
}

export async function openBackgroundTab(tab) {
  await sendExtensionMessage(savedExtensionId(), {
    type: "TAB_LIBRARY_OPEN_SET",
    title: tab.title || tab.url || "TabLibrary",
    urls: [tab.url],
    newWindow: false,
    group: false,
    active: false,
  });
  toast("Opened page in a background tab");
}

export function savedExtensionId() {
  try {
    return localStorage.getItem(EXTENSION_KEY) || DEFAULT_EXTENSION_ID;
  } catch (error) {
    console.error(error);
    return DEFAULT_EXTENSION_ID;
  }
}

async function dispatchOpenSet({ title, urls, newWindow, group }) {
  const id = savedExtensionId();
  const response = await sendExtensionMessage(id, {
    type: "TAB_LIBRARY_OPEN_SET",
    title,
    urls,
    newWindow,
    group,
  });
  if (group && response.grouped === false) {
    toast(
      `Opened ${response.opened} ${
        response.opened === 1 ? "page" : "pages"
      } in a new window (tab grouping unavailable)`,
    );
  } else if (group && response.grouped) {
    toast(
      `Opened ${response.opened} ${
        response.opened === 1 ? "page" : "pages"
      } in a new tab group`,
    );
  } else {
    toast(
      `Opened ${response.opened} ${response.opened === 1 ? "page" : "pages"}`,
    );
  }
}

async function executeOpenGroups({
  title,
  groups,
  wantGrouped = true,
  isOneTimeOverride = false,
  totalBeforeCap = 0,
}) {
  const capSuffix = totalBeforeCap > MAX_OPEN_TABS
    ? ` (first ${MAX_OPEN_TABS} of ${totalBeforeCap})`
    : "";
  if (groups.length === 1) {
    const only = groups[0];
    const urls = only.tabs.map((t) => t.url);
    const grouped = wantGrouped && urls.length > 1 && !only.target?.workspaceId;
    if (only.target) {
      await openUrlsViaServer(urls, {
        newWindow: grouped,
        target: only.target,
        targetLabel: formatOpenTarget(only.target, state.browsers) +
          (isOneTimeOverride ? " (one time)" : "") +
          capSuffix,
      });
      return;
    }
    if (globalThis.chrome?.runtime?.sendMessage) {
      try {
        await dispatchOpenSet({
          title,
          urls,
          newWindow: grouped,
          group: grouped,
        });
        return;
      } catch (error) {
        console.error(error);
        const result = await openUrlsViaServer(urls, {
          newWindow: grouped,
          silent: grouped,
        });
        if (grouped) {
          toast(
            `Opened ${result.opened} pages${capSuffix}${
              result.newWindow ? " in a new window" : ""
            } (connect Chrome extension to group tabs)`,
            { label: "Connect…", onClick: () => openConnection() },
          );
        }
        return;
      }
    }
    await openUrlsViaServer(urls, {
      newWindow: grouped,
      targetLabel: (isOneTimeOverride ? "System default (one time)" : "") +
        capSuffix,
    });
    return;
  }

  const summaryParts = [];
  let totalOpened = 0;
  for (const group of groups) {
    const urls = group.tabs.map((t) => t.url);
    const grouped = wantGrouped && urls.length > 1 &&
      !group.target?.workspaceId;
    if (!group.target && globalThis.chrome?.runtime?.sendMessage) {
      try {
        await sendExtensionMessage(savedExtensionId(), {
          type: "TAB_LIBRARY_OPEN_SET",
          title,
          urls,
          newWindow: grouped,
          group: grouped,
        });
        totalOpened += urls.length;
        summaryParts.push(`${urls.length} System default`);
        continue;
      } catch (error) {
        console.error(error);
      }
    }
    await openUrlsViaServer(urls, {
      newWindow: grouped,
      target: group.target,
      silent: true,
    });
    totalOpened += urls.length;
    summaryParts.push(
      `${urls.length} ${formatOpenTargetShort(group.target, state.browsers)}`,
    );
  }
  toast(
    `Opened ${totalOpened} ${
      totalOpened === 1 ? "page" : "pages"
    }${capSuffix}: ${summaryParts.join(", ")}`,
  );
}

export function openUrlsInBrowser(
  title,
  tabs,
  { presetTarget = undefined } = {},
) {
  const openableTabs = tabs.filter((t) => host(t.url).openable);
  const allUniqueCount = new Set(openableTabs.map((t) => t.url)).size;
  if (!allUniqueCount) {
    toast("No HTTP(S) pages to open");
    return;
  }
  const savedGroups = groupTabsByResolvedTarget(openableTabs, workspaceById, {
    maxUrls: MAX_OPEN_TABS,
    browsers: state.browsers,
    browsersLoaded: state.browsersLoaded,
  });
  const cappedTabs = savedGroups.flatMap((g) => g.tabs);

  if (presetTarget !== undefined) {
    const normalizedPreset = normalizeOpenTarget(presetTarget);
    executeOpenGroups({
      title,
      groups: [{
        key: targetKey(normalizedPreset),
        target: normalizedPreset,
        tabs: cappedTabs,
      }],
      wantGrouped: state.openInNewWindow && cappedTabs.length > 1,
      isOneTimeOverride: true,
      totalBeforeCap: allUniqueCount,
    }).catch((error) => {
      console.error(error);
      toast(error.message || "Could not open pages in browser");
    });
    return;
  }

  if (cappedTabs.length === 1) {
    openSingleTab(cappedTabs[0]);
    return;
  }

  executeOpenGroups({
    title,
    groups: savedGroups,
    wantGrouped: state.openInNewWindow,
    isOneTimeOverride: false,
    totalBeforeCap: allUniqueCount,
  }).catch((error) => {
    console.error(error);
    toast(error.message || "Could not open pages in browser");
  });
}

export function openDisplayedPages({ pinnedOnly = false } = {}) {
  const source = state.visibleTabs.length ? state.visibleTabs : state.tabs;
  const tabs = pinnedOnly ? source.filter(isPinnedTab) : source;
  const baseTitle = activeScopeSummary() || currentWorkspace()?.name ||
    "Displayed pages";
  const title = pinnedOnly ? `${baseTitle} · Pinned` : baseTitle;
  openUrlsInBrowser(title, tabs);
}

export function openConnection(message = "") {
  $("extension-id").value = savedExtensionId();
  $("connect-error").textContent = message;
  showDialog("connect-dialog");
}

export async function saveOpenPages() {
  const id = savedExtensionId();
  if (!id) return openConnection();
  try {
    prepareImport(await requestChromeTabs(id));
  } catch (error) {
    console.error(error);
    openConnection(error.message);
  }
}

export function importJsonFile() {
  $("json-file").click();
}

/** Wires this feature's controls; called once at startup. */
export function initOpening() {
  handleForm("connect-form", "connect-dialog", "connect-error", async () => {
    const id = $("extension-id").value.trim();
    const snapshot = await requestChromeTabs(id);
    try {
      localStorage.setItem(EXTENSION_KEY, id);
    } catch (error) {
      console.error(error);
    }
    setTimeout(() => {
      try {
        prepareImport(snapshot);
      } catch (error) {
        report(error);
      }
    });
  });

  $("json-file").addEventListener("change", async (event) => {
    try {
      const file = event.target.files[0];
      if (file) {
        prepareImport(JSON.parse(await file.text()), { fromFile: true });
      }
    } catch (error) {
      report(
        error instanceof SyntaxError
          ? new Error(`That file is not valid JSON: ${error.message}`)
          : error,
      );
    } finally {
      event.target.value = "";
    }
  });
}
