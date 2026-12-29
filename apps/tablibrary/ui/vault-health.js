// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Password health: weak, reused, and missing one-time codes, computed by the
// server in the unlocked session and grouped here by library, plus logins on
// sites that accept a passkey instead.

import { el, toast } from "./dom.js";
import { iconSvg } from "./icons.js";
import { loadPasskeySites, passkeySupportFor } from "./passkeys.js";
import { $, state } from "./state.js";
import {
  ensureVaultUnlockedThen,
  openVaultEntryDialog,
  refreshVaultEntriesInApp,
  vaultApi,
  vaultUiState,
} from "./vault-ui.js";

const ISSUES = [
  { id: "weak", label: "Weak" },
  { id: "reused", label: "Reused" },
  { id: "totp", label: "No one-time code" },
  { id: "passkey", label: "Passkey available" },
];

const healthState = {
  findings: [],
  issue: "",
  workspaceId: "",
};

function issuesOf(finding) {
  const issues = [];
  if (finding.strength === "weak") issues.push("weak");
  if (finding.reusedWith.length) issues.push("reused");
  if (finding.kind === "login" && finding.strength && !finding.hasTotp) {
    issues.push("totp");
  }
  if (finding.kind === "login" && finding.passkey?.signIn) {
    issues.push("passkey");
  }
  return issues;
}

function workspaceIdsFor(entry) {
  const byPage = new Map(
    (state.allTabs || []).map((tab) => [tab.libraryId, tab.workspaceId]),
  );
  return new Set(
    (entry?.linkedPageIds || []).map((id) => byPage.get(id)).filter(Boolean),
  );
}

async function loadFindings() {
  const [health, , passkeySites] = await Promise.all([
    vaultApi("/api/vault/health", {}),
    refreshVaultEntriesInApp(),
    loadPasskeySites(),
  ]);
  const byId = new Map(vaultUiState.entries.map((e) => [e.id, e]));
  healthState.findings = (health?.entries || []).map((finding) => {
    const entry = byId.get(finding.id);
    const url = entry?.loginUrl || entry?.approvedOrigins?.[0] || "";
    return {
      ...finding,
      kind: entry?.kind || "login",
      label: entry?.label || "",
      username: entry?.username || "",
      host: hostOf(url),
      passkey: passkeySupportFor(url, passkeySites),
      workspaceIds: workspaceIdsFor(entry),
      issues: [],
    };
  });
  for (const finding of healthState.findings) {
    finding.issues = issuesOf(finding);
  }
}

function hostOf(url) {
  try {
    return url ? new URL(url).hostname : "";
  } catch {
    return "";
  }
}

function inWorkspace(finding) {
  return !healthState.workspaceId ||
    finding.workspaceIds.has(healthState.workspaceId);
}

function renderWorkspaceSelect() {
  const select = $("vh-workspace");
  const options = [new Option("All libraries", "")];
  for (const ws of state.workspaces || []) {
    const count = healthState.findings.filter((f) =>
      f.issues.length && f.workspaceIds.has(ws.id)
    ).length;
    options.push(
      new Option(`${ws.name} · ${count} to review`, ws.id),
    );
  }
  select.replaceChildren(...options);
  select.value = healthState.workspaceId;
}

function renderSummary() {
  const scoped = healthState.findings.filter(inWorkspace);
  const buttons = ISSUES.map(({ id, label }) => {
    const count = scoped.filter((f) => f.issues.includes(id)).length;
    const btn = el("button", "vh-stat");
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(healthState.issue === id));
    btn.append(
      el("span", "vh-stat-count", String(count)),
      el("span", "vh-stat-label", label),
    );
    btn.addEventListener("click", () => {
      healthState.issue = healthState.issue === id ? "" : id;
      renderHealth();
    });
    return btn;
  });
  $("vh-summary").replaceChildren(...buttons);
}

function labelFor(id) {
  const f = healthState.findings.find((x) => x.id === id);
  return f ? (f.username || f.label || "another login") : "another login";
}

function buildRow(finding) {
  const row = el("li", "vh-row");
  const meta = el("div", "login-card-meta");
  const title = el("span", "login-card-title");
  title.append(
    el(
      "span",
      "login-card-title-text",
      finding.username || finding.label || "Saved login",
    ),
  );
  meta.append(title);
  const sub = [
    finding.username && finding.label !== finding.username ? finding.label : "",
    finding.host,
  ].filter(Boolean).join(" · ");
  if (sub) meta.append(el("span", "login-card-sub", sub));

  const pills = el("div", "notes-meta-pills");
  if (finding.issues.includes("weak")) {
    pills.append(el("span", "notes-meta-pill is-warn", "Weak password"));
  } else if (finding.strength === "fair") {
    pills.append(el("span", "notes-meta-pill", "Fair password"));
  }
  if (finding.issues.includes("reused")) {
    const pill = el(
      "span",
      "notes-meta-pill is-warn",
      `Reused ×${finding.reusedWith.length + 1}`,
    );
    pill.dataset.tip = `Same password as ${
      finding.reusedWith.map(labelFor).join(", ")
    }`;
    pills.append(pill);
  }
  if (finding.issues.includes("totp")) {
    pills.append(el("span", "notes-meta-pill", "No one-time code"));
  }
  if (finding.issues.includes("passkey")) {
    const pill = el("span", "notes-meta-pill", "Passkey available");
    pill.dataset.tip =
      `${finding.passkey.domain} lets you sign in with a passkey instead of this password`;
    pills.append(pill);
  }
  meta.append(pills);

  const edit = el("button", "app-pw-icon");
  edit.type = "button";
  edit.dataset.tip = "Edit login";
  edit.setAttribute("aria-label", "Edit login");
  edit.append(iconSvg("edit"));
  edit.addEventListener(
    "click",
    () => openVaultEntryDialog({ kind: finding.kind, entryId: finding.id }),
  );
  row.append(meta, edit);
  return row;
}

function renderHealth() {
  renderSummary();
  const rows = healthState.findings
    .filter(inWorkspace)
    .filter((f) =>
      healthState.issue ? f.issues.includes(healthState.issue) : f.issues.length
    )
    .sort((a, b) =>
      b.issues.length - a.issues.length ||
      (a.username || a.label).localeCompare(b.username || b.label)
    )
    .map(buildRow);
  $("vh-list").replaceChildren(...rows);
  const total = healthState.findings.filter((f) => f.strength).length;
  $("vh-empty").hidden = rows.length > 0;
  $("vh-empty").textContent = total
    ? "Nothing to review here."
    : "No saved passwords yet.";
}

async function reloadHealth() {
  try {
    await loadFindings();
    renderWorkspaceSelect();
    renderHealth();
  } catch (error) {
    toast(error.message);
  }
}

export function openVaultHealthDialog() {
  ensureVaultUnlockedThen(async () => {
    healthState.issue = "";
    await reloadHealth();
    const dlg = $("vault-health-dialog");
    if (!dlg.open) dlg.showModal();
  });
}

export function initVaultHealth() {
  $("vh-workspace").addEventListener("change", (event) => {
    healthState.workspaceId = event.target.value;
    renderHealth();
  });
  $("vault-entry-dialog").addEventListener("close", () => {
    if ($("vault-health-dialog").open) reloadHealth();
  });
  $("vault-health-dialog").addEventListener("close", () => {
    healthState.findings = [];
    $("vh-list").replaceChildren();
  });
}
