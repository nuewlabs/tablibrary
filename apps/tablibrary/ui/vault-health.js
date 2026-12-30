// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Password health: weak, reused, and missing one-time codes, computed by the
// server in the unlocked session and grouped here by library, plus logins on
// sites that accept a passkey instead. An on-demand breach check adds
// passwords found in known data breaches; its results stay in memory. Logins
// with a password problem get a Change password button that opens the site.

import { changePasswordUrl, pageForLogin } from "./change-password.js";
import { el, toast } from "./dom.js";
import { iconSvg } from "./icons.js";
import { openSingleTab } from "./opening.js";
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
  { id: "breached", label: "Breached" },
  { id: "weak", label: "Weak" },
  { id: "reused", label: "Reused" },
  { id: "totp", label: "No one-time code" },
  { id: "passkey", label: "Passkey available" },
];
const PASSWORD_ISSUES = ["breached", "weak", "reused"];

const healthState = {
  findings: [],
  issue: "",
  workspaceId: "",
  // Entry id → { count, updatedAt } from the last breach check, or null
  // before one runs. A result is dropped once its login is edited.
  breaches: null,
  // Ids of logins whose site was opened to change the password.
  changing: new Set(),
};

function breachCountOf(finding) {
  const result = healthState.breaches?.get(finding.id);
  return result && result.updatedAt === finding.updatedAt ? result.count : 0;
}

function issuesOf(finding) {
  const issues = [];
  if (breachCountOf(finding) > 0) issues.push("breached");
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
      updatedAt: entry?.updatedAt || "",
      label: entry?.label || "",
      username: entry?.username || "",
      url,
      host: hostOf(url),
      linkedPageIds: entry?.linkedPageIds || [],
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
  const shown = ISSUES.filter(({ id }) =>
    id !== "breached" || healthState.breaches
  );
  const buttons = shown.map(({ id, label }) => {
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

function openForLogin(finding, url) {
  const linked = new Set(finding.linkedPageIds);
  const page = pageForLogin(
    finding.url,
    (state.allTabs || []).filter((tab) => linked.has(tab.libraryId)),
    healthState.workspaceId,
  );
  return openSingleTab({ ...page, url });
}

function buildChangeNote(finding) {
  const note = el(
    "p",
    "vault-form-hint vh-note",
    "Save the new password here once the site accepts it. Page not found? ",
  );
  const signIn = el("button", "link-btn", "Open the sign-in page");
  signIn.type = "button";
  signIn.dataset.act = "sign-in";
  signIn.addEventListener("click", () => openForLogin(finding, finding.url));
  note.append(signIn);
  return note;
}

function buildChangeButton(finding, row) {
  const url = changePasswordUrl(finding.url);
  if (!url || !finding.issues.some((id) => PASSWORD_ISSUES.includes(id))) {
    return null;
  }
  const button = el("button", "button small vh-change", "Change password");
  button.type = "button";
  button.dataset.act = "change";
  button.dataset.tip = `Open ${finding.host}'s change-password page`;
  button.setAttribute(
    "aria-label",
    `Change password for ${
      finding.username || finding.label || "saved login"
    } on ${finding.host}`,
  );
  button.addEventListener("click", () => {
    if (!healthState.changing.has(finding.id)) {
      healthState.changing.add(finding.id);
      row.append(buildChangeNote(finding));
    }
    openForLogin(finding, url);
  });
  return button;
}

function buildRow(finding) {
  const row = el("li", "vh-row");
  row.dataset.entryId = finding.id;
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
  if (finding.issues.includes("breached")) {
    const count = breachCountOf(finding);
    const pill = el(
      "span",
      "notes-meta-pill is-warn",
      `Breached ×${count.toLocaleString()}`,
    );
    pill.dataset.tip =
      `Seen ${count.toLocaleString()} times in known data breaches. Change it everywhere you use it.`;
    pills.append(pill);
  }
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
  const change = buildChangeButton(finding, row);

  const edit = el("button", "app-pw-icon");
  edit.type = "button";
  edit.dataset.act = "edit";
  edit.dataset.tip = "Edit login";
  edit.setAttribute("aria-label", "Edit login");
  edit.append(iconSvg("edit"));
  edit.addEventListener(
    "click",
    () => openVaultEntryDialog({ kind: finding.kind, entryId: finding.id }),
  );
  row.append(meta, ...(change ? [change] : []), edit);
  if (change && healthState.changing.has(finding.id)) {
    row.append(buildChangeNote(finding));
  }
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

/**
 * The extension may have saved a new password while the site was open, so the
 * report refreshes on return, keeping the focused control.
 */
async function refreshAfterChange() {
  if (
    !healthState.changing.size || !vaultUiState.unlocked ||
    !$("vault-health-dialog").open
  ) return;
  const act = document.activeElement?.dataset.act;
  const id = document.activeElement?.closest(".vh-row")?.dataset.entryId;
  await reloadHealth();
  if (!id || document.activeElement !== document.body) return;
  [...$("vh-list").children].find((row) => row.dataset.entryId === id)
    ?.querySelector(`[data-act="${act}"]`)?.focus();
}

function setBreachNote(text) {
  const note = $("vh-breach-note");
  note.textContent = text;
  note.hidden = !text;
}

async function runBreachCheck() {
  if (!state.credStatus?.breachCheck) {
    setBreachNote(
      "The breach check is off. Turn it on in Vault settings to compare your passwords with Have I Been Pwned.",
    );
    return;
  }
  const button = $("vh-breach-check");
  button.disabled = true;
  button.textContent = "Checking…";
  setBreachNote("");
  try {
    const result = await vaultApi("/api/vault/breach-check", {});
    const byId = new Map(healthState.findings.map((f) => [f.id, f]));
    healthState.breaches = new Map(
      (result?.entries || []).map((
        { id, breachCount },
      ) => [id, { count: breachCount, updatedAt: byId.get(id)?.updatedAt }]),
    );
    for (const finding of healthState.findings) {
      finding.issues = issuesOf(finding);
    }
    const checked = healthState.breaches.size;
    const breached = healthState.findings.filter((f) =>
      f.issues.includes("breached")
    ).length;
    healthState.issue = breached ? "breached" : healthState.issue;
    renderWorkspaceSelect();
    renderHealth();
    setBreachNote(
      checked
        ? `Checked ${checked} ${
          checked === 1 ? "password" : "passwords"
        } with Have I Been Pwned. ${
          breached
            ? `${breached} found in known breaches.`
            : "None found in known breaches."
        }`
        : "No saved passwords to check.",
    );
  } catch (error) {
    setBreachNote(error.message);
  } finally {
    button.disabled = false;
    button.textContent = "Check for breaches";
  }
}

function resetHealth() {
  healthState.issue = "";
  healthState.findings = [];
  healthState.breaches = null;
  healthState.changing.clear();
  setBreachNote("");
  $("vh-list").replaceChildren();
}

export function openVaultHealthDialog() {
  ensureVaultUnlockedThen(async () => {
    resetHealth();
    await reloadHealth();
    const dlg = $("vault-health-dialog");
    if (!dlg.open) dlg.showModal();
  });
}

export function initVaultHealth() {
  $("vh-breach-check").addEventListener("click", runBreachCheck);
  $("vh-workspace").addEventListener("change", (event) => {
    healthState.workspaceId = event.target.value;
    renderHealth();
  });
  $("vault-entry-dialog").addEventListener("close", () => {
    if ($("vault-health-dialog").open) reloadHealth();
  });
  globalThis.addEventListener("focus", refreshAfterChange);
  $("vault-health-dialog").addEventListener("close", () => {
    // The event can arrive after the dialog was opened again.
    if (!$("vault-health-dialog").open) resetHealth();
  });
}
