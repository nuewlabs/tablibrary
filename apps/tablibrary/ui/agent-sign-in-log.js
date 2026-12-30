// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// The log of sign-ins AI agents asked for: who asked, for which page and
// login, and how it ended.

import { el, toast } from "./dom.js";
import { signInOutcome } from "./sign-in-outcome.js";
import { $ } from "./state.js";
import { vaultApi } from "./vault-ui.js";

function siteName(origin) {
  try {
    return new URL(origin).hostname;
  } catch {
    return "";
  }
}

function buildRow(item) {
  const row = el("li", "vh-row");
  const meta = el("div", "login-card-meta");
  const title = el("span", "login-card-title");
  const outcome = signInOutcome(item);
  title.append(el("span", "login-card-title-text", item.pageTitle));
  const pills = el("div", "notes-meta-pills");
  pills.append(
    el("span", `notes-meta-pill ${outcome.tone}`.trim(), outcome.text),
  );
  const site = siteName(item.origin);
  meta.append(
    title,
    el(
      "span",
      "login-card-sub",
      [
        new Date(item.startedEpoch * 1000).toLocaleString(),
        item.agent,
        `Login: ${item.entryLabel}`,
        site === item.pageTitle ? "" : site,
      ].filter(Boolean).join(" · "),
    ),
  );
  meta.append(pills);
  if (item.reason) meta.append(el("span", "vault-form-hint", item.reason));
  row.append(meta);
  return row;
}

export async function openAgentSignInLog() {
  let items;
  try {
    const res = await vaultApi("/api/vault/agent-sign-ins/list", {});
    items = res?.signIns || [];
  } catch (error) {
    toast(error.message);
    return;
  }
  $("al-list").replaceChildren(...items.map(buildRow));
  $("al-list").hidden = !items.length;
  $("al-empty").hidden = items.length > 0;
  const dlg = $("agent-log-dialog");
  if (!dlg.open) dlg.showModal();
}

export function initAgentSignInLog() {
  $("vault-agent-log-open").addEventListener("click", openAgentSignInLog);
}
