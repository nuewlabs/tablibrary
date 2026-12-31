// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// The organize runs the server keeps, and the banner that says when one is
// ready to review.

import { apiRequest } from "./data.js";
import { inLibraries, report } from "./dom.js";
import { openOrganizeRun } from "./organize.js";
import { $, state } from "./state.js";

/** Runs whose banner was closed; they stay available under Organize. */
const quietRuns = new Set();

const readyRuns = () =>
  state.organizeRuns.filter((run) => run.ready && !quietRuns.has(run.id));

function renderBanner() {
  const [run, ...others] = readyRuns();
  $("organize-banner").hidden = !run;
  if (!run) return;
  const where = run.libraries.length === 1
    ? `“${run.libraries[0].name}”`
    : inLibraries(run.libraries.length);
  $("organize-banner-message").textContent = others.length
    ? `${others.length + 1} sets of AI suggestions are ready to review`
    : `AI suggestions for ${where} are ready to review`;
}

/** The run handed out batch by batch, of which there is at most one. */
export function openBatchRun() {
  return state.organizeRuns.find((run) => run.kind === "batches") || null;
}

export async function loadOrganizeRuns() {
  const result = await apiRequest("/api/organize", {
    fallbackError: "Unable to read organize runs.",
  });
  state.organizeRuns = result.runs;
  state.aiClient = result.client;
  renderBanner();
  return result;
}

export async function discardRun(id) {
  try {
    await apiRequest(`/api/organize/runs/${encodeURIComponent(id)}`, {
      method: "DELETE",
      auth: true,
      fallbackError: "Unable to discard the run.",
    });
  } catch (error) {
    // Already applied or discarded somewhere else.
    if (error.status !== 404) throw error;
  }
  await loadOrganizeRuns();
}

/** Wires this feature's controls; called once at startup. */
export function initOrganizeRuns() {
  $("organize-banner-review").addEventListener("click", () => {
    const [run] = readyRuns();
    if (run) openOrganizeRun(run.id).catch(report);
  });
  $("organize-banner-close").addEventListener("click", () => {
    for (const run of readyRuns()) quietRuns.add(run.id);
    renderBanner();
  });
  // An AI app can finish while this window is in the background.
  globalThis.addEventListener("focus", () => {
    if (state.data) {
      loadOrganizeRuns().catch((error) => console.error(error));
    }
  });
}
