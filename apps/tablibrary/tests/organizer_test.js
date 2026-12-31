// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import {
  canonicalUrlKey,
  findPageByUrl,
  isImportPreselected,
  uniqueByCanonicalUrl,
} from "../organizer.js";

Deno.test("canonicalUrlKey normalizes protocol, host case, trailing slashes, and tracking params while preserving meaningful params", () => {
  assert.equal(
    canonicalUrlKey(
      "http://Example.COM:80/docs/guide/?utm_source=x&id=2&fbclid=123",
    ),
    "https://example.com/docs/guide?id=2",
  );
  assert.equal(
    canonicalUrlKey("http://Example.COM:80/docs/guide/?utm_source=x&id=2"),
    canonicalUrlKey("https://example.com/docs/guide?id=2&gclid=999"),
  );
  assert.notEqual(
    canonicalUrlKey("https://example.com/watch?v=111"),
    canonicalUrlKey("https://example.com/watch?v=222"),
  );
  assert.equal(canonicalUrlKey("chrome://extensions"), "chrome://extensions");
});

Deno.test("isImportPreselected checks web pages only and leaves browser, extension, file, and TabLibrary pages unchecked", () => {
  const origin = "http://127.0.0.1:8765";
  assert.equal(isImportPreselected("https://example.com/a", origin), true);
  assert.equal(isImportPreselected("http://localhost:3000/", origin), true);
  for (
    const url of [
      "chrome://extensions",
      "chrome-extension://abcdefghijklmnop/popup.html",
      "about:blank",
      "file:///tmp/a.html",
      "http://127.0.0.1:8765/ws/all",
      "not a url",
    ]
  ) {
    assert.equal(isImportPreselected(url, origin), false, url);
  }
});

Deno.test("findPageByUrl matches a saved page in the same library by canonical URL", () => {
  const tabs = [
    {
      libraryId: "a",
      workspaceId: "work",
      url: "https://Docs.Example.test/guide/",
    },
    {
      libraryId: "b",
      workspaceId: "home",
      url: "https://docs.example.test/other",
    },
  ];
  assert.equal(
    findPageByUrl(tabs, "work", "http://docs.example.test/guide?utm_source=x")
      ?.libraryId,
    "a",
  );
  assert.equal(
    findPageByUrl(tabs, "home", "https://docs.example.test/guide"),
    null,
  );
  assert.equal(
    findPageByUrl(tabs, "work", "https://docs.example.test/guide", {
      excludeId: "a",
    }),
    null,
  );
  assert.equal(findPageByUrl(tabs, "work", ""), null);
});

Deno.test("uniqueByCanonicalUrl keeps the first of each page open in several tabs", () => {
  const tabs = [
    { id: 1, url: "https://example.test/a" },
    { id: 2, url: "https://example.test/a/?fbclid=1" },
    { id: 3, url: "https://example.test/b" },
  ];
  assert.deepEqual(uniqueByCanonicalUrl(tabs).map((tab) => tab.id), [1, 3]);
});
