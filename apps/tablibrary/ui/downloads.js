// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// JSON exports and file downloads.

import { el, report, toast } from "./dom.js";
import { hasSearchFilters } from "./search.js";
import { state } from "./state.js";
import { currentWorkspace } from "./workspaces.js";

export function downloadFile(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = el("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadJson(payload, filename) {
  downloadFile(
    JSON.stringify(payload, null, 2) + "\n",
    filename,
    "application/json",
  );
}

export function exportDisplayedJson() {
  if (!state.data) return report(new Error("The library has not loaded yet."));
  const tabs = state.visibleTabs;
  if (!tabs.length) {
    toast("No displayed pages to export");
    return;
  }
  const filtered = hasSearchFilters();
  if (!filtered && !state.selectedLibraries.length) {
    downloadJson(state.data, "tablibrary-all-workspaces.json");
    toast(
      `Exported ${tabs.length} ${tabs.length === 1 ? "page" : "pages"} to JSON`,
    );
    return;
  }
  const wsIds = new Set(tabs.map((tab) => tab.workspaceId));
  const groupIds = new Set(
    tabs.map((tab) => tab.groupId).filter((id) => id !== -1),
  );
  const payload = {
    ...state.data,
    workspaces: state.data.workspaces.filter((item) => wsIds.has(item.id)),
    groups: state.data.groups.filter((group) => groupIds.has(group.id)),
    tabs,
  };
  // The app-wide list can name topics from libraries that are not exported.
  delete payload.sharedCategories;
  const ws = currentWorkspace();
  const filename = filtered
    ? `${ws ? ws.id : "tablibrary"}-filtered-tabs.json`
    : ws
    ? state.workspaces.length === 1 && ws.id === "default"
      ? "chrome-tabs-categorized.json"
      : `${ws.id}-tabs.json`
    : "tablibrary-selected-tabs.json";
  downloadJson(payload, filename);
  toast(
    `Exported ${tabs.length} ${tabs.length === 1 ? "page" : "pages"} to JSON`,
  );
}
