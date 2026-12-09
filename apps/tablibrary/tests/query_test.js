// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import {
  buildUrlCounts,
  extractQueryChips,
  filterAndRankTabs,
  formatOperatorValue,
  getOperatorContext,
  hostNameOf,
  noteMatchSnippet,
  parseStructuredQuery,
  removeQuerySpan,
  splitQueryTokens,
} from "../query.js";

const SAMPLE_TABS = [
  {
    libraryId: "p1",
    workspaceId: "default",
    title: "GitHub Actions Docs",
    url: "https://docs.github.com/en/actions",
    category: "Developer Tools",
    tags: ["ci", "docs"],
  },
  {
    libraryId: "p2",
    workspaceId: "default",
    title: "TabLibrary Issue Tracker",
    url: "https://www.github.com/acme/repo/issues/1",
    category: "Developer Tools",
    tags: ["issues", "stale"],
  },
  {
    libraryId: "p3",
    workspaceId: "default",
    title: "Quarterly Budget Draft",
    url: "https://docs.google.com/spreadsheets/d/1",
    category: "Needs Review",
    tags: ["finance"],
  },
  {
    libraryId: "p4",
    workspaceId: "default",
    title: "Quarterly Budget Copy",
    url: "https://docs.google.com/spreadsheets/d/1",
    category: "Pinned",
    tags: ["finance", "q4"],
  },
];

Deno.test("parseStructuredQuery parses operators, quoted values, negations, and URLs", () => {
  const parsed = parseStructuredQuery(
    'tag: ci, docs site:github.com -cat:"Needs Review" -is:stale -draft localhost:8765 "release notes"',
  );
  assert.deepEqual(parsed.tags, [["ci", "docs"]]);
  assert.deepEqual(parsed.sites, [["github.com"]]);
  assert.deepEqual(parsed.negCategories, [["needs review"]]);
  assert.deepEqual(parsed.negStates, [["stale"]]);
  assert.deepEqual(parsed.negWords, ["draft"]);
  assert.deepEqual(parsed.words, ["localhost:8765", "release notes"]);
  assert.equal(parsed.hasStructured, true);

  const negTag = parseStructuredQuery("-tag:stale,temp is:duplicates");
  assert.deepEqual(negTag.negTags, [["stale", "temp"]]);
  assert.deepEqual(negTag.states, [["dupe"]]);

  const spaced = parseStructuredQuery(
    'tag: ci site: github.com cat: "Needs Review" is: pinned -is: stale -site: google.com',
  );
  const compact = parseStructuredQuery(
    'tag:ci site:github.com cat:"Needs Review" is:pinned -is:stale -site:google.com',
  );
  assert.deepEqual(spaced, compact);

  const prose = parseStructuredQuery("what is: something");
  assert.deepEqual(prose.states, []);
  assert.deepEqual(prose.words, ["what", "is:", "something"]);

  const hashAndShort = parseStructuredQuery(
    '#chat,docs -#stale t:ops -t:temp #123 -#45 C# https://example.com/p#sec "#literal" # foo',
  );
  assert.deepEqual(hashAndShort.tags, [["chat", "docs"], ["ops"]]);
  assert.deepEqual(hashAndShort.negTags, [["stale"], ["temp"]]);
  assert.deepEqual(hashAndShort.words, [
    "#123",
    "c#",
    "https://example.com/p#sec",
    "#literal",
    "foo",
  ]);
  assert.deepEqual(hashAndShort.negWords, ["#45"]);
  assert.deepEqual(
    parseStructuredQuery("#chat,#docs").tags,
    [["chat", "docs"]],
  );
  assert.deepEqual(parseStructuredQuery("t: chat").tags, [["chat"]]);
});

Deno.test("filterAndRankTabs supports site:, cat:, is:, negation, and relevance ranking", () => {
  const bySite = filterAndRankTabs(SAMPLE_TABS, "site:github.com -is:stale");
  assert.deepEqual(bySite.map((r) => r.tab.libraryId), ["p1"]);

  const pinned = filterAndRankTabs(SAMPLE_TABS, "is:pinned");
  assert.deepEqual(pinned.map((r) => r.tab.libraryId), ["p4"]);

  const inReview = filterAndRankTabs(SAMPLE_TABS, 'cat:"Needs Review"');
  assert.deepEqual(inReview.map((r) => r.tab.libraryId), ["p3"]);

  const dupes = filterAndRankTabs(SAMPLE_TABS, "is:dupe -is:review");
  assert.deepEqual(dupes.map((r) => r.tab.libraryId), ["p4"]);

  const devShort = filterAndRankTabs(SAMPLE_TABS, "cat:developer");
  assert.deepEqual(devShort.map((r) => r.tab.libraryId), ["p1", "p2"]);

  const ranked = filterAndRankTabs(SAMPLE_TABS, "github");
  assert.deepEqual(ranked.map((r) => r.tab.libraryId), ["p1", "p2"]);
  assert.ok(ranked[0].score > ranked[1].score);

  assert.equal(hostNameOf("https://www.github.com/acme"), "github.com");
  assert.equal(
    buildUrlCounts(SAMPLE_TABS).get("https://docs.google.com/spreadsheets/d/1"),
    2,
  );
});

Deno.test("getOperatorContext detects active operators, quotes, lists, and negations", () => {
  assert.deepEqual(getOperatorContext("tag:"), {
    kind: "tag",
    negated: false,
    partial: "",
    replaceFrom: 4,
  });
  assert.deepEqual(getOperatorContext("tag: "), {
    kind: "tag",
    negated: false,
    partial: "",
    replaceFrom: 5,
  });
  assert.equal(getOperatorContext("tag:docs "), null);
  assert.deepEqual(getOperatorContext("tag:docs, "), {
    kind: "tag",
    negated: false,
    partial: "",
    replaceFrom: 10,
  });
  assert.deepEqual(getOperatorContext("site:git"), {
    kind: "site",
    negated: false,
    partial: "git",
    replaceFrom: 5,
  });
  assert.deepEqual(getOperatorContext("-site: "), {
    kind: "site",
    negated: true,
    partial: "",
    replaceFrom: 7,
  });
  assert.deepEqual(getOperatorContext('cat:"Needs'), {
    kind: "cat",
    negated: false,
    partial: "needs",
    replaceFrom: 4,
  });
  assert.equal(getOperatorContext('cat:"Needs Review"'), null);
  assert.deepEqual(getOperatorContext('cat:"Needs Review", d'), {
    kind: "cat",
    negated: false,
    partial: "d",
    replaceFrom: 20,
  });
  assert.deepEqual(getOperatorContext("is:"), {
    kind: "is",
    negated: false,
    partial: "",
    replaceFrom: 3,
  });
  assert.deepEqual(getOperatorContext("-is:st"), {
    kind: "is",
    negated: true,
    partial: "st",
    replaceFrom: 4,
  });
  assert.deepEqual(getOperatorContext("-"), {
    kind: "negate",
    negated: true,
    partial: "",
    replaceFrom: 0,
  });
  assert.deepEqual(getOperatorContext("docs -"), {
    kind: "negate",
    negated: true,
    partial: "",
    replaceFrom: 5,
  });
  assert.equal(getOperatorContext("read-later"), null);
  assert.equal(getOperatorContext("what is: something"), null);

  assert.deepEqual(getOperatorContext("#"), {
    kind: "tag",
    negated: false,
    partial: "",
    replaceFrom: 1,
  });
  assert.deepEqual(getOperatorContext("#ch"), {
    kind: "tag",
    negated: false,
    partial: "ch",
    replaceFrom: 1,
  });
  assert.deepEqual(getOperatorContext("-#"), {
    kind: "tag",
    negated: true,
    partial: "",
    replaceFrom: 2,
  });
  assert.deepEqual(getOperatorContext("-#st"), {
    kind: "tag",
    negated: true,
    partial: "st",
    replaceFrom: 2,
  });
  assert.equal(getOperatorContext("#chat "), null);
  assert.deepEqual(getOperatorContext("#chat,"), {
    kind: "tag",
    negated: false,
    partial: "",
    replaceFrom: 6,
  });
  assert.deepEqual(getOperatorContext("#chat,#d"), {
    kind: "tag",
    negated: false,
    partial: "d",
    replaceFrom: 7,
  });
  assert.equal(getOperatorContext("#123"), null);
  assert.equal(getOperatorContext("# "), null);
  assert.deepEqual(getOperatorContext("t:"), {
    kind: "tag",
    negated: false,
    partial: "",
    replaceFrom: 2,
  });
  assert.deepEqual(getOperatorContext("-t:c"), {
    kind: "tag",
    negated: true,
    partial: "c",
    replaceFrom: 3,
  });

  assert.equal(formatOperatorValue("Needs Review"), '"Needs Review"');
  assert.equal(formatOperatorValue("github.com"), "github.com");
});

Deno.test("extractQueryChips and removeQuerySpan expose and remove structured chips cleanly", () => {
  const q =
    '#chat -#stale site:github.com cat:"Needs Review" is:pinned -draft react #123';
  const chips = extractQueryChips(q);
  assert.deepEqual(
    chips.map((c) => ({
      kind: c.kind,
      negated: c.negated,
      label: c.label,
      dot: c.dot,
    })),
    [
      { kind: "tag", negated: false, label: "#chat", dot: null },
      { kind: "tag", negated: true, label: "-#stale", dot: null },
      { kind: "site", negated: false, label: "site: github.com", dot: null },
      {
        kind: "cat",
        negated: false,
        label: "Needs Review",
        dot: "Needs Review",
      },
      { kind: "is", negated: false, label: "is: pinned", dot: null },
      { kind: "word", negated: true, label: "-draft", dot: null },
    ],
  );

  // Removing site:github.com preserves everything else with single spaces
  const afterRemoveSite = removeQuerySpan(q, chips[2].start, chips[2].end);
  assert.equal(
    afterRemoveSite,
    '#chat -#stale cat:"Needs Review" is:pinned -draft react #123',
  );

  // Removing the first chip trims cleanly
  const afterRemoveFirst = removeQuerySpan(q, chips[0].start, chips[0].end);
  assert.equal(
    afterRemoveFirst,
    '-#stale site:github.com cat:"Needs Review" is:pinned -draft react #123',
  );

  assert.deepEqual(extractQueryChips("react what is: something #123"), []);

  const split = splitQueryTokens(
    '#chat site:github.com cat:"Needs Review" -draft react #123',
  );
  assert.deepEqual(
    split.chips.map((c) => ({ raw: c.raw, label: c.label, dot: c.dot })),
    [
      { raw: "#chat", label: "#chat", dot: null },
      { raw: "site:github.com", label: "site: github.com", dot: null },
      {
        raw: 'cat:"Needs Review"',
        label: "Needs Review",
        dot: "Needs Review",
      },
      { raw: "-draft", label: "-draft", dot: null },
    ],
  );
  assert.equal(split.remainder, "react #123");

  // lib: / ws: / -lib: support
  const libParsed = parseStructuredQuery(
    "lib:work,personal -ws:archive site:github.com",
  );
  assert.deepEqual(libParsed.libraries, [["work", "personal"]]);
  assert.deepEqual(libParsed.negLibraries, [["archive"]]);
  assert.deepEqual(libParsed.sites, [["github.com"]]);
  assert.equal(libParsed.hasStructured, true);

  const wsNames = new Map([["default", "Work Hub"], ["ws-2", "Personal"]]);
  const libFiltered = filterAndRankTabs(
    [
      { ...SAMPLE_TABS[0], workspaceId: "default" },
      { ...SAMPLE_TABS[1], workspaceId: "ws-2" },
    ],
    "lib:work -ws:personal",
    { workspaceNames: wsNames },
  );
  assert.deepEqual(libFiltered.map((r) => r.tab.libraryId), ["p1"]);
});

Deno.test("is:note and note: operators filter notes without affecting plain search ranking", () => {
  const tabsWithNotes = [
    {
      ...SAMPLE_TABS[0],
      notesMarkdown: "## Failover\nCheck primary replica lag before deploy.",
    },
    {
      ...SAMPLE_TABS[1],
      notesMarkdown: "   ",
    },
    {
      ...SAMPLE_TABS[2],
      notesMarkdown: "Quarterly billing reconciliation checklist",
    },
  ];

  // Plain search does not match text that appears only inside a page note.
  assert.deepEqual(
    filterAndRankTabs(tabsWithNotes, "replica").map((r) => r.tab.libraryId),
    [],
  );

  // Explicit is:note / -is:note and note: / -note: operators match accurately.
  assert.deepEqual(
    filterAndRankTabs(tabsWithNotes, "is:note").map((r) => r.tab.libraryId),
    ["p1", "p3"],
  );
  assert.deepEqual(
    filterAndRankTabs(tabsWithNotes, "-is:note").map((r) => r.tab.libraryId),
    ["p2"],
  );
  assert.deepEqual(
    filterAndRankTabs(tabsWithNotes, "note:replica").map((r) =>
      r.tab.libraryId
    ),
    ["p1"],
  );
  assert.deepEqual(
    filterAndRankTabs(tabsWithNotes, "is:note -note:replica").map((r) =>
      r.tab.libraryId
    ),
    ["p3"],
  );

  const noteChips = extractQueryChips('is:note note:"primary replica"');
  assert.deepEqual(
    noteChips.map((c) => ({ kind: c.kind, label: c.label })),
    [
      { kind: "is", label: "is: note" },
      { kind: "note", label: "note: primary replica" },
    ],
  );

  // is:login / -is:login uses non-secret client loginPageIds context
  const loginPageIds = new Set(["p1"]);
  assert.deepEqual(
    filterAndRankTabs(tabsWithNotes, "is:login", { loginPageIds }).map((r) =>
      r.tab.libraryId
    ),
    ["p1"],
  );
  assert.deepEqual(
    filterAndRankTabs(tabsWithNotes, "-is:login", { loginPageIds }).map((r) =>
      r.tab.libraryId
    ),
    ["p2", "p3"],
  );

  // is:secure and is:open use non-secret page ID sets
  const securePageIds = new Set(["p2"]);
  const openPageIds = new Set(["p3"]);
  assert.deepEqual(
    filterAndRankTabs(tabsWithNotes, "is:secure", { securePageIds }).map((r) =>
      r.tab.libraryId
    ),
    ["p2"],
  );
  assert.deepEqual(
    filterAndRankTabs(tabsWithNotes, "-is:secure", { securePageIds }).map((r) =>
      r.tab.libraryId
    ),
    ["p1", "p3"],
  );
  assert.deepEqual(
    filterAndRankTabs(tabsWithNotes, "is:open", { openPageIds }).map((r) =>
      r.tab.libraryId
    ),
    ["p3"],
  );
  assert.deepEqual(
    filterAndRankTabs(tabsWithNotes, "-is:open", { openPageIds }).map((r) =>
      r.tab.libraryId
    ),
    ["p1", "p2"],
  );

  // is:pinned / -is:pinned honors workspace pinnedCategories when provided
  const pinnedCategoriesByWorkspace = new Map([
    ["default", new Set(["Work"])],
  ]);
  const tabsForPin = [
    {
      libraryId: "w1",
      workspaceId: "default",
      title: "Sprint Board",
      url: "https://example.com/sprint",
      category: "Work",
      tags: [],
    },
    {
      libraryId: "w2",
      workspaceId: "default",
      title: "Unpinned Named Pinned",
      url: "https://example.com/old",
      category: "Pinned",
      tags: [],
    },
  ];
  assert.deepEqual(
    filterAndRankTabs(tabsForPin, "is:pinned", {
      pinnedCategoriesByWorkspace,
    }).map((r) => r.tab.libraryId),
    ["w1"],
  );
  assert.deepEqual(
    filterAndRankTabs(tabsForPin, "-is:pinned", {
      pinnedCategoriesByWorkspace,
    }).map((r) => r.tab.libraryId),
    ["w2"],
  );

  assert.deepEqual(getOperatorContext("lib:"), {
    kind: "lib",
    negated: false,
    partial: "",
    replaceFrom: 4,
  });
  assert.deepEqual(getOperatorContext("-ws:te"), {
    kind: "lib",
    negated: true,
    partial: "te",
    replaceFrom: 4,
  });

  const libSplit = splitQueryTokens("lib:Default -lib:Archive docs");
  assert.deepEqual(
    libSplit.chips.map((c) => ({
      kind: c.kind,
      raw: c.raw,
      label: c.label,
      isLibrary: c.isLibrary,
    })),
    [
      { kind: "lib", raw: "lib:Default", label: "Default", isLibrary: true },
      {
        kind: "lib",
        raw: "-lib:Archive",
        label: "-lib: Archive",
        isLibrary: false,
      },
    ],
  );
  assert.equal(libSplit.remainder, "docs");
});

Deno.test("noteMatchSnippet excerpts the earliest note: match on one line", () => {
  const md =
    "## Failover\nCheck the primary\n\nreplica lag before every deploy window.";
  assert.equal(
    noteMatchSnippet(md, ["deploy", "primary"], 8),
    "…eck the primary replica…",
  );
  assert.equal(noteMatchSnippet("short note", ["note"]), "short note");
  assert.equal(noteMatchSnippet(md, ["missing"]), "");
  assert.equal(noteMatchSnippet(undefined, ["x"]), "");
});
