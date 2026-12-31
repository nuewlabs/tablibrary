// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Reviewing what an AI and the app itself suggest, in groups. Only what is
// checked here changes, all in one save with one Undo.

import { apiRequest, applySavedLibrary, setBusy } from "./data.js";
import { count, el, inLibraries } from "./dom.js";
import { iconSvg } from "./icons.js";
import { orgState, showOrganizeScreen } from "./organize.js";
import { loadOrganizeRuns } from "./organize-runs.js";
import { canShareCategories } from "./shared-categories.js";
import { buildNameRow, readNameChoices } from "./similar-names.js";
import { $, state } from "./state.js";
import { workspaceById } from "./workspaces.js";

/** Pages drawn at once in an opened group; the rest are one click away. */
const PAGES_SHOWN = 100;

let current = null;

function pageMeta(item, { showFrom = true } = {}) {
  const meta = el("span", "diff-row-meta");
  const parts = [
    current.review.libraries.length > 1 &&
    (workspaceById(item.workspaceId)?.name || item.workspaceId),
    item.host,
    showFrom && `from ${item.from}`,
    item.duplicateOf && `same as “${item.duplicateOf}”`,
    item.reason,
    item.tags &&
    (item.tags.length
      ? item.tags.map((tag) => `#${tag}`).join(" ")
      : "tags cleared"),
  ].filter(Boolean);
  meta.append(el("span", "", parts.join(" · ")));
  if (item.profileChange) {
    meta.append(
      el("span", "diff-badge warn", "Opens in another browser profile"),
    );
  }
  return meta;
}

function pageRow(item, selected, onChange, options) {
  const row = el(selected ? "label" : "div", "diff-row");
  const body = el("span", "body");
  const title = el("span", "diff-row-title", item.title);
  title.title = item.title;
  const top = el("span", "diff-row-top");
  top.append(title);
  body.append(top, pageMeta(item, options));
  if (selected) {
    const box = el("input");
    box.type = "checkbox";
    box.checked = selected.has(item.libraryId);
    box.addEventListener("change", () => {
      if (box.checked) selected.add(item.libraryId);
      else selected.delete(item.libraryId);
      onChange();
    });
    row.append(box);
  }
  row.append(body);
  return row;
}

/**
 * Pages behind one line. With `selected`, the line's checkbox covers every
 * page and each page has its own. Pages are drawn when the group opens.
 */
function pageGroup({ title, badge, items, selected, control, options }) {
  const group = el("details", "org-group");
  const summary = el("summary");
  const box = selected && el("input");
  if (box) {
    box.type = "checkbox";
    box.setAttribute("aria-label", `All pages in ${title}`);
    box.addEventListener("change", () => {
      for (const { libraryId } of items) {
        if (box.checked) selected.add(libraryId);
        else selected.delete(libraryId);
      }
      if (group.open) draw();
      changed();
    });
    summary.append(box);
  }
  const name = el("span", "org-group-title", title);
  name.title = title;
  summary.append(name);
  if (badge) summary.append(el("span", "diff-badge new-cat", badge));
  const total = el("span", "org-group-count");
  if (items.some((item) => item.profileChange)) {
    summary.append(el("span", "diff-badge warn", "Browser profile changes"));
  }
  summary.append(total);
  if (control) summary.append(control);
  const chevron = iconSvg("caret");
  chevron.classList.add("org-group-caret");
  summary.append(chevron);

  const list = el("div", "org-group-pages");
  let shown = PAGES_SHOWN;
  function draw() {
    list.replaceChildren(
      ...items.slice(0, shown).map((item) =>
        pageRow(item, selected, changed, options)
      ),
    );
    if (items.length > shown) {
      const more = el(
        "button",
        "link-btn",
        `Show ${Math.min(PAGES_SHOWN, items.length - shown)} more`,
      );
      more.type = "button";
      more.addEventListener("click", () => {
        shown += PAGES_SHOWN;
        draw();
      });
      list.append(more);
    }
  }
  function changed() {
    const on = selected
      ? items.filter((item) => selected.has(item.libraryId)).length
      : 0;
    if (box) {
      box.checked = on === items.length;
      box.indeterminate = on > 0 && on < items.length;
    }
    total.textContent = selected && on < items.length
      ? `${on} of ${count(items.length, "page")}`
      : count(items.length, "page");
    updateReviewApply();
  }
  group.addEventListener("toggle", () => group.open && draw());
  changed();
  group.append(summary, list);
  return group;
}

/** Where a proposed category goes: this library, shared, existing, or skip. */
function newCategoryControl(item) {
  const select = el("select", "cred-select org-new-choice");
  select.setAttribute("aria-label", `What to do with ${item.name}`);
  const add = (parent, value, text) => {
    const option = el("option", "", text);
    option.value = value;
    parent.append(option);
  };
  const libraries = new Set(item.pages.map((page) => page.workspaceId)).size;
  add(
    select,
    "local",
    libraries > 1 ? `Create in ${inLibraries(libraries)}` : "Create",
  );
  if (canShareCategories()) add(select, "shared", "Create as shared");
  add(select, "skip", "Don’t create");
  if (item.existing.length) {
    const group = el("optgroup");
    group.label = "Use instead";
    for (const name of item.existing) add(group, `existing:${name}`, name);
    select.append(group);
  }
  select.value = item.suggestShared && canShareCategories()
    ? "shared"
    : "local";
  current.choices.set(item.name, select.value);
  select.addEventListener("change", () => {
    current.choices.set(item.name, select.value);
    updateReviewApply();
  });
  return select;
}

function section(title, note, children) {
  const box = el("section", "diff-section");
  const head = el("div", "diff-head");
  head.append(el("h3", "", title));
  box.append(head);
  if (note) box.append(el("p", "field-note", note));
  const list = el("div", "org-groups");
  list.append(...children);
  box.append(list);
  return box;
}

function buildSections({ review, pages, removals }) {
  const sections = [];
  if (review.names.length) {
    sections.push(section(
      "Names",
      "Categories that seem to mean the same. Unchecked ones stay apart and are not suggested again.",
      review.names.map((item) => buildNameRow(item, updateReviewApply)),
    ));
  }
  if (review.newCategories.length) {
    sections.push(section(
      "New",
      "Categories you do not have yet.",
      review.newCategories.map((item) =>
        pageGroup({
          title: item.name,
          items: item.pages,
          selected: pages,
          control: newCategoryControl(item),
        })
      ),
    ));
  }
  if (review.filing.length) {
    sections.push(section(
      "Filing",
      "",
      review.filing.map((group) =>
        pageGroup({
          title: group.category,
          badge: group.shared ? "Shared" : "",
          items: group.pages,
          selected: pages,
        })
      ),
    ));
  }
  const cleanup = [];
  if (review.exactDuplicates.length) {
    cleanup.push(pageGroup({
      title: "Remove exact duplicates",
      items: review.exactDuplicates,
      selected: removals,
    }));
  }
  if (review.suggestedRemovals.length) {
    cleanup.push(pageGroup({
      title: "Remove pages the AI suggests",
      items: review.suggestedRemovals,
      selected: removals,
    }));
  }
  if (cleanup.length) sections.push(section("Cleanup", "", cleanup));

  const staying = [];
  if (review.noClearFit.length) {
    staying.push(
      pageGroup({ title: "No clear fit", items: review.noClearFit }),
    );
  }
  if (review.changedSince.length) {
    staying.push(pageGroup({
      title: "Edited since the AI saw them",
      items: review.changedSince,
      options: { showFrom: false },
    }));
  }
  if (staying.length) {
    sections.push(section("Staying as they are", "", staying));
  }
  return sections;
}

/** What Apply will do, from the choices on screen. */
function decisions() {
  const { review, pages, removals, choices } = current;
  const { accept, decline } = readNameChoices($("org-review-groups"));
  const chosen = new Set(
    review.filing.flatMap((group) => group.pages)
      .map((item) => item.libraryId).filter((id) => pages.has(id)),
  );
  const newCategories = review.newCategories.map((item) => {
    const value = choices.get(item.name);
    if (value !== "skip") {
      for (const { libraryId } of item.pages) {
        if (pages.has(libraryId)) chosen.add(libraryId);
      }
    }
    return value.startsWith("existing:")
      ? {
        name: item.name,
        choice: "existing",
        into: value.slice("existing:".length),
      }
      : { name: item.name, choice: value };
  }).filter((item) =>
    // A name whose pages are all unchecked is not created either.
    review.newCategories.find((other) => other.name === item.name).pages.some((
      page,
    ) => chosen.has(page.libraryId))
  );
  return {
    acceptNames: accept,
    declineNames: decline,
    newCategories,
    pages: [...chosen],
    remove: [...removals],
  };
}

export function updateReviewApply() {
  if (!current || $("org-review").hidden) return;
  const { acceptNames, declineNames, pages, remove } = decisions();
  const changes = acceptNames.length + pages.length + remove.length;
  $("org-apply").textContent = changes
    ? `Apply ${count(changes, "change")}`
    : "Finish without changes";
  $("org-apply").disabled = state.busy ||
    (!changes && !declineNames.length && !current.source.runId);
}

/** Reviews a run, or what the app finds in these libraries without AI. */
export async function openReview(source) {
  const { review, run } = await apiRequest("/api/organize/review", {
    method: "POST",
    auth: true,
    body: source,
    fallbackError: "Unable to prepare the review.",
  });
  const ids = (items) => items.map((item) => item.libraryId);
  current = {
    source,
    review,
    choices: new Map(),
    pages: new Set([
      ...review.filing.flatMap((group) => ids(group.pages)),
      ...review.newCategories.flatMap((item) => ids(item.pages)),
    ]),
    // The AI's own removals start unchecked.
    removals: new Set(ids(review.exactDuplicates)),
  };
  orgState.runId = source.runId || null;
  showOrganizeScreen("review");
  const sections = buildSections(current);
  $("org-review-groups").replaceChildren(...sections);
  $("org-review-empty").hidden = sections.length > 0;
  $("org-review-sub").textContent = run
    ? `Suggestions for ${
      run.libraries.length === 1
        ? run.libraries[0].name
        : inLibraries(run.libraries.length)
    }. Uncheck anything you do not want.`
    : "Found without AI. Uncheck anything you do not want.";
  const waiting = run ? run.total - run.answered : 0;
  $("org-review-partial-note").hidden = !waiting;
  $("org-review-partial-note").textContent = waiting
    ? `${
      count(waiting, "page")
    } have no answer yet. Applying now ends the run without them.`
    : "";
  const several = review.inSeveralLibraries;
  $("org-review-several").hidden = !several;
  $("org-review-several").textContent = several
    ? `${count(several, "page")} ${
      several === 1 ? "is" : "are"
    } saved in more than one library, and ${
      several === 1 ? "stays" : "stay"
    } in each.`
    : "";
  $("org-review-several").title = review.inSeveralExamples.join("\n");
  updateReviewApply();
}

function describeApplied({ renamed, filed, removed, skipped }) {
  const parts = [
    renamed && `Renamed categories on ${count(renamed, "page")}`,
    filed && `Filed ${count(filed, "page")}`,
    removed && `Removed ${count(removed, "page")}`,
    skipped && `Skipped ${count(skipped, "page")} that changed`,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "Nothing changed";
}

async function apply() {
  setBusy(true);
  try {
    const { library, applied } = await apiRequest("/api/organize/apply", {
      method: "POST",
      auth: true,
      body: { ...current.source, decisions: decisions() },
      fallbackError: "Unable to apply the changes.",
    });
    $("organize-dialog").close();
    applySavedLibrary(library, describeApplied(applied), { undoable: true });
  } finally {
    setBusy(false);
  }
  await loadOrganizeRuns();
}

/** Wires this feature's controls; called once at startup. */
export function initOrganizeReview() {
  $("org-apply").addEventListener("click", async () => {
    $("org-error").textContent = "";
    try {
      await apply();
    } catch (error) {
      console.error(error);
      $("org-error").textContent = error.message;
    }
  });
}
