// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import {
  addSharedCategory,
  categoryUsage,
  isSharedCategory,
  matchSharedCategory,
  MAX_SHARED_CATEGORIES,
  renameCategoryInWorkspace,
  renameImpact,
  sharedCategories,
  stopSharingCategory,
  updateSharedCategory,
} from "../shared-categories.js";

const WORK = { browserId: "chrome", profileId: "Work" };
const HOME = { browserId: "chrome", profileId: "Home" };

const page = (libraryId, workspaceId, category, extra = {}) => ({
  libraryId,
  workspaceId,
  category,
  tags: [],
  ...extra,
});

/** Two libraries: "a" has both names in use, "b" only the old one. */
function library() {
  return {
    schemaVersion: 1,
    workspaces: [
      {
        id: "a",
        name: "Client A",
        categoryOrder: ["Email", "Docs", "Plans", "Documentation"],
        pinnedCategories: ["Docs"],
        categoryOpenTargets: { Docs: WORK },
      },
      {
        id: "b",
        name: "Client B",
        categoryOrder: ["Docs", "Email"],
        categoryOpenTargets: { Docs: HOME },
      },
    ],
    groups: [],
    tabs: [
      page("1", "a", "Docs"),
      page("2", "a", "Docs", { openTarget: HOME }),
      page("3", "a", "Documentation"),
      page("4", "b", "Docs"),
      page("5", "b", "Email"),
    ],
    sharedCategories: [
      { name: "Docs", description: "Guides", otherNames: ["Manuals"] },
    ],
  };
}

Deno.test("a category is shared by exact name and matched by other names", () => {
  const data = library();
  assert.equal(isSharedCategory(data, "Docs"), true);
  assert.equal(isSharedCategory(data, "docs"), false);
  assert.equal(matchSharedCategory(data, " docs ").name, "Docs");
  assert.equal(matchSharedCategory(data, "MANUALS").name, "Docs");
  assert.equal(matchSharedCategory(data, "Email"), null);
  assert.equal(matchSharedCategory(data, ""), null);
  assert.deepEqual(categoryUsage(data, "Docs"), {
    pages: 3,
    workspaceIds: ["a", "b"],
  });
});

Deno.test("adding and stopping leave every page in place", () => {
  const data = library();
  const before = structuredClone(data.tabs);
  addSharedCategory(data, {
    name: " Email ",
    description: " ",
    otherNames: ["Mail", "mail", "", "email"],
  });
  assert.deepEqual(sharedCategories(data)[1], {
    name: "Email",
    otherNames: ["Mail"],
  });
  stopSharingCategory(data, "Email");
  stopSharingCategory(data, "Docs");
  assert.equal("sharedCategories" in data, false);
  assert.deepEqual(data.tabs, before);
});

Deno.test("names that are reserved, taken, or over a limit are refused", () => {
  const data = library();
  const cases = [
    [{ name: "" }, /required/],
    [{ name: "x".repeat(161) }, /160 characters/],
    [{ name: "inbox" }, /built-in/],
    [{ name: "Email", otherNames: ["needs review"] }, /built-in/],
    [{ name: "DOCS" }, /“Docs” is already shared/],
    [{ name: "Manuals" }, /already another name for “Docs”/],
    [{ name: "Email", otherNames: ["docs"] }, /already shared/],
    [{ name: "Email", description: "x".repeat(161) }, /160 characters/],
    [
      {
        name: "Email",
        otherNames: Array.from({ length: 11 }, (_, n) => `n${n}`),
      },
      /at most 10/,
    ],
  ];
  for (const [input, expected] of cases) {
    assert.throws(() => addSharedCategory(data, input), expected);
  }
  assert.equal(sharedCategories(data).length, 1);
  data.sharedCategories = Array.from(
    { length: MAX_SHARED_CATEGORIES },
    (_, n) => ({ name: `Topic ${n}` }),
  );
  assert.throws(() => addSharedCategory(data, { name: "Email" }), /at most 40/);
});

Deno.test("renaming everywhere keeps pins, order, and profile settings", () => {
  const data = library();
  const entry = updateSharedCategory(data, "Docs", { name: "Documentation" });
  assert.deepEqual(entry, {
    name: "Documentation",
    description: "Guides",
    otherNames: ["Manuals", "Docs"],
  });
  assert.deepEqual(data.tabs.map((tab) => tab.category), [
    "Documentation",
    "Documentation",
    "Documentation",
    "Documentation",
    "Email",
  ]);
  const [a, b] = data.workspaces;
  // A merge takes the earlier position, keeps the pin, and keeps the
  // destination's inherited profile. A plain rename carries the setting over.
  assert.deepEqual(a.categoryOrder, ["Email", "Documentation", "Plans"]);
  assert.deepEqual(a.pinnedCategories, ["Documentation"]);
  assert.equal(a.categoryOpenTargets, undefined);
  assert.deepEqual(b.categoryOrder, ["Documentation", "Email"]);
  assert.deepEqual(b.categoryOpenTargets, { Documentation: HOME });
});

Deno.test("changing only details, case, or back to an old name works", () => {
  const data = library();
  updateSharedCategory(data, "Docs", {
    name: "Docs",
    description: "",
    otherNames: [],
  });
  assert.deepEqual(sharedCategories(data), [{ name: "Docs" }]);
  updateSharedCategory(data, "Docs", { name: "DOCS" });
  assert.deepEqual(sharedCategories(data), [{ name: "DOCS" }]);
  assert.equal(categoryUsage(data, "DOCS").pages, 3);
  updateSharedCategory(data, "DOCS", { name: "Guides" });
  updateSharedCategory(data, "Guides", { name: "DOCS" });
  assert.deepEqual(sharedCategories(data), [
    { name: "DOCS", otherNames: ["Guides"] },
  ]);
  assert.throws(
    () => updateSharedCategory(data, "Gone", { name: "X" }),
    /no longer shared/,
  );
});

Deno.test("renaming in one library leaves the others and the list alone", () => {
  const data = library();
  assert.equal(renameCategoryInWorkspace(data, "b", "Docs", "Papers"), 1);
  assert.equal(data.tabs[3].category, "Papers");
  assert.equal(data.tabs[0].category, "Docs");
  assert.deepEqual(data.workspaces[1].categoryOrder, ["Papers", "Email"]);
  assert.equal(isSharedCategory(data, "Docs"), true);
  assert.equal(isSharedCategory(data, "Papers"), false);
});

Deno.test("the rename preview counts merges and browser profile changes", () => {
  const data = library();
  assert.deepEqual(renameImpact(data, ["a", "b"], "Docs", "Documentation"), {
    pages: 3,
    libraries: 2,
    merges: 1,
    // Page 2 has its own profile setting, so only page 1 changes.
    profileChanges: 1,
  });
  assert.equal(renameImpact(data, ["a", "b"], "Docs", "Docs").pages, 0);
});
