// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import {
  applyOrganizationPlan,
  BATCH_THRESHOLD,
  buildBatches,
  buildFixPrompt,
  buildOrganizationPrompt,
  canonicalUrlKey,
  DEFAULT_BATCH_SIZE,
  detectDomainClusters,
  detectExactDuplicates,
  extractJsonFromReply,
  filterTabsForPreset,
  findPageByUrl,
  isImportPreselected,
  isSearchEngineHost,
  parseAndValidatePlan,
  sanitizePage,
  uniqueByCanonicalUrl,
} from "../organizer.js";

function sampleTabs() {
  return [
    {
      libraryId: "id-1",
      workspaceId: "work",
      title: "Kubernetes Architecture",
      url: "http://K8S.io/docs/concepts/?utm_source=newsletter&id=42",
      category: "Needs Review",
      tags: [],
      groupId: -1,
    },
    {
      libraryId: "id-2",
      workspaceId: "work",
      title: "Kubernetes Concepts Docs",
      url: "https://k8s.io/docs/concepts?id=42&fbclid=abc123/",
      category: "Infrastructure",
      tags: ["k8s", "docs"],
      groupId: -1,
    },
    {
      libraryId: "id-3",
      workspaceId: "work",
      title: "Rust Book",
      url: "https://doc.rust-lang.org/book/?token=secret-abc#ch01",
      category: "Needs Review",
      tags: ["rust"],
      groupId: 7,
      extraProp: "keep-me",
    },
    {
      libraryId: "id-4",
      workspaceId: "work",
      title: "Rust Language Guide Mirror",
      url: "https://mirror.example.org/rust-book",
      category: "Inbox",
      tags: [],
      groupId: -1,
    },
  ];
}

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

Deno.test("detectExactDuplicates prefers pinned, categorized, tagged keepers and excludes exact dupes from uniqueTabs", () => {
  const tabs = [
    {
      libraryId: "dup-unpinned",
      workspaceId: "work",
      title: "Guide",
      url: "http://docs.example.test/start/?utm_medium=social",
      category: "Needs Review",
      tags: [],
      groupId: -1,
    },
    {
      libraryId: "keeper-pinned",
      workspaceId: "work",
      title: "Guide",
      url: "https://docs.example.test/start",
      category: "Pinned",
      tags: ["guide"],
      groupId: -1,
    },
    {
      libraryId: "other-page",
      workspaceId: "work",
      title: "Other",
      url: "https://docs.example.test/other",
      category: "Inbox",
      tags: [],
      groupId: -1,
    },
  ];

  const { exactDuplicates, uniqueTabs } = detectExactDuplicates(tabs);
  assert.equal(exactDuplicates.length, 1);
  assert.equal(exactDuplicates[0].libraryId, "dup-unpinned");
  assert.equal(exactDuplicates[0].duplicateOfLibraryId, "keeper-pinned");
  assert.equal(exactDuplicates[0].source, "exact");
  assert.deepEqual(
    uniqueTabs.map((t) => t.libraryId),
    ["keeper-pinned", "other-page"],
  );
});

Deno.test("sanitizePage strips query strings and hashes by default, and includes them only when disabled", () => {
  const tab = sampleTabs()[2];
  const groupNames = new Map([[7, "Systems Programming"]]);
  const stripped = sanitizePage(tab, 0, { stripQuery: true, groupNames });
  assert.deepEqual(stripped, {
    id: 0,
    title: "Rust Book",
    host: "doc.rust-lang.org",
    path: "/book/",
    category: "Needs Review",
    tags: ["rust"],
    group: "Systems Programming",
  });
  assert.ok(!JSON.stringify(stripped).includes("secret-abc"));
  assert.ok(!JSON.stringify(stripped).includes("ch01"));

  const legacyPinned = { ...sampleTabs()[1], pinned: true };
  assert.equal(Object.hasOwn(sanitizePage(legacyPinned, 0), "pinned"), false);

  const unstripped = sanitizePage(tab, 0, { stripQuery: false });
  assert.equal(unstripped.path, "/book/?token=secret-abc#ch01");
});

Deno.test("buildOrganizationPrompt supports presets, privacy stripping, and buildBatches splits large workspaces", () => {
  const tabs = sampleTabs();
  const triage = filterTabsForPreset(tabs, "triage");
  assert.equal(triage.length, 3);

  const built = buildOrganizationPrompt({
    workspaceName: "Work",
    tabs: triage,
    existingCategories: ["Infrastructure", "Engineering"],
    existingTags: ["rust", "k8s"],
    presetId: "triage",
    options: { stripQuery: true, customNote: "Use short lowercase tags" },
  });

  assert.equal(built.pageCount, 3);
  assert.ok(!built.prompt.includes("secret-abc"));
  assert.ok(built.prompt.includes("Use short lowercase tags"));
  assert.ok(built.estimatedTokens > 20);

  const dedupeOnlyPrompt = buildOrganizationPrompt({
    workspaceName: "Work",
    tabs,
    presetId: "dedupe-tag",
  }).prompt;
  assert.ok(dedupeOnlyPrompt.includes("existing category UNCHANGED"));

  const small = Array.from(
    { length: BATCH_THRESHOLD },
    (_, i) => ({ libraryId: `s-${i}` }),
  );
  assert.equal(buildBatches(small).length, 1);

  const large = Array.from(
    { length: BATCH_THRESHOLD + 5 },
    (_, i) => ({ libraryId: `l-${i}` }),
  );
  const batches = buildBatches(large);
  assert.equal(batches.length, 2);
  assert.equal(batches[0].length, DEFAULT_BATCH_SIZE);
  assert.equal(batches[1].length, BATCH_THRESHOLD + 5 - DEFAULT_BATCH_SIZE);
});

Deno.test("extractJsonFromReply handles raw JSON, markdown fences, prose wrappers, and rejects garbage", () => {
  const raw = '{"schemaVersion":1,"summary":"ok","updates":[],"removals":[]}';
  assert.equal(extractJsonFromReply(raw).ok, true);

  const fenced =
    `Here is the plan:\n\`\`\`json\n${raw}\n\`\`\`\nHope this helps!`;
  const fromFence = extractJsonFromReply(fenced);
  assert.equal(fromFence.ok, true);
  assert.equal(fromFence.value.summary, "ok");

  const proseWrapped =
    `Sure! Here you go: {"schemaVersion":1,"summary":"a {b}","updates":[],"removals":[]} Done.`;
  const fromProse = extractJsonFromReply(proseWrapped);
  assert.equal(fromProse.ok, true);
  assert.equal(fromProse.value.summary, "a {b}");

  assert.equal(extractJsonFromReply("No JSON here at all").ok, false);
});

Deno.test("initial and repair prompts share the complete JSON output contract", () => {
  const { prompt } = buildOrganizationPrompt({
    workspaceName: "Work",
    tabs: sampleTabs(),
  });
  const fixPrompt = buildFixPrompt("Invalid plan");
  const contract = fixPrompt.split("Error: Invalid plan\n\n")[1];
  assert.ok(contract);
  assert.ok(prompt.includes(contract));
  assert.ok(contract.includes('Always include "schemaVersion": 1'));
  assert.ok(contract.includes('both "updates" and "removals" arrays'));
  assert.ok(contract.includes("Use []"));
  assert.ok(contract.includes("integer ID from the original pages array"));
  assert.ok(contract.includes("never null"));
  assert.ok(!prompt.includes('"duplicateOf": null'));
  assert.ok(contract.includes("itself or another removed page"));
  assert.ok(contract.includes("at most 160 characters"));
  assert.ok(contract.includes('"tags" array of concise strings'));
  assert.ok(
    prompt.lastIndexOf("Return ONLY the JSON plan object") >
      prompt.indexOf("Pages (4):"),
  );
});

Deno.test("initiative grouping takes precedence over domains without changing locked categories", () => {
  for (const presetId of ["cleanup", "triage", "regroup"]) {
    const { prompt } = buildOrganizationPrompt({
      workspaceName: "Work",
      tabs: sampleTabs(),
      presetId,
    });
    assert.ok(prompt.includes("shared initiative, project, or objective"));
    assert.ok(prompt.includes("even across different domains and tools"));
    assert.ok(prompt.includes("Initiative grouping takes priority"));
    assert.ok(prompt.includes("do not invent initiative names"));
    assert.ok(prompt.includes("NEVER change a"));
    assert.ok(prompt.includes("Related pages are not necessarily duplicates"));
  }
  const { prompt } = buildOrganizationPrompt({
    workspaceName: "Work",
    tabs: sampleTabs(),
    presetId: "dedupe-tag",
  });
  assert.ok(prompt.includes("existing category UNCHANGED"));
  assert.ok(
    !prompt.includes("Give pages for the same identifiable initiative"),
  );
});

Deno.test("parseAndValidatePlan validates bounds, prevents chained removals, enforces dedupe-tag, and builds fixPrompt on failure", () => {
  const tabs = sampleTabs();
  const tabsById = new Map(tabs.map((t) => [t.libraryId, t]));
  const indexToLibraryId = tabs.map((t) => t.libraryId);

  const validReply = JSON.stringify({
    schemaVersion: 1,
    summary: "Organized Rust docs and flagged mirror.",
    updates: [
      { id: 2, category: "Engineering", tags: ["#Rust", "rust", "book"] },
      // No-op update should move into unchangedCount
      { id: 1, category: "Infrastructure", tags: ["k8s", "docs"] },
    ],
    removals: [
      { id: 3, duplicateOf: 2, reason: "Mirror of official Rust Book" },
    ],
  });

  const parsed = parseAndValidatePlan(validReply, {
    indexToLibraryId,
    tabsById,
    exactDuplicates: [],
    presetId: "cleanup",
    existingCategories: ["Infrastructure"],
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.plan.updates.length, 1);
  assert.equal(parsed.plan.updates[0].libraryId, "id-3");
  assert.equal(parsed.plan.updates[0].newCategory, "Engineering");
  assert.deepEqual(parsed.plan.updates[0].newTags, ["Rust", "book"]);
  assert.equal(parsed.plan.updates[0].isNewCategory, true);
  assert.deepEqual(parsed.plan.newCategories, ["Engineering"]);
  assert.equal(parsed.plan.removals.length, 1);
  assert.equal(parsed.plan.removals[0].duplicateOfLibraryId, "id-3");
  assert.equal(parsed.plan.unchangedCount, 2); // 1 explicit no-op + 1 omitted (id 0)

  // dedupe-tag preset preserves existing categories even if AI tries changing them
  const dedupeResult = parseAndValidatePlan(validReply, {
    indexToLibraryId,
    tabsById,
    presetId: "dedupe-tag",
    existingCategories: ["Infrastructure"],
  });
  assert.equal(dedupeResult.ok, true);
  assert.equal(dedupeResult.plan.updates[0].newCategory, "Needs Review");
  assert.equal(dedupeResult.plan.updates[0].categoryChanged, false);

  // Invalid bounds -> ok: false with actionable fixPrompt
  const outOfRange = parseAndValidatePlan(
    JSON.stringify({
      schemaVersion: 1,
      updates: [{ id: 99, category: "X", tags: [] }],
    }),
    { indexToLibraryId, tabsById },
  );
  assert.equal(outOfRange.ok, false);
  assert.ok(outOfRange.fixPrompt.includes("schemaVersion"));

  // Chained removal -> rejected
  const chained = parseAndValidatePlan(
    JSON.stringify({
      schemaVersion: 1,
      removals: [
        { id: 1, duplicateOf: 0, reason: "dup" },
        { id: 3, duplicateOf: 1, reason: "dup of removed" },
      ],
    }),
    { indexToLibraryId, tabsById },
  );
  assert.equal(chained.ok, false);
});

Deno.test("organizer plans never remove or recategorize Pinned pages but may retag them", () => {
  const tabs = sampleTabs();
  tabs[1].category = "Pinned";
  const tabsById = new Map(tabs.map((t) => [t.libraryId, t]));
  const indexToLibraryId = tabs.map((t) => t.libraryId);

  const parsed = parseAndValidatePlan(
    JSON.stringify({
      schemaVersion: 1,
      updates: [{ id: 1, category: "Infrastructure", tags: ["k8s"] }],
      removals: [{ id: 1, duplicateOf: null, reason: "junk" }],
    }),
    { indexToLibraryId, tabsById, presetId: "cleanup" },
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.plan.removals.length, 0);
  assert.equal(parsed.plan.updates[0].newCategory, "Pinned");
  assert.deepEqual(parsed.plan.updates[0].newTags, ["k8s"]);

  const { nextData, removedCount } = applyOrganizationPlan(
    {
      schemaVersion: 1,
      workspaces: [{ id: "work", name: "Work" }],
      groups: [],
      tabs,
    },
    "work",
    {
      removeIds: ["id-2"],
      updates: [{
        libraryId: "id-2",
        newCategory: "Infrastructure",
        newTags: ["k8s"],
      }],
    },
  );
  assert.equal(removedCount, 0);
  const pinned = nextData.tabs.find((t) => t.libraryId === "id-2");
  assert.equal(pinned.category, "Pinned");
  assert.deepEqual(pinned.tags, ["k8s"]);
});

Deno.test("applyOrganizationPlan mutates only category and tags in target workspace and preserves all other fields", () => {
  const otherWsTab = {
    libraryId: "other-ws-1",
    workspaceId: "personal",
    title: "Personal Page",
    url: "https://personal.test/",
    category: "Needs Review",
    tags: [],
    groupId: -1,
  };
  const libraryData = {
    schemaVersion: 1,
    workspaces: [
      { id: "work", name: "Work", archived: false },
      { id: "personal", name: "Personal", archived: false },
    ],
    groups: [{ id: 7, title: "Rust", color: "orange" }],
    tabs: [...sampleTabs(), otherWsTab],
  };

  const { nextData, removedCount, updatedCount } = applyOrganizationPlan(
    libraryData,
    "work",
    {
      removeIds: ["id-4", "other-ws-1"],
      updates: [
        {
          libraryId: "id-3",
          newCategory: "Engineering",
          newTags: ["rust", "book"],
        },
      ],
    },
  );

  assert.equal(removedCount, 1);
  assert.equal(updatedCount, 1);
  assert.equal(nextData.tabs.length, 4);

  const updated = nextData.tabs.find((t) => t.libraryId === "id-3");
  assert.equal(updated.category, "Engineering");
  assert.deepEqual(updated.tags, ["rust", "book"]);
  assert.equal(
    updated.url,
    "https://doc.rust-lang.org/book/?token=secret-abc#ch01",
  );
  assert.equal(updated.title, "Rust Book");
  assert.equal(updated.groupId, 7);
  assert.equal(updated.extraProp, "keep-me");

  // Unselected/other workspace page remains completely untouched
  assert.deepEqual(
    nextData.tabs.find((t) => t.libraryId === "other-ws-1"),
    otherWsTab,
  );
});

Deno.test("detectDomainClusters and prompts group functional tools, cluster Jira domains, and exclude Google search", () => {
  assert.equal(isSearchEngineHost("www.google.com"), true);
  assert.equal(isSearchEngineHost("google.co.uk"), true);
  assert.equal(isSearchEngineHost("perplexity.ai"), true);
  assert.equal(isSearchEngineHost("jira.company.test"), false);

  const tabs = [
    {
      libraryId: "j1",
      title: "OPS-1",
      url: "https://jira.company.test/browse/OPS-1",
      category: "Needs Review",
      tags: [],
    },
    {
      libraryId: "j2",
      title: "OPS-2",
      url: "https://jira.company.test/browse/OPS-2",
      category: "Needs Review",
      tags: [],
    },
    {
      libraryId: "j3",
      title: "OPS-3",
      url: "https://jira.company.test/browse/OPS-3",
      category: "Needs Review",
      tags: [],
    },
    {
      libraryId: "g1",
      title: "rust - Google Search",
      url: "https://www.google.com/search?q=rust",
      category: "Needs Review",
      tags: [],
    },
    {
      libraryId: "g2",
      title: "sql - Google Search",
      url: "https://www.google.com/search?q=sql",
      category: "Needs Review",
      tags: [],
    },
    {
      libraryId: "g3",
      title: "git - Google Search",
      url: "https://www.google.com/search?q=git",
      category: "Needs Review",
      tags: [],
    },
    {
      libraryId: "m1",
      title: "Inbox - Gmail",
      url: "https://mail.google.com/mail/",
      category: "Needs Review",
      tags: [],
    },
    {
      libraryId: "m2",
      title: "Outlook",
      url: "https://outlook.office.com/mail/",
      category: "Needs Review",
      tags: [],
    },
  ];

  const clusters = detectDomainClusters(tabs, 3);
  assert.deepEqual(clusters, [{ host: "jira.company.test", count: 3 }]);

  const topicPrompt = buildOrganizationPrompt({
    workspaceName: "Work",
    tabs,
    presetId: "cleanup",
    options: { groupWebSearches: false },
  }).prompt;
  assert.ok(topicPrompt.includes("jira.company.test (3)"));
  assert.ok(topicPrompt.includes('Gmail, Outlook, Fastmail -> "Email"'));
  assert.ok(topicPrompt.includes('NEVER create a "Google"'));

  const savedSearchesPrompt = buildOrganizationPrompt({
    workspaceName: "Work",
    tabs,
    existingCategoryCounts: [{ name: "Infrastructure", count: 12 }],
    presetId: "cleanup",
    options: {
      groupWebSearches: true,
      flagJunkTabs: true,
      batchInfo: { current: 2, total: 3 },
    },
  }).prompt;
  assert.ok(savedSearchesPrompt.includes('"Saved Searches"'));
  assert.ok(savedSearchesPrompt.includes("Infrastructure (12)"));
  assert.ok(
    savedSearchesPrompt.includes("NEVER repeat the page's category name"),
  );
  assert.ok(savedSearchesPrompt.includes('"Misc"'));
  assert.ok(savedSearchesPrompt.includes("SSO/login prompts"));
  assert.ok(savedSearchesPrompt.includes("Multi-batch consistency"));

  const noRemovalsPrompt = buildOrganizationPrompt({
    workspaceName: "Work",
    tabs,
    presetId: "cleanup",
    options: { detectSemanticDuplicates: false, flagJunkTabs: false },
  }).prompt;
  assert.ok(noRemovalsPrompt.includes('return "removals": []'));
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
