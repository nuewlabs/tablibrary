// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Chooses which macOS and Windows jobs a pull request needs. Reads
// NUL-separated changed paths on stdin and prints GitHub Actions outputs:
//
//   git diff --no-renames --name-only -z HEAD^1 HEAD |
//     deno run ops/github/changed-jobs.mjs

// Defines the test jobs, so changing it runs them.
const CI_WORKFLOW = ".github/workflows/ci.yml";

// Files the app and extension neither embed nor test. Any path not listed
// here runs the app tests.
const OUTSIDE_APP = [
  /^(\.claude|\.github|ops|product|site)\//,
  /^(apps\/[^/]+\/)?[^/]+\.md$/,
  /^\.gitignore$/,
];

// Keep in step with the pull_request paths in .github/workflows/release.yml.
const PACKAGING =
  /^(ops\/release\/|apps\/tablibrary\/build(\.rs$|\/)|\.github\/workflows\/release\.yml$)/;
const WINDOWS_ONLY = /^ops\/release\/(dist-windows|prepare-winget)\.sh$/;
const MACOS_ONLY =
  /^ops\/release\/(macos\/|release_test\.js$|(dist-macos|package-extension|prepare-homebrew|signing|verify-macos)\.sh$)/;

/** An empty list means the changes are unknown, so every job runs. */
export function changedJobs(files) {
  if (files.length === 0) {
    return { app: true, macos_rehearsal: true, windows_rehearsal: true };
  }
  const packaging = files.filter((file) => PACKAGING.test(file));
  return {
    app: files.some((file) =>
      file === CI_WORKFLOW || !OUTSIDE_APP.some((pattern) => pattern.test(file))
    ),
    macos_rehearsal: packaging.some((file) => !WINDOWS_ONLY.test(file)),
    windows_rehearsal: packaging.some((file) => !MACOS_ONLY.test(file)),
  };
}

if (import.meta.main) {
  const input = await new Response(Deno.stdin.readable).text();
  const jobs = changedJobs(input.split("\0").filter(Boolean));
  for (const [name, value] of Object.entries(jobs)) {
    console.log(`${name}=${value}`);
  }
}
