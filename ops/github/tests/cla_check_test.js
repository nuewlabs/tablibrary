// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import {
  claComment,
  claStatus,
  commitAuthors,
  findUnsigned,
  isRecheckComment,
  isSignComment,
  parseAllowlist,
  SIGN_PHRASE,
} from "../cla-check.mjs";

const commit = (sha, author, name = "Someone") => ({
  sha,
  author,
  commit: { author: { name } },
});
const alice = { login: "alice", id: 1, type: "User" };
const bob = { login: "Bob", id: 2, type: "User" };
const docsUrl = "https://github.com/example/repo/blob/main";

Deno.test("allowlist ignores comments and blank lines and matches any case", () => {
  const allowlist = parseAllowlist(
    "# owner\nRabadiW\n\n  carol  # Example Corp\n",
  );
  assert.deepEqual([...allowlist], ["rabadiw", "carol"]);
});

Deno.test("commit authors are unique users; bots skip and unlinked emails surface", () => {
  const { users, unlinked } = commitAuthors([
    commit("aaaaaaa111", alice),
    commit("bbbbbbb222", alice),
    commit("ccccccc333", { login: "dependabot[bot]", id: 9, type: "Bot" }),
    commit("ddddddd444", null, "Dana"),
  ]);
  assert.deepEqual(users, [{ login: "alice", id: 1 }]);
  assert.deepEqual(unlinked, [{ sha: "ddddddd", name: "Dana" }]);
});

Deno.test("authors who signed by account id or are allowlisted need no signature", () => {
  const users = [{ login: "alice", id: 1 }, { login: "Bob", id: 2 }, {
    login: "carol",
    id: 3,
  }];
  const signatures = [{ login: "alice-renamed", id: 1 }];
  const unsigned = findUnsigned(users, signatures, parseAllowlist("bob"));
  assert.deepEqual(unsigned, [{ login: "carol", id: 3 }]);
});

Deno.test("only the exact sign phrase signs; recheck is case-insensitive", () => {
  assert.equal(isSignComment(`  ${SIGN_PHRASE}\n`), true);
  assert.equal(isSignComment(`${SIGN_PHRASE} Thanks!`), false);
  assert.equal(isRecheckComment(" Recheck "), true);
});

Deno.test("status fails until every author signed and every commit is linked", () => {
  assert.equal(claStatus([bob], []).state, "failure");
  assert.equal(
    claStatus([], [{ sha: "ddddddd", name: "Dana" }]).state,
    "failure",
  );
  assert.equal(claStatus([], []).state, "success");
});

Deno.test("comment asks waiting authors for the exact phrase and lists unlinked commits", () => {
  const body = claComment({
    unsigned: [{ login: "Bob", id: 2 }],
    unlinked: [{ sha: "ddddddd", name: "Dana" }],
    docsUrl,
  });
  assert.match(body, /^<!-- cla-check -->/);
  assert.ok(body.includes(SIGN_PHRASE));
  assert.ok(body.includes("Waiting for: @Bob"));
  assert.ok(body.includes("- ddddddd (Dana)"));
  assert.ok(body.includes(`${docsUrl}/CLA-ENTITY.md`));
});
