// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import {
  loginChoices,
  loginList,
  pageChoices,
  sitePageFinder,
  suggestedLogins,
} from "../ui/login-links.js";

const login = (id, loginUrl, linkedPageIds = [], more = {}) => ({
  id,
  label: id,
  kind: "login",
  loginUrl,
  approvedOrigins: [],
  linkedPageIds,
  ...more,
});
const page = (libraryId, url, workspaceId = "a") => ({
  libraryId,
  url,
  workspaceId,
});
const ids = (items) => items.map((item) => item.id ?? item.libraryId);

const app = page("app", "https://app.test/home");
const wiki = page("wiki", "https://wiki.test/");
const saved = ["app", "wiki"];

Deno.test("the login list finds every word, and shows notes only without a page", () => {
  const entries = [
    login("Work", "https://app.test/", ["app"], { username: "ada" }),
    login("Home", "https://app.test/", [], { username: "ada" }),
    login("Deploy", null, ["deleted-page"], { kind: "ssh-key" }),
    login("Kept", null, ["wiki"], { kind: "sensitive-note" }),
    login("Left", null, ["deleted-page"], { kind: "sensitive-note" }),
  ];
  const list = (filter, words) => {
    const { groups, total } = loginList(entries, [app, wiki], filter, words);
    return [
      total,
      ...groups.map(({ heading, items }) => [
        heading,
        ...items.map(({ entry }) => entry.label),
      ]),
    ];
  };
  assert.deepEqual(list("all"), [3, ["", "Deploy", "Home", "Work"]]);
  assert.deepEqual(list("all", ["ada", "home"]), [1, ["", "Home"]]);
  assert.deepEqual(list("all", ["ada", "deploy"]), [0]);
  assert.deepEqual(list("without-page"), [
    2,
    ["Matches a saved page", "Home"],
    ["Other logins", "Deploy"],
  ]);
  assert.deepEqual(list("without-page", ["deploy"]), [1, ["", "Deploy"]]);
  assert.deepEqual(list("notes"), [1, ["", "Left"]]);
  // Only a login without a page is offered the pages on its site.
  const { groups } = loginList(entries, [app, wiki], "all");
  assert.deepEqual(
    groups[0].items.map(({ entry, matches }) => [entry.label, ids(matches)]),
    [["Deploy", []], ["Home", ["app"]], ["Work", []]],
  );
  // Counts describe the filters, so a search leaves them alone.
  assert.deepEqual(loginList(entries, [app, wiki], "all", ["zzz"]).counts, {
    "all": 3,
    "without-page": 2,
    "secrets": 1,
    "notes": 1,
  });
});

Deno.test("a page's choices put its own site first and leave out what it has", () => {
  const choices = loginChoices(
    [
      login("other-page", "https://wiki.test/", ["wiki"]),
      login("here", "https://app.test/", ["app"]),
      login("no-site", null),
      login("removed-page", "https://gone.test/", ["deleted-page"]),
      login("second-origin", "https://sso.test/", [], {
        approvedOrigins: ["https://app.test"],
      }),
      login("note", null, [], { kind: "sensitive-note" }),
    ],
    app,
    saved,
  );
  assert.deepEqual(ids(choices.sameSite), ["second-origin"]);
  assert.deepEqual(ids(choices.withoutPage), ["no-site", "removed-page"]);
  assert.deepEqual(ids(choices.elsewhere), ["other-page"]);
});

Deno.test("suggestions need the exact HTTPS origin", () => {
  const entries = [
    login("subdomain", "https://login.app.test/"),
    login("port", "https://app.test:8443/"),
    login("http", "http://app.test/"),
  ];
  assert.deepEqual(suggestedLogins(entries, app, saved), []);
  assert.deepEqual(sitePageFinder([app])(entries[0]), []);
  // A page and a login with no usable address are not the same site.
  assert.deepEqual(
    suggestedLogins([login("none", null)], page("x", "chrome://flags"), ["x"]),
    [],
  );
});

Deno.test("a page with a login is offered only logins without a page", () => {
  const spare = login("spare", "https://app.test/");
  const shared = login("shared", "https://app.test/", ["wiki"]);
  assert.deepEqual(ids(suggestedLogins([spare, shared], app, saved)), [
    "shared",
    "spare",
  ]);
  const own = login("own", "https://app.test/", ["app"]);
  assert.deepEqual(ids(suggestedLogins([spare, shared, own], app, saved)), [
    "spare",
  ]);
});

Deno.test("a login's pages put its site, then the current library, first", () => {
  const appB = page("app-b", "https://app.test/b", "b");
  const pages = [wiki, app, appB, page("linked", "https://app.test/l")];
  const entry = login("one", "https://app.test/", ["linked"]);
  const choices = pageChoices(entry, pages, "b");
  assert.deepEqual(ids(choices.sameSite), ["app-b", "app"]);
  assert.deepEqual(ids(choices.others), ["wiki"]);
  assert.deepEqual(ids(sitePageFinder([wiki, app, appB])(entry)), [
    "app",
    "app-b",
  ]);
});
