// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import {
  decodeOpenSetting,
  encodeOpenSetting,
  formatOpenTarget,
  formatOpenTargetShort,
  getCategoryOpenSetting,
  groupTabsByResolvedTarget,
  INHERIT_TARGET_VALUE,
  isOpenTargetAvailable,
  mergeWorkspaceCategoryOpenTargets,
  normalizeOpenSetting,
  normalizeOpenTarget,
  openTargetLabelParts,
  resolveCategoryOpenTarget,
  resolveEffectiveOpenTarget,
  resolvePageOpenTarget,
  setCategoryOpenSetting,
  SYSTEM_TARGET_VALUE,
  transferCategoryOpenTarget,
} from "../open-targets.js";

const BROWSERS = [
  {
    id: "chrome",
    name: "Google Chrome",
    profiles: [
      { id: "Default", name: "Personal", email: "me@example.com" },
      { id: "Profile 1", name: "Work", email: "me@corp.example" },
    ],
  },
  {
    id: "edge",
    name: "Microsoft Edge",
    profiles: [
      {
        id: "Profile 2",
        name: "Client A",
        workspaces: [{ id: "px", name: "Project X" }],
      },
    ],
  },
  { id: "safari", name: "Safari", profiles: [] },
];

Deno.test("normalizeOpenTarget and normalizeOpenSetting validate browser fields and system overrides", () => {
  assert.equal(normalizeOpenTarget(null), null);
  assert.equal(normalizeOpenTarget({ browserId: "firefox" }), null);
  assert.deepEqual(
    normalizeOpenTarget({
      browserId: "safari",
      profileId: "Default",
      workspaceId: "ws1",
    }),
    { browserId: "safari" },
  );
  assert.deepEqual(
    normalizeOpenTarget({
      browserId: "chrome",
      profileId: "Profile 1",
      workspaceId: "ignored",
    }),
    { browserId: "chrome", profileId: "Profile 1" },
  );
  assert.deepEqual(
    normalizeOpenTarget({
      browserId: "edge",
      profileId: "Profile 2",
      workspaceId: "px",
    }),
    { browserId: "edge", profileId: "Profile 2", workspaceId: "px" },
  );

  assert.equal(normalizeOpenSetting(undefined), null);
  assert.equal(normalizeOpenSetting(SYSTEM_TARGET_VALUE), SYSTEM_TARGET_VALUE);
  assert.equal(encodeOpenSetting(null), INHERIT_TARGET_VALUE);
  assert.equal(encodeOpenSetting(SYSTEM_TARGET_VALUE), SYSTEM_TARGET_VALUE);
  assert.equal(decodeOpenSetting(INHERIT_TARGET_VALUE), null);
  assert.equal(decodeOpenSetting(SYSTEM_TARGET_VALUE), SYSTEM_TARGET_VALUE);
  const encoded = encodeOpenSetting({
    browserId: "chrome",
    profileId: "Profile 1",
  });
  assert.deepEqual(decodeOpenSetting(encoded), {
    browserId: "chrome",
    profileId: "Profile 1",
  });
});

Deno.test("3-level profile resolution honors page, category, library, and explicit system overrides", () => {
  const work = { browserId: "chrome", profileId: "Profile 1" };
  const clientA = { browserId: "edge", profileId: "Profile 2" };
  const projX = {
    browserId: "edge",
    profileId: "Profile 2",
    workspaceId: "px",
  };
  const ws = {
    id: "research",
    name: "Research",
    openTarget: work,
    categoryOpenTargets: {
      "Client A": clientA,
      "Public": SYSTEM_TARGET_VALUE,
    },
  };

  assert.deepEqual(resolveCategoryOpenTarget(ws, "Docs"), {
    target: work,
    from: "library",
    own: false,
    sourceName: "Research",
  });
  assert.deepEqual(resolveCategoryOpenTarget(ws, "Client A"), {
    target: clientA,
    from: "category",
    own: true,
    sourceName: "Client A",
  });
  assert.deepEqual(resolveCategoryOpenTarget(ws, "Public"), {
    target: null,
    from: "category",
    own: true,
    sourceName: "Public",
  });

  // Inherits from library via category
  const fromLib = resolvePageOpenTarget(
    { title: "MDN", url: "https://mdn.dev", category: "Docs" },
    ws,
  );
  assert.equal(fromLib.from, "library");
  assert.equal(fromLib.own, false);
  assert.deepEqual(fromLib.target, work);

  // Inherits from category override
  const fromCat = resolvePageOpenTarget(
    { title: "Dash", url: "https://dash.example", category: "Client A" },
    ws,
  );
  assert.equal(fromCat.from, "category");
  assert.equal(fromCat.own, false);
  assert.deepEqual(fromCat.target, clientA);

  // Page overrides category with Edge workspace
  const fromPage = resolvePageOpenTarget(
    {
      title: "Tickets",
      url: "https://tickets.example",
      category: "Client A",
      openTarget: projX,
    },
    ws,
  );
  assert.equal(fromPage.from, "page");
  assert.equal(fromPage.own, true);
  assert.deepEqual(fromPage.target, projX);

  // Page explicitly overrides library/category back to System default
  const sysOverride = resolvePageOpenTarget(
    {
      title: "Shared",
      url: "https://docs.example",
      category: "Client A",
      openTarget: SYSTEM_TARGET_VALUE,
    },
    ws,
  );
  assert.equal(sysOverride.from, "page");
  assert.equal(sysOverride.own, true);
  assert.equal(sysOverride.target, null);
});

Deno.test("isOpenTargetAvailable checks profiles and workspaces only after browser discovery loads", () => {
  const missingProfile = { browserId: "chrome", profileId: "Profile 99" };
  const missingWorkspace = {
    browserId: "edge",
    profileId: "Profile 2",
    workspaceId: "missing-ws",
  };
  const validWorkspace = {
    browserId: "edge",
    profileId: "Profile 2",
    workspaceId: "px",
  };

  assert.equal(isOpenTargetAvailable(null, [], true), true);
  assert.equal(isOpenTargetAvailable(missingProfile, [], false), true);
  assert.equal(isOpenTargetAvailable(missingProfile, BROWSERS, true), false);
  assert.equal(isOpenTargetAvailable(missingWorkspace, BROWSERS, true), false);
  assert.equal(isOpenTargetAvailable(validWorkspace, BROWSERS, true), true);
  assert.equal(
    isOpenTargetAvailable({ browserId: "safari" }, BROWSERS, true),
    true,
  );

  assert.equal(
    formatOpenTarget(validWorkspace, BROWSERS),
    "Microsoft Edge · Client A · Project X",
  );
  assert.equal(
    formatOpenTargetShort(validWorkspace, BROWSERS),
    "Client A › Project X",
  );
});

Deno.test("label parts name the profile first and the browser without its vendor", () => {
  assert.deepEqual(
    openTargetLabelParts(
      { browserId: "chrome", profileId: "Default" },
      BROWSERS,
    ),
    { profile: "Personal", browser: "Chrome" },
  );
  assert.deepEqual(
    openTargetLabelParts({ browserId: "safari" }, BROWSERS),
    { profile: "", browser: "Safari" },
  );
  assert.deepEqual(
    openTargetLabelParts(null, BROWSERS),
    { profile: "", browser: "System default" },
  );
});

Deno.test("category target transfers, merges, and library merges preserve expected overrides", () => {
  const work = { browserId: "chrome", profileId: "Profile 1" };
  const personal = { browserId: "chrome", profileId: "Default" };

  const src = { id: "a", name: "A" };
  const dst = { id: "b", name: "B" };
  setCategoryOpenSetting(src, "Reading", personal);
  assert.deepEqual(getCategoryOpenSetting(src, "Reading"), personal);

  // Move to another library without collision carries setting and cleans empty map
  transferCategoryOpenTarget(src, dst, "Reading", "Articles", {
    mergedIntoExisting: false,
    nextSetting: personal,
  });
  assert.equal(src.categoryOpenTargets, undefined);
  assert.deepEqual(getCategoryOpenSetting(dst, "Articles"), personal);

  // Merge into existing category keeps destination's setting
  setCategoryOpenSetting(src, "Docs", work);
  transferCategoryOpenTarget(src, dst, "Docs", "Articles", {
    mergedIntoExisting: true,
    nextSetting: work,
  });
  assert.equal(getCategoryOpenSetting(src, "Docs"), null);
  assert.deepEqual(getCategoryOpenSetting(dst, "Articles"), personal);

  // Merge libraries preserves destination on conflict and copies unique categories
  setCategoryOpenSetting(src, "Articles", work);
  setCategoryOpenSetting(src, "Unique", SYSTEM_TARGET_VALUE);
  mergeWorkspaceCategoryOpenTargets([src, dst], dst);
  assert.deepEqual(getCategoryOpenSetting(dst, "Articles"), personal);
  assert.equal(getCategoryOpenSetting(dst, "Unique"), SYSTEM_TARGET_VALUE);
});

Deno.test("groupTabsByResolvedTarget groups by destination and deduplicates URLs with cap", () => {
  const work = { browserId: "chrome", profileId: "Profile 1" };
  const personal = { browserId: "chrome", profileId: "Default" };
  const workspaces = new Map([
    ["research", { id: "research", name: "Research", openTarget: work }],
  ]);
  const tabs = [
    { url: "https://a.example", workspaceId: "research", category: "Docs" },
    { url: "https://a.example", workspaceId: "research", category: "Docs" },
    {
      url: "https://b.example",
      workspaceId: "research",
      category: "Docs",
      openTarget: personal,
    },
    {
      url: "https://c.example",
      workspaceId: "research",
      category: "Docs",
      openTarget: SYSTEM_TARGET_VALUE,
    },
  ];

  const groups = groupTabsByResolvedTarget(tabs, (id) => workspaces.get(id));
  assert.equal(groups.length, 3);
  assert.deepEqual(groups[0].target, work);
  assert.equal(groups[0].tabs.length, 1);
  assert.deepEqual(groups[1].target, personal);
  assert.equal(groups[2].target, null);

  const capped = groupTabsByResolvedTarget(tabs, (id) => workspaces.get(id), {
    maxUrls: 2,
  });
  assert.equal(capped.reduce((n, g) => n + g.tabs.length, 0), 2);
});

Deno.test("resolveEffectiveOpenTarget falls through unavailable profiles to the next available level", () => {
  const work = { browserId: "chrome", profileId: "Profile 1" };
  const personal = { browserId: "chrome", profileId: "Default" };
  const missing = { browserId: "chrome", profileId: "Profile 99" };

  // Page unavailable -> falls back to available category profile
  const wsWithCat = {
    id: "r",
    name: "Research",
    openTarget: work,
    categoryOpenTargets: { Reading: personal },
  };
  assert.deepEqual(
    resolveEffectiveOpenTarget(
      { url: "https://a.example", category: "Reading", openTarget: missing },
      wsWithCat,
      BROWSERS,
      true,
    ),
    personal,
  );

  // Page unavailable + category inherits -> falls back to available library profile
  assert.deepEqual(
    resolveEffectiveOpenTarget(
      { url: "https://a.example", category: "Docs", openTarget: missing },
      wsWithCat,
      BROWSERS,
      true,
    ),
    work,
  );

  // Page, category, and library all unavailable -> falls back to System default (null)
  const wsAllMissing = {
    id: "r",
    name: "Research",
    openTarget: missing,
    categoryOpenTargets: { Docs: missing },
  };
  assert.equal(
    resolveEffectiveOpenTarget(
      { url: "https://a.example", category: "Docs", openTarget: missing },
      wsAllMissing,
      BROWSERS,
      true,
    ),
    null,
  );
});
