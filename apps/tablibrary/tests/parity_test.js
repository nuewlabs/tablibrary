// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// The Rust service checks the same cases in integration_test.rs.
import assert from "node:assert/strict";
import parity from "./fixtures/parity.json" with { type: "json" };
import {
  canonicalUrlKey,
  detectExactDuplicates,
  isSearchEngineHost,
} from "../organizer.js";
import { filterAndRankTabs } from "../query.js";

Deno.test("canonical URL keys match the shared parity cases", () => {
  for (const { name, url, key } of parity.canonicalUrlKey) {
    assert.equal(canonicalUrlKey(url), key, name);
  }
});

Deno.test("search engine hosts match the shared parity cases", () => {
  for (const { host, expected } of parity.searchEngineHost) {
    assert.equal(isSearchEngineHost(host), expected, host);
  }
});

Deno.test("search results and ranking match the shared parity cases", () => {
  const { pages, cases } = parity.search;
  for (const { name, query, ids } of cases) {
    const found = filterAndRankTabs(pages, query).map((hit) =>
      hit.tab.libraryId
    );
    assert.deepEqual(found, ids, name);
  }
});

Deno.test("duplicate keepers match the shared parity cases", () => {
  for (const { name, pages, duplicates, uniqueIds } of parity.exactDuplicates) {
    const { exactDuplicates, uniqueTabs } = detectExactDuplicates(pages);
    assert.deepEqual(
      exactDuplicates.map((d) => ({
        libraryId: d.libraryId,
        duplicateOf: d.duplicateOfLibraryId,
        reason: d.reason,
      })),
      duplicates,
      name,
    );
    assert.deepEqual(uniqueTabs.map((tab) => tab.libraryId), uniqueIds, name);
  }
});
