// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Login import from browser and password-manager CSV exports. The server
// previews rows without passwords; importing re-sends the same file with the
// chosen rows and the saved page each one links to.

import { el, toast } from "./dom.js";
import { showLogins } from "./logins-view.js";
import { render } from "./render.js";
import { $, state } from "./state.js";
import {
  ensureVaultUnlockedThen,
  refreshVaultEntriesInApp,
  renderPageCredentialPanels,
  vaultApi,
} from "./vault-ui.js";

const importState = {
  csv: "",
  rows: [],
  selected: new Set(),
};

function pageForOrigin(origin) {
  if (!origin) return null;
  const tabs = (state.allTabs || []).filter((tab) => {
    try {
      return new URL(tab.url).origin === origin;
    } catch {
      return false;
    }
  });
  return tabs.find((tab) => tab.workspaceId === state.workspaceId) ||
    tabs[0] || null;
}

function resetImport() {
  importState.csv = "";
  importState.rows = [];
  importState.selected.clear();
  $("vi-file").value = "";
  $("vi-list").replaceChildren();
  $("vi-summary").textContent = "";
  $("vi-left-out").hidden = true;
  $("vi-error").textContent = "";
  updateCommitButton();
}

function updateCommitButton() {
  const count = importState.selected.size;
  const btn = $("vi-commit");
  btn.disabled = count === 0;
  btn.textContent = count === 1 ? "Import 1 login" : `Import ${count} logins`;
}

function buildRow(row) {
  const item = el("li", "vh-row vi-row");
  const label = el("label", "vi-row-label");
  const check = document.createElement("input");
  check.type = "checkbox";
  check.checked = importState.selected.has(row.line);
  check.disabled = row.status !== "new";
  check.addEventListener("change", () => {
    if (check.checked) importState.selected.add(row.line);
    else importState.selected.delete(row.line);
    updateCommitButton();
  });

  const meta = el("div", "login-card-meta");
  const title = el("span", "login-card-title");
  title.append(
    el("span", "login-card-title-text", row.username || row.label),
  );
  meta.append(title);
  const page = pageForOrigin(row.origin);
  const host = row.origin ? new URL(row.origin).hostname : "";
  const sub = [
    row.username && row.label !== row.username ? row.label : "",
    page ? `Links to ${page.title || page.url}` : host,
  ].filter(Boolean).join(" · ");
  if (sub) meta.append(el("span", "login-card-sub", sub));

  const pills = el("div", "notes-meta-pills");
  if (row.status === "duplicate") {
    pills.append(el("span", "notes-meta-pill", "Already saved"));
  } else if (row.status === "invalid") {
    pills.append(el("span", "notes-meta-pill is-warn", row.error));
  }
  if (row.hasTotp) {
    pills.append(el("span", "notes-meta-pill is-ok", "One-time code"));
  }
  if (!row.hasPassword && row.status === "new") {
    pills.append(el("span", "notes-meta-pill", "No password"));
  }
  if (row.otherOrigins.length) {
    const hosts = row.otherOrigins.map((origin) => new URL(origin).hostname);
    pills.append(
      el("span", "notes-meta-pill", `Also fills on ${hosts.join(", ")}`),
    );
  }
  for (const warning of row.warnings) {
    pills.append(el("span", "notes-meta-pill is-warn", warning));
  }
  if (pills.childElementCount) meta.append(pills);
  label.append(check, meta);
  item.append(label);
  return item;
}

/** What the file holds that importing leaves behind, or "". */
function leftOutText({ skippedNotes, skippedOther, unusedColumns }) {
  const items = [
    skippedNotes === 1 ? "1 secure note" : "",
    skippedNotes > 1 ? `${skippedNotes} secure notes` : "",
    skippedOther === 1 ? "1 item that isn't a login" : "",
    skippedOther > 1 ? `${skippedOther} items that aren't logins` : "",
    unusedColumns.length
      ? `${unusedColumns.length === 1 ? "column" : "columns"} ${
        unusedColumns.join(", ")
      }`
      : "",
  ].filter(Boolean);
  return items.length ? `Not imported: ${items.join(" · ")}` : "";
}

function renderPreview(preview) {
  const count = (status) =>
    importState.rows.filter((r) => r.status === status).length;
  const parts = [
    `${preview.format} export`,
    `${count("new")} new`,
    count("duplicate") ? `${count("duplicate")} already saved` : "",
    count("invalid") ? `${count("invalid")} can't import` : "",
  ].filter(Boolean);
  $("vi-summary").textContent = parts.join(" · ");
  const leftOut = leftOutText(preview);
  $("vi-left-out").textContent = leftOut;
  $("vi-left-out").hidden = !leftOut;
  $("vi-list").replaceChildren(...importState.rows.map(buildRow));
  updateCommitButton();
}

async function previewFile(file) {
  resetImport();
  try {
    const csv = await file.text();
    const res = await vaultApi("/api/vault/import/preview", { csv });
    importState.csv = csv;
    importState.rows = res.rows || [];
    for (const row of importState.rows) {
      if (row.status === "new") importState.selected.add(row.line);
    }
    renderPreview(res);
  } catch (error) {
    $("vi-error").textContent = error.message;
  }
}

async function commitImport() {
  const rows = importState.rows
    .filter((r) => importState.selected.has(r.line))
    .map((r) => ({
      line: r.line,
      bindPageId: pageForOrigin(r.origin)?.libraryId || null,
    }));
  $("vi-commit").disabled = true;
  try {
    const res = await vaultApi("/api/vault/import/commit", {
      csv: importState.csv,
      rows,
    });
    if (res?.status) state.credStatus = res.status;
    await refreshVaultEntriesInApp();
    render();
    renderPageCredentialPanels();
    $("vault-import-dialog").close();
    const unlinked = rows.filter((row) => !row.bindPageId).length;
    toast(
      `Imported ${res.imported} ${
        res.imported === 1 ? "login" : "logins"
      } · delete the CSV file`,
      unlinked
        ? {
          label: `View ${unlinked} without a page`,
          onClick: () => showLogins({ filter: "without-page" }),
        }
        : null,
    );
  } catch (error) {
    $("vi-error").textContent = error.message;
    updateCommitButton();
  }
}

export function openVaultImportDialog() {
  ensureVaultUnlockedThen(() => {
    resetImport();
    const dlg = $("vault-import-dialog");
    if (!dlg.open) dlg.showModal();
  });
}

export function initVaultImport() {
  $("vi-choose").addEventListener("click", () => $("vi-file").click());
  $("vi-file").addEventListener("change", (event) => {
    const file = event.target.files?.[0];
    if (file) previewFile(file);
  });
  $("vi-commit").addEventListener("click", () => commitImport());
  $("vault-import-dialog").addEventListener("close", resetImport);
  $("vault-import-open").addEventListener("click", () => {
    $("vault-settings-dialog").close();
    openVaultImportDialog();
  });
}
