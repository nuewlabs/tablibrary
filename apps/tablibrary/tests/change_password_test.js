// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { changePasswordUrl, pageForLogin } from "../ui/change-password.js";

Deno.test("changePasswordUrl uses the site's standard address over HTTPS only", () => {
  assert.equal(
    changePasswordUrl("https://login.example.org:8443/sign-in?next=/a#b"),
    "https://login.example.org:8443/.well-known/change-password",
  );
  assert.equal(changePasswordUrl("http://example.org/login"), "");
  assert.equal(changePasswordUrl("javascript:alert(1)"), "");
  assert.equal(changePasswordUrl(""), "");
  assert.equal(changePasswordUrl(undefined), "");
});

Deno.test("pageForLogin prefers the chosen library, then the login's own site", () => {
  const other = { id: "other", url: "https://wiki.test/", workspaceId: "a" };
  const site = { id: "site", url: "https://app.test/x", workspaceId: "a" };
  const inB = { id: "b", url: "https://wiki.test/b", workspaceId: "b" };
  const pages = [other, site, inB];
  assert.equal(pageForLogin("https://app.test/login", pages), site);
  assert.equal(pageForLogin("https://app.test/login", pages, "b"), inB);
  assert.equal(pageForLogin("https://none.test/", pages), other);
  assert.equal(pageForLogin("https://app.test/login", []), null);
});
