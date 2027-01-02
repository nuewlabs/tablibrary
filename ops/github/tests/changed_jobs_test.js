// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { changedJobs } from "../changed-jobs.mjs";

function assertJobs(files, expected) {
  const jobs = changedJobs(files, (file) => file.endsWith("/keychain.rs"));
  const selected = Object.keys(jobs).filter((name) => jobs[name]);
  assert.deepEqual(selected, expected, files.join(", "));
}

Deno.test("docs, site, and repository changes need no macOS or Windows job", () => {
  assertJobs([
    "README.md",
    "apps/tablibrary/USER_GUIDE.md",
    "site/index.html",
    "product/decisions/README.md",
    "ops/runbook/release.md",
    ".github/workflows/pages.yml",
    "ops/github/changed-jobs.mjs",
  ], []);
});

Deno.test("shared app changes run the app tests without macOS", () => {
  assertJobs(["README.md", "apps/tablibrary/ui/connect-ai.js"], ["app"]);
  assertJobs(["apps/tablibrary/src/vault/mod.rs"], ["app"]);
  assertJobs(["apps/tablibrary/tests/fixtures/notes.md"], ["app"]);
});

Deno.test("macOS code, dependencies, the extension, the CI workflow, and unrecognized paths also need macOS", () => {
  for (
    const file of [
      "apps/tablibrary/src/keychain.rs",
      "apps/tablibrary/Cargo.lock",
      "apps/browser-extension/extension/popup.js",
      ".github/workflows/ci.yml",
      "new-folder/file.txt",
    ]
  ) assertJobs([file, "apps/tablibrary/ui/dom.js"], ["app", "macos"]);
});

Deno.test("macOS code is found by reading the changed Rust file", () => {
  const needsMacos = (file) => changedJobs([file]).macos;
  assert.equal(needsMacos("apps/tablibrary/src/keychain.rs"), true);
  assert.equal(needsMacos("apps/tablibrary/src/vault/mod.rs"), false);
  assert.equal(needsMacos("apps/tablibrary/src/deleted.rs"), true);
});

Deno.test("packaging changes rehearse only the platforms they affect", () => {
  assertJobs(["ops/release/prepare-winget.sh"], ["windows_rehearsal"]);
  assertJobs(["ops/release/macos/Info.plist"], ["macos_rehearsal"]);
  assertJobs(["ops/release/next-tag.sh", "ops/release/release_test.js"], []);
  const both = ["macos_rehearsal", "windows_rehearsal"];
  assertJobs(["ops/release/version.sh"], both);
  assertJobs([".github/workflows/release.yml"], both);
  assertJobs(
    ["ops/release/dist-macos.sh", "ops/release/dist-windows.sh"],
    both,
  );
  assertJobs([".github/actions/chrome/action.yml"], ["app", "macos", ...both]);
  assertJobs(["apps/tablibrary/build.rs"], ["app", ...both]);
  assertJobs(["apps/tablibrary/build/version.rs"], ["app", ...both]);
});

Deno.test("an unknown change list runs every job", () => {
  assertJobs([], ["app", "macos", "macos_rehearsal", "windows_rehearsal"]);
});
