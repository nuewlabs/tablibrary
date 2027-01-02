// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import {
  loginChoices,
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
