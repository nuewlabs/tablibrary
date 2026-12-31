// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Organizing libraries: choosing what to organize, and following a run while
// an AI answers it. The review is in organize-review.js.

import { describeClient, openConnectAiDialog } from "./connect-ai.js";
import { apiRequest, showDialog } from "./data.js";
import { count, el, inLibraries, report, toast } from "./dom.js";
import { discardRun, loadOrganizeRuns, openBatchRun } from "./organize-runs.js";
import { openReview, updateReviewApply } from "./organize-review.js";
import { syncUrl } from "./routing.js";
import { $, state } from "./state.js";
import { activeWorkspaces, workspaceDot } from "./workspaces.js";

const POLL_MS = 2500;

/** `runId` is the run on screen, or null while choosing what to organize. */
export const orgState = {
  runId: null,
  libraries: new Set(),
  preview: null,
  previewRequest: 0,
};

let pollTimer = 0;

export function showOrganizeScreen(name) {
  for (const screen of ["start", "run", "review"]) {
    $(`org-${screen}`).hidden = screen !== name;
  }
  $("org-error").textContent = "";
  $("org-discard-review").hidden = !orgState.runId;
  resetDiscard("org-discard-review", "Discard run");
  clearTimeout(pollTimer);
}

function openDialog({ pushHistory }) {
  if (!$("organize-dialog").open) showDialog("organize-dialog");
  syncUrl({ pushHistory });
}

/** Shows an action's error inside the dialog, and blocks a second click. */
async function runAction(button, action) {
  $("org-error").textContent = "";
  button.disabled = true;
  try {
    await action();
  } catch (error) {
    console.error(error);
    $("org-error").textContent = error.message;
  } finally {
    button.disabled = false;
    updateStartButtons();
    updateReviewApply();
  }
}

// Choosing what to organize

const chosenScope = () => $("org-scope-all").checked ? "all" : "new";

const chosenLibraries = () =>
  activeWorkspaces().map((ws) => ws.id).filter((id) =>
    orgState.libraries.has(id)
  );

function updateStartButtons() {
  const { preview } = orgState;
  const found = preview && preview.similarNames + preview.exactDuplicates;
  $("org-continue").disabled = !preview?.pages || Boolean(openBatchRun());
  $("org-review-local").disabled = !found;
}

function renderLibraryPicker() {
  const libraries = activeWorkspaces();
  const chosen = chosenLibraries();
  $("org-libraries").replaceChildren(...libraries.map((ws) => {
    const label = el("label", "merge-ws-row");
    const box = el("input");
    box.type = "checkbox";
    box.checked = orgState.libraries.has(ws.id);
    box.addEventListener("change", () => {
      if (box.checked) orgState.libraries.add(ws.id);
      else orgState.libraries.delete(ws.id);
      refreshStart();
    });
    const body = el("span", "merge-ws-row-body");
    body.append(workspaceDot(ws), el("span", "merge-ws-row-name", ws.name));
    label.append(box, body);
    if (ws.keepOutOfAi) {
      label.append(el("span", "diff-badge", "Kept out of AI"));
    }
    return label;
  }));
  renderLibrarySummary(chosen, libraries);
}

function renderLibrarySummary(chosen, libraries) {
  $("org-libraries-summary").textContent = chosen.length === 1
    ? libraries.find((ws) => ws.id === chosen[0]).name
    : chosen.length === libraries.length
    ? `All ${inLibraries(chosen.length)}`
    : inLibraries(chosen.length);
  const shared = libraries.filter((ws) =>
    chosen.includes(ws.id) && !ws.keepOutOfAi
  );
  $("org-several-note").hidden = shared.length < 2;
}

function renderPreview() {
  const { preview } = orgState;
  updateStartButtons();
  if (!preview) return;
  const { similarNames, exactDuplicates } = preview;
  $("org-found").textContent = similarNames + exactDuplicates
    ? `✓ ${
      [
        similarNames && count(similarNames, "similar name"),
        exactDuplicates && count(exactDuplicates, "exact duplicate"),
      ].filter(Boolean).join(" and ")
    } found without AI`
    : "No similar names or exact duplicates found";
  $("org-pages-note").textContent = preview.pages
    ? `${count(preview.pages, "page")} for the AI to organize`
    : chosenScope() === "new"
    ? "No pages in Inbox or Needs Review"
    : "No pages for the AI to organize";
  $("org-sample").textContent = preview.sample
    ? JSON.stringify(preview.sample, null, 2)
    : "No page would be sent.";
}

async function refreshStart() {
  renderLibrarySummary(chosenLibraries(), activeWorkspaces());
  const request = ++orgState.previewRequest;
  orgState.preview = null;
  updateStartButtons();
  const workspaceIds = chosenLibraries();
  if (!workspaceIds.length) {
    $("org-found").textContent = "Choose at least one library";
    $("org-pages-note").textContent = "";
    return;
  }
  try {
    const preview = await apiRequest("/api/organize/preview", {
      method: "POST",
      auth: true,
      body: { workspaceIds, scope: chosenScope() },
      fallbackError: "Unable to look through these libraries.",
    });
    // A later choice has its own answer on the way.
    if (request !== orgState.previewRequest) return;
    orgState.preview = preview;
    $("org-error").textContent = "";
    renderPreview();
  } catch (error) {
    if (request !== orgState.previewRequest) return;
    $("org-error").textContent = error.message;
  }
}

function renderOpenRun() {
  const run = openBatchRun();
  $("org-open-run").hidden = !run;
  resetDiscard("org-discard-open", "Discard");
  if (run) {
    $("org-open-run-text").textContent = run.ready
      ? "A finished run is waiting for your review."
      : `A run is in progress: ${run.answered} of ${count(run.total, "page")}.`;
    $("org-resume").textContent = run.ready ? "Review" : "Resume";
  }
  updateStartButtons();
}

export async function openOrganizeDialog({ pushHistory = true } = {}) {
  const libraries = activeWorkspaces();
  if (!libraries.some((ws) => hasPages(ws))) {
    return toast("Save some pages first.");
  }
  const selected = state.selectedLibraries.filter((id) =>
    libraries.some((ws) => ws.id === id)
  );
  orgState.runId = null;
  orgState.libraries = new Set(
    selected.length ? selected : libraries.map((ws) => ws.id),
  );
  $("org-scope-new").checked = true;
  $("org-note").value = "";
  $("org-found").textContent = "Looking for similar names and duplicates…";
  $("org-pages-note").textContent = "";
  $("org-sample").textContent = "";
  $("org-libraries-wrap").hidden = libraries.length < 2;
  $("org-libraries-wrap").open = false;
  renderLibraryPicker();
  showOrganizeScreen("start");
  renderOpenRun();
  openDialog({ pushHistory });
  await Promise.all([refreshStart(), loadOrganizeRuns()]);
  renderOpenRun();
}

const hasPages = (ws) => state.allTabs.some((tab) => tab.workspaceId === ws.id);

// Following a run

function renderProgress(run) {
  const client = describeClient(state.aiClient);
  $("org-client").textContent = client
    ? `${client}.`
    : "No AI app has connected yet.";
  $("org-run-title").textContent = run.ready
    ? "Every page has an answer"
    : `${run.answered} of ${count(run.total, "page")} answered`;
  $("org-progress").replaceChildren(...run.libraries.map((library) => {
    const row = el("li", "org-progress-row");
    const bar = el("progress");
    bar.max = library.total;
    bar.value = library.answered;
    bar.setAttribute("aria-label", library.name);
    row.append(
      el("span", "org-progress-name", library.name),
      bar,
      el(
        "span",
        "org-progress-count",
        `${library.answered} of ${count(library.total, "page")}`,
      ),
    );
    return row;
  }));
  $("org-review-partial").hidden = !run.answered;
}

function pollRun() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    const id = orgState.runId;
    if (!$("organize-dialog").open || $("org-run").hidden) return;
    try {
      const { runs } = await loadOrganizeRuns();
      if (orgState.runId !== id || $("org-run").hidden) return;
      const run = runs.find((item) => item.id === id);
      if (!run) {
        $("organize-dialog").close();
        return toast("This run was finished or discarded.");
      }
      renderProgress(run);
      if (run.ready) return await openReview({ runId: id });
    } catch (error) {
      console.error(error);
    }
    pollRun();
  }, POLL_MS);
}

function showRun(run) {
  orgState.runId = run.id;
  showOrganizeScreen("run");
  $("org-paste").hidden = true;
  $("org-use-paste").hidden = false;
  resetDiscard("org-discard", "Discard run");
  renderProgress(run);
  pollRun();
}

/** Opens a run where it stands: following it, or reviewing it. */
export async function openOrganizeRun(id, { pushHistory = true } = {}) {
  const { runs } = await loadOrganizeRuns();
  const run = runs.find((item) => item.id === id);
  if (!run) {
    syncUrl({ pushHistory: false });
    throw new Error("This organize run was finished or discarded.");
  }
  orgState.runId = id;
  if (run.ready || run.kind === "plan") await openReview({ runId: id });
  else showRun(run);
  openDialog({ pushHistory });
}

async function startRun() {
  const { run } = await apiRequest("/api/organize/runs", {
    method: "POST",
    auth: true,
    body: {
      workspaceIds: chosenLibraries().filter((id) =>
        !activeWorkspaces().find((ws) => ws.id === id).keepOutOfAi
      ),
      scope: chosenScope(),
      note: $("org-note").value.trim(),
    },
    fallbackError: "Unable to start organizing.",
  });
  await loadOrganizeRuns();
  showRun(run);
  syncUrl({ pushHistory: true });
}

// Copy and paste

const batchPath = () =>
  `/api/organize/runs/${encodeURIComponent(orgState.runId)}/batch`;

let pastePrompt = "";

async function renderBatch(batch) {
  pastePrompt = batch.prompt || "";
  renderProgress(batch.run);
  if (batch.run.ready) {
    await loadOrganizeRuns();
    return openReview({ runId: orgState.runId });
  }
  $("org-batch-title").textContent = `${batch.library} · next ${
    count(batch.pages, "page")
  }`;
}

async function showPaste() {
  await renderBatch(
    await apiRequest(batchPath(), { fallbackError: "Unable to read pages." }),
  );
  $("org-paste").hidden = false;
  $("org-use-paste").hidden = true;
  $("org-reply").value = "";
  $("org-reply-result").textContent = "";
}

async function checkReply() {
  const batch = await apiRequest(batchPath(), {
    method: "POST",
    auth: true,
    body: { reply: $("org-reply").value },
    fallbackError: "Unable to check the reply.",
  });
  const { accepted, alreadyAnswered, invalid } = batch.result;
  $("org-reply").value = "";
  const parts = [`${count(accepted, "answer")} accepted.`];
  if (alreadyAnswered) {
    parts.push(`${count(alreadyAnswered, "page")} already had one.`);
  }
  if (invalid.length) {
    parts.push(
      `${count(invalid.length, "answer")} could not be used (${
        invalid.slice(0, 3).map((item) => `${item.id}: ${item.reason}`).join(
          "; ",
        )
      }). Those pages are in the next copy.`,
    );
  }
  $("org-reply-result").textContent = parts.join(" ");
  await renderBatch(batch);
}

/** The first click asks; the second one discards. */
function confirmDiscard(button) {
  if (button.dataset.sure) return true;
  button.dataset.sure = "1";
  button.textContent = "Discard all answers?";
  return false;
}

function resetDiscard(id, label) {
  $(id).textContent = label;
  delete $(id).dataset.sure;
}

/** Toasts are behind the dialog, so the button itself confirms. */
export function confirmOnButton(button, message) {
  const label = button.dataset.label ||= button.textContent;
  button.textContent = message;
  clearTimeout(Number(button.dataset.timer));
  button.dataset.timer = setTimeout(() => button.textContent = label, 1600);
}

/** Wires this feature's controls; called once at startup. */
export function initOrganize() {
  const onClick = (id, action) =>
    $(id).addEventListener(
      "click",
      (event) => runAction(event.currentTarget, action),
    );

  for (const id of ["org-scope-new", "org-scope-all"]) {
    $(id).addEventListener("change", refreshStart);
  }
  $("org-all-libraries").addEventListener("click", () => {
    const all = activeWorkspaces();
    orgState.libraries = new Set(
      chosenLibraries().length === all.length ? [] : all.map((ws) => ws.id),
    );
    renderLibraryPicker();
    refreshStart();
  });
  onClick("org-continue", startRun);
  onClick(
    "org-review-local",
    () => openReview({ workspaceIds: chosenLibraries() }),
  );
  onClick("org-resume", () => openOrganizeRun(openBatchRun().id));
  onClick("org-discard-open", async () => {
    if (!confirmDiscard($("org-discard-open"))) return;
    await discardRun(openBatchRun().id);
    renderOpenRun();
  });

  onClick("org-copy-request", async () => {
    await navigator.clipboard.writeText($("org-request").textContent);
    confirmOnButton($("org-copy-request"), "Copied");
  });
  onClick("org-connect", openConnectAiDialog);
  onClick("org-use-paste", showPaste);
  onClick("org-copy-batch", async () => {
    await navigator.clipboard.writeText(pastePrompt);
    confirmOnButton($("org-copy-batch"), "Copied");
  });
  onClick("org-check-reply", checkReply);
  onClick("org-review-partial", () => openReview({ runId: orgState.runId }));
  for (const id of ["org-discard", "org-discard-review"]) {
    onClick(id, async () => {
      if (!confirmDiscard($(id))) return;
      await discardRun(orgState.runId);
      $("organize-dialog").close();
    });
  }

  $("organize-dialog").addEventListener("close", () => {
    clearTimeout(pollTimer);
    orgState.runId = null;
    loadOrganizeRuns().catch(report);
  });
}
