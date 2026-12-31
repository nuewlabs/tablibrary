// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// The AI organize workflow.

import {
  applyOrganizationPlan,
  buildBatches,
  buildOrganizationPrompt,
  detectExactDuplicates,
  filterTabsForPreset,
  GOAL_PRESETS,
  parseAndValidatePlan,
  presetById,
  sanitizePage,
} from "../organizer.js";
import { REVIEW_CATEGORY as REVIEW } from "../query.js";
import { categoriesFor } from "./categories.js";
import { handleForm, save, showDialog } from "./data.js";
import { el, toast } from "./dom.js";
import { downloadFile } from "./downloads.js";
import { singleEffectiveWorkspace } from "./palette.js";
import { syncUrl } from "./routing.js";
import { workspaceTags } from "./search.js";
import { deleteStagedPlan, loadStagedPlans } from "./staged-plans.js";
import { $, state } from "./state.js";

// Organize workspace with AI + Deterministic Exact-URL Deduplication
export const orgState = {
  step: 1,
  workspace: null,
  workspaceTabs: [],
  exactDuplicates: [],
  uniqueTabs: [],
  presetId: "cleanup",
  batches: [],
  batchIndex: 0,
  promptBuild: null,
  plan: null,
  fixPrompt: "",
  stagedPlanId: null,
};

export function setOrgStep(step) {
  orgState.step = step;
  for (const num of [1, 2, 3]) {
    $(`org-step-${num}`).hidden = num !== step;
  }
  const staged = Boolean(orgState.stagedPlanId);
  $("org-steps").hidden = staged;
  $("org-back-to-2").hidden = staged;
  for (const pill of $("org-steps").querySelectorAll(".step-pill")) {
    const pillStep = Number(pill.dataset.step);
    pill.setAttribute("aria-selected", String(pillStep === step));
    pill.disabled = pillStep >= step;
  }
}

function applyPresetDefaults(presetId) {
  orgState.presetId = presetId;
  const preset = presetById(presetId);
  $("org-prefer-existing").checked = preset.defaults.preferExistingCategories;
  $("org-prefer-existing").disabled = presetId === "dedupe-tag";
  $("org-granularity").value = preset.defaults.granularity;
  $("org-granularity").disabled = presetId === "dedupe-tag";
  $("org-group-searches").disabled = presetId === "dedupe-tag";
  $("org-concise-tags").checked = preset.defaults.conciseTags;
  $("org-semantic-dupes").checked = preset.defaults.detectSemanticDuplicates;
}

function renderOrgPresets() {
  const triageCount = filterTabsForPreset(orgState.uniqueTabs, "triage").length;
  $("org-presets").replaceChildren(
    ...GOAL_PRESETS.map((preset) => {
      const btn = el("button", "preset-card");
      btn.type = "button";
      const label = preset.id === "triage"
        ? `${preset.title} (${triageCount})`
        : preset.title;
      btn.append(el("strong", "", label), el("span", "", preset.description));
      btn.setAttribute("aria-pressed", String(orgState.presetId === preset.id));
      if (preset.id === "triage" && triageCount === 0) {
        btn.disabled = true;
        btn.title = "No pages in Needs Review or Inbox";
      }
      btn.addEventListener("click", () => {
        applyPresetDefaults(preset.id);
        orgState.batchIndex = 0;
        renderOrgPresets();
        refreshOrgStep1();
      });
      return btn;
    }),
  );
}

const ORG_NOTE_PREFIX = "tab-library-org-note:";

export function loadWorkspaceOrgNote(wsId) {
  try {
    return localStorage.getItem(`${ORG_NOTE_PREFIX}${wsId}`) || "";
  } catch {
    return "";
  }
}

export function saveWorkspaceOrgNote(wsId, value) {
  try {
    const trimmed = value.trim();
    if (trimmed) localStorage.setItem(`${ORG_NOTE_PREFIX}${wsId}`, trimmed);
    else localStorage.removeItem(`${ORG_NOTE_PREFIX}${wsId}`);
  } catch (error) {
    console.error(error);
  }
}

function workspaceGroupNames() {
  const map = new Map();
  for (const group of state.data?.groups || []) {
    if (
      group &&
      Number.isInteger(group.id) &&
      typeof group.title === "string" &&
      group.title.trim()
    ) {
      map.set(group.id, group.title.trim());
    }
  }
  return map;
}

function categoryCountsFor(tabs) {
  const counts = new Map();
  for (const tab of tabs) {
    if (!tab.category || tab.category === REVIEW) continue;
    counts.set(tab.category, (counts.get(tab.category) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, count]) => ({ name, count }));
}

function refreshOrgStep1() {
  const scoped = filterTabsForPreset(orgState.uniqueTabs, orgState.presetId);
  orgState.batches = buildBatches(scoped);
  if (orgState.batchIndex >= orgState.batches.length) {
    orgState.batchIndex = 0;
  }

  const dupCount = orgState.exactDuplicates.length;
  $("org-exact-callout").hidden = dupCount === 0;
  if (dupCount > 0) {
    $("org-exact-count").textContent = `${dupCount} exact ${
      dupCount === 1 ? "duplicate" : "duplicates"
    } found locally`;
  }

  $("org-batch-wrap").hidden = orgState.batches.length <= 1;
  if (orgState.batches.length > 1) {
    $("org-batch-select").replaceChildren(
      ...orgState.batches.map((batch, idx) => {
        const opt = el(
          "option",
          "",
          `Batch ${
            idx + 1
          } of ${orgState.batches.length} (${batch.length} pages)`,
        );
        opt.value = String(idx);
        return opt;
      }),
    );
    $("org-batch-select").value = String(orgState.batchIndex);
  }

  const activeBatch = orgState.batches[orgState.batchIndex] || [];
  $("org-to-step2").disabled = activeBatch.length === 0;

  const stripQuery = $("org-strip-query").checked;
  const sampleTab = activeBatch[0] || orgState.uniqueTabs[0];
  $("org-sample-preview").textContent = sampleTab
    ? JSON.stringify(
      sanitizePage(sampleTab, 0, {
        stripQuery,
        groupNames: workspaceGroupNames(),
      }),
      null,
      2,
    )
    : "(No pages in this selection)";
  $("org-sample-summary").textContent = stripQuery
    ? "Privacy check · Preview sanitized page sent to AI (query params stripped)"
    : "Privacy check · Preview page sent to AI (full path & query included)";
}

function buildStep2Prompt() {
  const activeBatch = orgState.batches[orgState.batchIndex] || [];
  const existingCategories = categoriesFor(orgState.workspaceTabs);
  const existingCategoryCounts = categoryCountsFor(orgState.workspaceTabs);
  const existingTags = [...workspaceTags(orgState.workspaceTabs).entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name]) => name);

  orgState.promptBuild = buildOrganizationPrompt({
    workspaceName: orgState.workspace.name,
    tabs: activeBatch,
    existingCategories,
    existingCategoryCounts,
    existingTags,
    groupNames: workspaceGroupNames(),
    presetId: orgState.presetId,
    options: {
      preferExistingCategories: $("org-prefer-existing").checked,
      granularity: $("org-granularity").value,
      conciseTags: $("org-concise-tags").checked,
      detectSemanticDuplicates: $("org-semantic-dupes").checked,
      flagJunkTabs: $("org-flag-junk").checked,
      stripQuery: $("org-strip-query").checked,
      groupWebSearches: $("org-group-searches").checked,
      customNote: $("org-custom-note").value,
      batchInfo: orgState.batches.length > 1
        ? { current: orgState.batchIndex + 1, total: orgState.batches.length }
        : null,
    },
  });

  const { pageCount, estimatedTokens, prompt } = orgState.promptBuild;
  const dupNote = orgState.exactDuplicates.length
    ? ` · ${orgState.exactDuplicates.length} exact duplicates pre-detected`
    : "";
  $("org-payload-summary").textContent = `${pageCount} ${
    pageCount === 1 ? "page" : "pages"
  } prepared (~${estimatedTokens.toLocaleString()} tokens)${dupNote}.`;
  $("org-prompt-preview").textContent = prompt;
}

function validateOrgReply() {
  const raw = $("org-reply").value;
  const box = $("org-validate-box");
  const statusNode = $("org-validate-status");
  const fixBtn = $("org-copy-fix");
  if (!raw.trim()) {
    box.hidden = true;
    box.className = "org-validate-box";
    fixBtn.hidden = true;
    orgState.plan = null;
    orgState.fixPrompt = "";
    $("org-to-step3").disabled = true;
    return;
  }

  const tabsById = new Map(orgState.workspaceTabs.map((t) => [t.libraryId, t]));
  const result = parseAndValidatePlan(raw, {
    indexToLibraryId: orgState.promptBuild.indexToLibraryId,
    tabsById,
    exactDuplicates: orgState.exactDuplicates,
    presetId: orgState.presetId,
    existingCategories: categoriesFor(orgState.workspaceTabs),
  });

  box.hidden = false;
  if (result.ok) {
    orgState.plan = result.plan;
    orgState.fixPrompt = "";
    box.className = "org-validate-box ok";
    statusNode.textContent =
      `Ready to review: ${result.plan.updates.length} updates, ${result.plan.removals.length} removals (${result.plan.unchangedCount} unchanged).`;
    fixBtn.hidden = true;
    $("org-to-step3").disabled = false;
  } else {
    orgState.plan = null;
    orgState.fixPrompt = result.fixPrompt;
    box.className = "org-validate-box err";
    statusNode.textContent = result.error;
    fixBtn.hidden = false;
    $("org-to-step3").disabled = true;
  }
}

export function renderOrgStep3() {
  const plan = orgState.plan;
  if (!plan) return;
  $("org-error").textContent = "";

  const newCatNote = plan.newCategories.length
    ? ` · ${plan.newCategories.length} new ${
      plan.newCategories.length === 1 ? "category" : "categories"
    }`
    : "";
  $("org-review-summary").textContent =
    `${plan.summary} (${plan.unchangedCount} unchanged${newCatNote})`;

  const hasRemovals = plan.removals.length > 0;
  $("org-removals-section").hidden = !hasRemovals;
  $("org-removals-list").replaceChildren(
    ...plan.removals.map((rem) => {
      const label = el("label", "diff-row");
      const checkbox = el("input");
      checkbox.type = "checkbox";
      checkbox.checked = true;
      checkbox.dataset.libraryId = rem.libraryId;
      checkbox.addEventListener("change", updateOrgApplyButton);

      const body = el("span", "body");
      const top = el("span", "diff-row-top");
      top.append(
        el(
          "span",
          rem.source === "exact" ? "diff-badge exact" : "diff-badge",
          rem.source === "exact"
            ? "Exact duplicate"
            : rem.duplicateOfTab
            ? "AI duplicate"
            : "AI cleanup",
        ),
        el("span", "diff-row-title", rem.tab.title || rem.tab.url),
      );
      const prefix = rem.duplicateOfTab
        ? `Duplicate of “${rem.duplicateOfTab.title || rem.duplicateOfTab.url}”`
        : "Suggested removal";
      const meta = el(
        "span",
        "diff-row-meta",
        `${prefix} · ${rem.reason}`,
      );
      body.append(top, meta);
      label.append(checkbox, body);
      return label;
    }),
  );

  const hasUpdates = plan.updates.length > 0;
  $("org-updates-section").hidden = !hasUpdates;
  $("org-updates-list").replaceChildren(
    ...plan.updates.map((upd) => {
      const label = el("label", "diff-row");
      const checkbox = el("input");
      checkbox.type = "checkbox";
      checkbox.checked = true;
      checkbox.dataset.libraryId = upd.libraryId;
      checkbox.addEventListener("change", updateOrgApplyButton);

      const body = el("span", "body");
      const top = el("span", "diff-row-top");
      top.append(el("span", "diff-row-title", upd.tab.title || upd.tab.url));
      if (upd.isNewCategory) {
        top.append(el("span", "diff-badge new-cat", "New category"));
      }
      const meta = el("span", "diff-row-meta");
      if (upd.categoryChanged) {
        meta.append(
          el("span", "", `${upd.oldCategory} → ${upd.newCategory}`),
        );
      } else {
        meta.append(el("span", "", upd.newCategory));
      }
      if (upd.tagsChanged) {
        const tagText = upd.newTags.length
          ? upd.newTags.map((t) => `#${t}`).join(" ")
          : "(no tags)";
        meta.append(el("span", "", `· ${tagText}`));
      }
      body.append(top, meta);
      label.append(checkbox, body);
      return label;
    }),
  );

  $("org-empty-diff").hidden = hasRemovals || hasUpdates;
  updateOrgApplyButton();
}

export function updateOrgApplyButton() {
  const remCount =
    $("org-removals-list").querySelectorAll("input:checked").length;
  const updCount =
    $("org-updates-list").querySelectorAll("input:checked").length;
  const total = remCount + updCount;
  const btn = $("org-apply");
  btn.disabled = total === 0 || state.busy;
  btn.textContent = total
    ? `Apply ${total} ${total === 1 ? "change" : "changes"}`
    : "Apply selected changes";
}

export function openOrganizeDialog({ pushHistory = true } = {}) {
  const ws = singleEffectiveWorkspace();
  if (!ws) return toast("Select a single library to organize.");
  if (ws.keepOutOfAi) return toast(`“${ws.name}” is kept out of AI.`);
  if (!state.tabs.length) return toast("This library has no pages yet.");

  orgState.workspace = ws;
  orgState.workspaceTabs = state.allTabs.filter((t) => t.workspaceId === ws.id);
  const { exactDuplicates, uniqueTabs } = detectExactDuplicates(
    orgState.workspaceTabs,
  );
  orgState.exactDuplicates = exactDuplicates;
  orgState.uniqueTabs = uniqueTabs;
  orgState.batchIndex = 0;
  orgState.plan = null;
  orgState.fixPrompt = "";
  orgState.stagedPlanId = null;

  $("org-dialog-title").textContent = `Organize “${ws.name}”`;
  $("org-dialog-sub").textContent =
    `${orgState.workspaceTabs.length} saved pages in this library`;
  $("org-strip-query").checked = true;
  $("org-flag-junk").checked = true;
  $("org-group-searches").checked = false;
  $("org-custom-note").value = loadWorkspaceOrgNote(ws.id);
  $("org-reply").value = "";
  $("org-validate-box").hidden = true;
  $("org-to-step3").disabled = true;
  $("org-error").textContent = "";

  applyPresetDefaults("cleanup");
  renderOrgPresets();
  refreshOrgStep1();
  setOrgStep(1);
  showDialog("organize-dialog");
  syncUrl({ pushHistory });
}

async function copyText(text, successMsg, errorMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(successMsg);
  } catch (error) {
    console.error(error);
    toast(errorMsg);
  }
}

/** Wires this feature's controls; called once at startup. */
export function initOrganize() {
  for (const pill of $("org-steps").querySelectorAll(".step-pill")) {
    pill.addEventListener("click", () => {
      const targetStep = Number(pill.dataset.step);
      if (targetStep < orgState.step) setOrgStep(targetStep);
    });
  }

  $("org-strip-query").addEventListener("change", refreshOrgStep1);

  $("org-custom-note").addEventListener("input", (event) => {
    if (orgState.workspace) {
      saveWorkspaceOrgNote(orgState.workspace.id, event.target.value);
    }
  });

  $("org-batch-select").addEventListener("change", (event) => {
    orgState.batchIndex = Number(event.target.value) || 0;
    refreshOrgStep1();
  });

  $("org-jump-exact").addEventListener("click", () => {
    if (!orgState.exactDuplicates.length) return;
    orgState.plan = {
      summary: "Exact URL duplicates detected locally.",
      removals: orgState.exactDuplicates,
      updates: [],
      newCategories: [],
      unchangedCount: orgState.uniqueTabs.length,
      omittedCount: 0,
    };
    renderOrgStep3();
    setOrgStep(3);
  });

  $("org-to-step2").addEventListener("click", () => {
    buildStep2Prompt();
    $("org-reply").value = "";
    validateOrgReply();
    setOrgStep(2);
  });

  $("org-back-to-1").addEventListener("click", () => setOrgStep(1));

  $("org-back-to-2").addEventListener("click", () => {
    if (!orgState.promptBuild) buildStep2Prompt();
    setOrgStep(2);
  });

  $("org-copy-prompt").addEventListener("click", async () => {
    if (!orgState.promptBuild) buildStep2Prompt();
    await copyText(
      orgState.promptBuild.prompt,
      "AI prompt copied to clipboard",
      "Could not copy prompt — use Download .txt or preview below",
    );
  });

  $("org-download-prompt").addEventListener("click", () => {
    if (!orgState.promptBuild) buildStep2Prompt();
    downloadFile(
      orgState.promptBuild.prompt,
      `${orgState.workspace.id}-organize-prompt.txt`,
      "text/plain; charset=utf-8",
    );
  });

  $("org-paste-reply").addEventListener("click", async () => {
    try {
      const text = await navigator.clipboard.readText();
      $("org-reply").value = text;
      validateOrgReply();
    } catch (error) {
      console.error(error);
      toast("Clipboard read blocked — paste directly into the box");
    }
  });

  $("org-reply").addEventListener("input", validateOrgReply);

  $("org-copy-fix").addEventListener("click", async () => {
    if (!orgState.fixPrompt) return;
    await copyText(
      orgState.fixPrompt,
      "Fix prompt copied — paste it back to your AI",
      "Could not copy fix prompt",
    );
  });

  $("org-to-step3").addEventListener("click", () => {
    if (!orgState.plan) return;
    renderOrgStep3();
    setOrgStep(3);
  });

  for (
    const [btnId, listId, checked] of [
      ["org-rem-all", "org-removals-list", true],
      ["org-rem-none", "org-removals-list", false],
      ["org-upd-all", "org-updates-list", true],
      ["org-upd-none", "org-updates-list", false],
    ]
  ) {
    $(btnId).addEventListener("click", () => {
      for (const input of $(listId).querySelectorAll("input[type=checkbox]")) {
        input.checked = checked;
      }
      updateOrgApplyButton();
    });
  }

  handleForm("organize-form", "organize-dialog", "org-error", async () => {
    if (!orgState.plan || !orgState.workspace) return;
    const removeIds = [
      ...$("org-removals-list").querySelectorAll("input:checked"),
    ].map((input) => input.dataset.libraryId);
    const selectedUpdateIds = new Set(
      [...$("org-updates-list").querySelectorAll("input:checked")].map((
        input,
      ) => input.dataset.libraryId),
    );
    const updates = orgState.plan.updates.filter((u) =>
      selectedUpdateIds.has(u.libraryId)
    );
    const { nextData, removedCount, updatedCount } = applyOrganizationPlan(
      state.data,
      orgState.workspace.id,
      { removeIds, updates },
    );
    if (!removedCount && !updatedCount) {
      throw new Error("Select at least one change to apply.");
    }
    const parts = [];
    if (updatedCount) parts.push(`${updatedCount} updated`);
    if (removedCount) parts.push(`${removedCount} removed`);
    const stagedId = orgState.stagedPlanId;
    await save(
      nextData,
      `Organized ${orgState.workspace.name} (${parts.join(", ")})`,
      {
        snapshotLabel: `Before AI organize · ${orgState.workspace.name}`,
        undoable: true,
      },
    );
    if (stagedId) {
      orgState.stagedPlanId = null;
      await deleteStagedPlan(stagedId).catch((err) => console.error(err));
      await loadStagedPlans().catch((err) => console.error(err));
    }
  });
}
