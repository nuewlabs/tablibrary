// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Reviewing organization plans staged by MCP.

import { categoriesFor } from "./categories.js";
import { apiRequest, showDialog, switchWorkspace } from "./data.js";
import { report, toast } from "./dom.js";
import { orgState, renderOrgStep3, setOrgStep } from "./organize.js";
import { syncUrl } from "./routing.js";
import { $, ALL_WORKSPACES, state } from "./state.js";
import { workspaceById } from "./workspaces.js";

// Staged MCP organization plan review
function renderStagedPlanBanner() {
  const banner = $("staged-plan-banner");
  const latest = state.stagedPlans[0];
  if (!latest || state.workspaceId === ALL_WORKSPACES) {
    banner.hidden = true;
    return;
  }
  const counts = [];
  if (latest.updatesCount) {
    counts.push(
      `${latest.updatesCount} ${
        latest.updatesCount === 1 ? "update" : "updates"
      }`,
    );
  }
  if (latest.removalsCount) {
    counts.push(
      `${latest.removalsCount} ${
        latest.removalsCount === 1 ? "removal" : "removals"
      }`,
    );
  }
  const summarySuffix = counts.length ? ` (${counts.join(", ")})` : "";
  $("staged-plan-message").textContent =
    `Staged MCP plan ready${summarySuffix}: ${latest.summary}`;
  banner.hidden = false;
}

export async function loadStagedPlans() {
  const requestedWs = state.workspaceId;
  if (requestedWs === ALL_WORKSPACES) {
    state.stagedPlans = [];
    renderStagedPlanBanner();
    return;
  }
  const response = await fetch(
    `/api/ws/${encodeURIComponent(requestedWs)}/plans`,
  );
  if (!response.ok) return;
  const result = await response.json();
  if (state.workspaceId !== requestedWs) return;
  state.stagedPlans = result.plans || [];
  renderStagedPlanBanner();
}

export async function deleteStagedPlan(id, wsId = state.workspaceId) {
  const endpoint = wsId && wsId !== ALL_WORKSPACES
    ? `/api/ws/${encodeURIComponent(wsId)}/plans/${encodeURIComponent(id)}`
    : `/api/staged-plans/${encodeURIComponent(id)}`;
  const response = await fetch(endpoint, {
    method: "DELETE",
    headers: { "X-Library-Token": state.token },
  });
  if (!response.ok && response.status !== 404) {
    const res = await response.json().catch(() => ({}));
    throw new Error(res.error || "Unable to dismiss staged plan.");
  }
}

export async function openStagedPlanReview(
  planId,
  workspaceId = null,
  { pushHistory = true } = {},
) {
  const endpoint = workspaceId && workspaceId !== ALL_WORKSPACES
    ? `/api/ws/${encodeURIComponent(workspaceId)}/plans/${
      encodeURIComponent(planId)
    }`
    : `/api/staged-plans/${encodeURIComponent(planId)}`;
  const result = await apiRequest(endpoint, {
    fallbackError: "Staged organization plan not found.",
  });
  const staged = result.plan;
  const ws = workspaceById(staged.workspaceId);
  if (!ws) throw new Error("Library for this staged plan no longer exists.");
  if (state.workspaceId !== ws.id) {
    switchWorkspace(ws.id, { pushHistory: false });
  }

  const wsTabs = state.allTabs.filter((t) => t.workspaceId === ws.id);
  const tabsById = new Map(wsTabs.map((t) => [t.libraryId, t]));
  const existingCats = new Set(categoriesFor(wsTabs));
  const rawPlan = staged.plan || {};

  const removals = [];
  for (const rem of rawPlan.removals || []) {
    const tab = tabsById.get(rem.libraryId);
    if (!tab) continue;
    const duplicateOfTab = rem.duplicateOfLibraryId
      ? tabsById.get(rem.duplicateOfLibraryId) || null
      : null;
    removals.push({
      libraryId: rem.libraryId,
      tab,
      duplicateOfLibraryId: rem.duplicateOfLibraryId || null,
      duplicateOfTab,
      source: rem.source === "exact" ? "exact" : "ai",
      reason: rem.reason || "Duplicate",
    });
  }

  const updates = [];
  const newCatSet = new Set();
  for (const upd of rawPlan.updates || []) {
    const tab = tabsById.get(upd.libraryId);
    if (!tab) continue;
    const oldCategory = tab.category;
    const newCategory = upd.newCategory;
    const isNewCategory = newCategory !== oldCategory &&
      !existingCats.has(newCategory);
    if (isNewCategory) newCatSet.add(newCategory);
    updates.push({
      libraryId: upd.libraryId,
      tab,
      oldCategory,
      newCategory,
      isNewCategory,
      oldTags: Array.isArray(tab.tags) ? tab.tags : [],
      newTags: Array.isArray(upd.newTags) ? upd.newTags : [],
      categoryChanged: newCategory !== oldCategory,
      tagsChanged: upd.tagsChanged !== false,
    });
  }

  orgState.workspace = ws;
  orgState.workspaceTabs = wsTabs;
  orgState.stagedPlanId = staged.id;
  orgState.plan = {
    summary: staged.summary || rawPlan.summary ||
      "Staged MCP organization plan",
    removals,
    updates,
    newCategories: [...newCatSet].sort((a, b) => a.localeCompare(b)),
    unchangedCount: Number(rawPlan.unchangedCount) || 0,
    omittedCount: 0,
  };

  $("org-dialog-title").textContent = `Review AI plan for “${ws.name}”`;
  $("org-dialog-sub").textContent =
    `Staged via MCP · ${wsTabs.length} pages in library`;
  renderOrgStep3();
  setOrgStep(3);
  showDialog("organize-dialog");
  syncUrl({ pushHistory });
}

/** Wires this feature's controls; called once at startup. */
export function initStagedPlans() {
  $("review-staged-plan").addEventListener("click", () => {
    const latest = state.stagedPlans[0];
    if (latest) {
      openStagedPlanReview(latest.id, state.workspaceId).catch(report);
    }
  });

  $("dismiss-staged-plan").addEventListener("click", async () => {
    const latest = state.stagedPlans[0];
    if (!latest) return;
    try {
      await deleteStagedPlan(latest.id);
      await loadStagedPlans();
      toast("Staged plan dismissed");
    } catch (error) {
      report(error);
    }
  });
}
