// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

Deno.test("published privacy page follows the canonical policy", async () => {
  const source = await Deno.readTextFile(join(ROOT, "PRIVACY.md"));
  const published = await Deno.readTextFile(
    join(ROOT, "site/privacy/index.md"),
  );
  assert.equal(published, source);
});

Deno.test("site social preview uses the prepared Open Graph image", async () => {
  const layout = await Deno.readTextFile(
    join(ROOT, "site/_layouts/default.html"),
  );
  const source = await Deno.readFile(
    join(ROOT, "ops/store/assets/06-open-graph-card.jpg"),
  );
  const published = await Deno.readFile(join(ROOT, "site/assets/og-card.jpg"));
  assert.match(layout, /\/assets\/og-card\.jpg/);
  assert.deepEqual(published, source);
});

Deno.test("site pages contain no remote runtime assets", async () => {
  const siteRoot = join(ROOT, "site");
  for await (const entry of Deno.readDir(siteRoot)) {
    if (!entry.isFile || !/\.(html|md|css)$/.test(entry.name)) continue;
    const text = await Deno.readTextFile(join(siteRoot, entry.name));
    assert.doesNotMatch(text, /<script\b|<link\b[^>]+(?:fonts\.|cdn\.)/i);
    assert.doesNotMatch(text, /@import\s+url\(\s*["']?https?:/i);
  }
  const css = await Deno.readTextFile(join(siteRoot, "assets/site.css"));
  assert.doesNotMatch(css, /url\(\s*["']?https?:/i);
});
