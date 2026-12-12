// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  normalizeLibrary,
  readJsonLibrary,
} from "../../apps/tablibrary/server.js";

const demoPath = fileURLToPath(new URL("./demo-library.json", import.meta.url));
const planPath = fileURLToPath(
  new URL("./demo-organization-plan.json", import.meta.url),
);

Deno.test("demo library loads with three workspaces and enough synthetic pages", async () => {
  const raw = await readJsonLibrary(demoPath);
  const data = normalizeLibrary(raw);

  assert.equal(data.workspaces.length, 3);
  assert.equal(data.tabs.length, 37);
  assert.equal(data.tabs.filter((page) => page.notesMarkdown).length, 3);
  assert.ok(
    data.tabs.filter((page) => page.category === "Needs Review").length >= 3,
  );
  assert.ok(data.tabs.some((page) => page.category === "Pinned"));
  assert.ok(data.tabs.every((page) => page.url.startsWith("https://")));

  const baseUrls = data.tabs.map((page) => {
    const url = new URL(page.url);
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  });
  assert.ok(new Set(baseUrls).size < baseUrls.length);
});

Deno.test("demo organization plan refers only to synthetic page IDs", async () => {
  const library = JSON.parse(await Deno.readTextFile(demoPath));
  const plan = JSON.parse(await Deno.readTextFile(planPath));
  const ids = new Set(library.tabs.map((page) => page.libraryId));
  const referencedIds = [
    ...plan.updates.map((update) => update.id),
    ...plan.removals.map((removal) => removal.id),
  ];

  assert.equal(plan.schemaVersion, 1);
  assert.ok(plan.summary);
  assert.ok(referencedIds.every((id) => ids.has(id)));
  assert.ok(plan.removals.every((removal) => removal.reason));
});
