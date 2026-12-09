// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import {
  cleanTitle,
  formatSavedAge,
  groupByHost,
  pageKind,
} from "../page-signals.js";

Deno.test("pageKind recognizes pull requests, issues, tickets, docs, sheets, dashboards, searches, PDFs, and videos", () => {
  const cases = [
    ["https://github.com/acme/tab-sync/pull/4521/files", "pr", "#4521"],
    ["https://github.com/acme/tab-sync/issues/4498", "issue", "#4498"],
    ["https://gitlab.com/acme/app/-/merge_requests/77", "pr", "!77"],
    ["https://acme.atlassian.net/browse/PROJ-1182", "ticket", "PROJ-1182"],
    [
      "https://acme.atlassian.net/jira/software/c/projects/PROJ/boards/1?selectedIssue=PROJ-9",
      "ticket",
      "PROJ-9",
    ],
    ["https://linear.app/acme/issue/ENG-42/fix-login", "ticket", "ENG-42"],
    ["https://docs.google.com/document/d/1Qx/edit", "doc", null],
    ["https://docs.google.com/spreadsheets/d/1Cm/edit", "sheet", null],
    ["https://acme.atlassian.net/wiki/spaces/PLAT/pages/88123", "doc", null],
    [
      "https://grafana.acme.internal/d/svc-latency/service-latency",
      "dashboard",
      null,
    ],
    ["https://www.google.com/search?q=rust+sqlite", "search", null],
    ["https://files.acme.internal/specs/sync-architecture.pdf", "pdf", null],
    ["https://www.youtube.com/watch?v=abc", "video", null],
  ];
  for (const [url, kind, token] of cases) {
    assert.deepEqual(pageKind(url), { kind, token }, url);
  }
});

Deno.test("pageKind leaves unknown pages and invalid URLs without a kind", () => {
  assert.deepEqual(pageKind("https://sqlite.org/wal.html"), {
    kind: null,
    token: null,
  });
  assert.deepEqual(pageKind("https://github.com/acme/tab-sync"), {
    kind: null,
    token: null,
  });
  assert.deepEqual(pageKind("not a url"), { kind: null, token: null });
});

Deno.test("cleanTitle strips site suffixes and moves identifiers into a token", () => {
  assert.deepEqual(
    cleanTitle(
      "Fix race in sync worker by lee-k · Pull Request #4521 · acme/tab-sync · GitHub",
      "https://github.com/acme/tab-sync/pull/4521",
    ),
    { title: "Fix race in sync worker", token: "#4521", kind: "pr" },
  );
  assert.deepEqual(
    cleanTitle(
      "Sync drops tags on conflict · Issue #4498 · acme/tab-sync · GitHub",
      "https://github.com/acme/tab-sync/issues/4498",
    ),
    { title: "Sync drops tags on conflict", token: "#4498", kind: "issue" },
  );
  assert.deepEqual(
    cleanTitle(
      "[PROJ-1182] Migrate billing jobs to queue - Jira",
      "https://acme.atlassian.net/browse/PROJ-1182",
    ),
    {
      title: "Migrate billing jobs to queue",
      token: "PROJ-1182",
      kind: "ticket",
    },
  );
  assert.equal(
    cleanTitle(
      "Q4 Platform Roadmap - Google Docs",
      "https://docs.google.com/document/d/1/edit",
    ).title,
    "Q4 Platform Roadmap",
  );
  assert.equal(
    cleanTitle(
      "Runbook: Rotate TLS certificates - Platform - Confluence",
      "https://acme.atlassian.net/wiki/spaces/PLAT/pages/88123",
    ).title,
    "Runbook: Rotate TLS certificates",
  );
  assert.equal(
    cleanTitle(
      "Service latency · p95 - Dashboards - Grafana",
      "https://grafana.acme.internal/d/svc-latency/x",
    ).title,
    "Service latency · p95",
  );
  assert.equal(
    cleanTitle(
      "rust sqlite wal - Google Search",
      "https://www.google.com/search?q=x",
    ).title,
    "rust sqlite wal",
  );
});

Deno.test("cleanTitle strips a last segment that names the page's own site", () => {
  assert.equal(
    cleanTitle("Status overview | Acme Status", "https://status.acme.internal/")
      .title,
    "Status overview",
  );
});

Deno.test("cleanTitle keeps titles without a site suffix unchanged", () => {
  for (
    const [title, url] of [
      ["Write-Ahead Logging", "https://sqlite.org/wal.html"],
      ["Rust vs Go - a comparison", "https://blog.example.org/rust-go"],
      ["GitHub", "https://github.com/"],
    ]
  ) {
    assert.equal(cleanTitle(title, url).title, title, title);
  }
  assert.equal(cleanTitle("", "https://example.org").title, "");
});

Deno.test("formatSavedAge reports short ages and the saved date", () => {
  const now = Date.parse("2026-11-26T12:00:00Z");
  const at = (iso) => formatSavedAge(iso, now)?.short;
  assert.equal(at("2026-11-26T11:30:00Z"), "now");
  assert.equal(at("2026-11-26T08:00:00Z"), "4h");
  assert.equal(at("2026-11-24T12:00:00Z"), "2d");
  assert.equal(at("2026-11-05T12:00:00Z"), "3w");
  assert.equal(at("2026-07-26T12:00:00Z"), "4mo");
  assert.equal(at("2025-10-01T12:00:00Z"), "1y");
  assert.equal(formatSavedAge("2026-11-24T12:00:00Z", now).date, "2026-11-24");
  assert.equal(formatSavedAge(undefined, now), null);
  assert.equal(formatSavedAge("yesterday", now), null);
});

Deno.test("groupByHost groups hosts with three or more entries at their first position", () => {
  const entries = ["a.test", "b.test", "a.test", "c.test", "a.test", "b.test"]
    .map((host, i) => ({ host, i }));
  const items = groupByHost(entries, (entry) => entry.host);
  assert.deepEqual(
    items.map((item) => [item.host, item.entries.map((e) => e.i)]),
    [
      ["a.test", [0, 2, 4]],
      [null, [1]],
      [null, [3]],
      [null, [5]],
    ],
  );
});
