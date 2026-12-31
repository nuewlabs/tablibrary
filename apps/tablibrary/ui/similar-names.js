// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Category names that seem to mean the same thing: merging them, sharing
// them, or keeping them apart. The server finds them without AI.

import { renameImpact } from "../shared-categories.js";
import {
  apiRequest,
  applySavedLibrary,
  handleForm,
  setBusy,
  showDialog,
} from "./data.js";
import { count, el, inLibraries } from "./dom.js";
import { $, state } from "./state.js";
import { workspaceById } from "./workspaces.js";

export async function fetchSimilarNames() {
  const { suggestions } = await apiRequest("/api/organize/names", {
    fallbackError: "Unable to look for similar names.",
  });
  return suggestions;
}

function describeUses(item, target) {
  const libraries = [...new Set(item.uses.map((use) => use.workspaceId))];
  const names = libraries.map((id) => workspaceById(id)?.name || id);
  let profileChanges = 0;
  let moving = 0;
  for (const use of item.uses) {
    if (use.name === target) continue;
    const impact = renameImpact(
      state.data,
      [use.workspaceId],
      use.name,
      target,
    );
    moving += impact.pages;
    profileChanges += impact.profileChanges;
  }
  return {
    text: [
      moving ? `Renames ${count(moving, "page")}` : "No pages change",
      names.length > 3 ? inLibraries(names.length) : names.join(", "),
      profileChanges
        ? `${
          count(profileChanges, "page")
        } will open in a different browser profile`
        : "",
    ].filter(Boolean).join(" · "),
    title: names.join(", "),
  };
}

/**
 * One suggestion as a checkbox row. The row keeps its suggestion and chosen
 * name, which `readNameChoices` collects.
 */
export function buildNameRow(item, onChange = () => {}) {
  const row = el("div", "diff-row name-row");
  const checkbox = el("input");
  checkbox.type = "checkbox";
  checkbox.checked = true;
  const shares = item.shared || item.share;
  const merged = item.uses.some((use) => use.name !== item.name);
  checkbox.setAttribute(
    "aria-label",
    merged ? `Merge into ${item.name}` : `Share ${item.name}`,
  );
  checkbox.addEventListener("change", onChange);

  const body = el("span", "body");
  const top = el("span", "diff-row-top");
  const meta = el("span", "diff-row-meta");
  const from = [...new Set(item.uses.map((use) => use.name))];
  let target = () => item.name;

  if (from.length > 1 || from[0] !== item.name) {
    top.append(
      el("span", "diff-row-title", from.join(", ")),
      el("span", "", "→"),
    );
  }
  if (item.variants.length > 1) {
    const select = el("select", "cred-select name-keep");
    select.setAttribute("aria-label", `Name to keep for ${from.join(", ")}`);
    for (const name of item.variants) {
      const option = el("option", "", name);
      option.value = name;
      select.append(option);
    }
    select.value = item.name;
    target = () => select.value;
    select.addEventListener("change", () => {
      checkbox.setAttribute("aria-label", `Merge into ${select.value}`);
      renderMeta();
      onChange();
    });
    top.append(select);
  } else {
    top.append(el("strong", "diff-row-title", item.name));
  }
  if (shares) {
    top.append(
      el("span", "diff-badge new-cat", item.shared ? "Shared" : "Share"),
    );
  }

  function renderMeta() {
    const { text, title } = describeUses(item, target());
    meta.textContent = text;
    meta.title = title;
  }
  renderMeta();
  body.append(top, meta);
  row.append(checkbox, body);
  row.nameChoice = () => ({
    checked: checkbox.checked,
    choice: { name: target(), share: item.share, uses: item.uses },
  });
  return row;
}

/** The checked rows to accept, and the unchecked ones to keep apart. */
export function readNameChoices(container) {
  const accept = [];
  const decline = [];
  for (const row of container.querySelectorAll(".name-row")) {
    const { checked, choice } = row.nameChoice();
    (checked ? accept : decline).push(choice);
  }
  return { accept, decline };
}

function openWith(suggestions) {
  $("similar-names-error").textContent = "";
  $("similar-names-list").replaceChildren(
    ...suggestions.map((item) => buildNameRow(item)),
  );
  $("similar-names-list").hidden = !suggestions.length;
  $("similar-names-note").hidden = !suggestions.length;
  $("similar-names-apply").hidden = !suggestions.length;
  $("similar-names-empty").hidden = suggestions.length > 0;
  showDialog("similar-names-dialog");
}

export async function openSimilarNamesDialog() {
  openWith(await fetchSimilarNames());
}

/** After sharing a category, offers the names that mean the same. */
export async function offerSimilarNames(name) {
  const similar = (await fetchSimilarNames()).filter((item) =>
    item.shared && item.name === name
  );
  if (similar.length) openWith(similar);
}

/** Wires this feature's controls; called once at startup. */
export function initSimilarNames() {
  handleForm(
    "similar-names-form",
    "similar-names-dialog",
    "similar-names-error",
    async () => {
      const { accept, decline } = readNameChoices($("similar-names-list"));
      setBusy(true);
      try {
        const saved = await apiRequest("/api/organize/names", {
          method: "POST",
          auth: true,
          body: { version: state.version, accept, decline },
          fallbackError: "Unable to update the names.",
          conflictMessage:
            "The library changed somewhere else. Reload, then try again.",
        });
        applySavedLibrary(
          saved,
          accept.length
            ? `Updated ${count(accept.length, "category", "categories")}`
            : "Names stay as they are",
          { undoable: accept.length > 0 },
        );
      } finally {
        setBusy(false);
      }
    },
  );
}
