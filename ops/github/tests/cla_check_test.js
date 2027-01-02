// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import {
  claComment,
  claStatus,
  contributors,
  findUnsigned,
  isRecheckComment,
  isSignComment,
  parseAllowlist,
  run,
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

Deno.test("contributors are unique users; bots skip and unlinked emails surface", () => {
  const { users, unlinked } = contributors(alice, [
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

Deno.test("the sign phrase signs on its own line, below a quoted request, but not when quoted", () => {
  assert.equal(isSignComment(`  ${SIGN_PHRASE}\n`), true);
  assert.equal(
    isSignComment(
      `> To accept, reply:\r\n> ${SIGN_PHRASE}\r\n\r\n${SIGN_PHRASE}`,
    ),
    true,
  );
  assert.equal(
    isSignComment(`> ${SIGN_PHRASE}\n\nWhat does this mean?`),
    false,
  );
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

/** A GitHub stand-in that keeps signatures, statuses, and comments in memory. */
function fakeGitHub(pulls) {
  const state = { signatures: null, statuses: [], comments: {} };
  const comments = (number) => state.comments[number] ??= [];
  const listCommits = ({ pull_number }) => pulls[pull_number].commits;
  const listComments = ({ issue_number }) => comments(issue_number);
  const github = {
    paginate: (list, options) => list(options),
    rest: {
      pulls: {
        get: ({ pull_number }) => ({
          data: {
            user: pulls[pull_number].opener,
            head: { sha: `head-${pull_number}` },
          },
        }),
        listCommits,
      },
      issues: {
        listComments,
        createComment: ({ issue_number, body }) => {
          comments(issue_number).push({ id: 1, body });
        },
        updateComment: ({ body }) => {
          Object.values(state.comments).flat()[0].body = body;
        },
      },
      repos: {
        getBranch: () => ({ data: {} }),
        getContent: () => {
          if (!state.signatures) {
            throw Object.assign(new Error(), { status: 404 });
          }
          return { data: { content: state.signatures, sha: "1" } };
        },
        createOrUpdateFileContents: ({ content }) => {
          state.signatures = content;
        },
        createCommitStatus: ({ state: result }) => {
          state.statuses.push(result);
        },
      },
    },
  };
  const send = (number, comment) =>
    run({
      github,
      allowlistText: "",
      context: {
        repo: { owner: "example", repo: "repo" },
        payload: {
          repository: { default_branch: "main" },
          ...(comment
            ? { issue: { number }, comment }
            : { pull_request: { number } }),
        },
      },
    });
  return { state, send };
}

Deno.test("a contributor signs on the first pull request and is not asked on the next", async () => {
  const own = { opener: bob, commits: [commit("aaaaaaa111", bob)] };
  const { state, send } = fakeGitHub({ 1: own, 2: own });
  await send(1);
  assert.equal(state.statuses.at(-1), "failure");
  assert.match(state.comments[1][0].body, /Waiting for: @Bob/);

  await send(1, { user: alice, body: SIGN_PHRASE });
  assert.equal(state.statuses.at(-1), "failure", "someone else cannot sign");

  await send(1, { user: bob, body: `> ${SIGN_PHRASE}\n\n${SIGN_PHRASE}` });
  assert.equal(state.statuses.at(-1), "success");
  assert.match(state.comments[1][0].body, /has accepted the CLA/);

  await send(2);
  assert.equal(state.statuses.at(-1), "success");
  assert.equal(state.comments[2].length, 0);
});

Deno.test("commits under a signed person's email do not cover the person who opened the pull request", async () => {
  const { state, send } = fakeGitHub({
    1: { opener: alice, commits: [commit("aaaaaaa111", alice)] },
    2: { opener: bob, commits: [commit("bbbbbbb222", alice)] },
  });
  await send(1, { user: alice, body: SIGN_PHRASE });
  await send(2);
  assert.equal(state.statuses.at(-1), "failure");
  assert.match(state.comments[2][0].body, /Waiting for: @Bob$/m);
});
