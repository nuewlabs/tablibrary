// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Chooses which test and rehearsal jobs a pull request needs. Reads
// NUL-separated changed paths on stdin and prints GitHub Actions outputs:
//
//   git diff --no-renames --name-only -z HEAD^1 HEAD |
//     deno run --allow-read ops/github/changed-jobs.mjs

// Defines the test jobs, so changing it runs them.
const CI_WORKFLOW = /^\.github\/(workflows\/ci\.yml$|actions\/)/;

// Files the app and extension neither embed nor test. Any path not listed
// here runs the app tests.
const OUTSIDE_APP = [
  /^(\.claude|\.github|ops|product|site)\//,
  /^(apps\/[^/]+\/)?[^/]+\.md$/,
  /^\.gitignore$/,
];

// App files that need the macOS tests whatever they contain: a dependency can
// be macOS-only, and only macOS tests the extension in a real browser.
const NEEDS_MACOS =
  /^apps\/(tablibrary\/Cargo\.(toml|lock)$|browser-extension\/extension\/)/;
const APP = /^apps\/(tablibrary|browser-extension)\//;

// Keep in step with the pull_request paths in .github/workflows/release.yml.
const PACKAGING =
  /^(ops\/release\/|apps\/tablibrary\/build(\.rs$|\/)|\.github\/(workflows\/release\.yml$|actions\/))/;
// Packaging never runs these; release_test.js covers them on Linux.
const NOT_PACKAGING =
  /^ops\/release\/(release_test\.js|update-passkey-sites\.js|(extension-major|next-tag)\.sh)$/;
const WINDOWS_ONLY = /^ops\/release\/(dist-windows|prepare-winget)\.sh$/;
const MACOS_ONLY =
  /^ops\/release\/(macos\/|(dist-macos|package-extension|prepare-homebrew|signing|verify-macos)\.sh$)/;

/** Whether a Rust file has macOS-only code. A deleted file might have had it. */
function hasMacosCode(file) {
  if (!file.endsWith(".rs")) return false;
  try {
    return Deno.readTextFileSync(file).includes('target_os = "macos"');
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return true;
    throw error;
  }
}

/** An empty list means the changes are unknown, so every job runs. */
export function changedJobs(files, isMacosSource = hasMacosCode) {
  if (files.length === 0) {
    return {
      app: true,
      macos: true,
      macos_rehearsal: true,
      windows_rehearsal: true,
    };
  }
  const app = files.filter((file) =>
    CI_WORKFLOW.test(file) || !OUTSIDE_APP.some((pattern) => pattern.test(file))
  );
  const packaging = files.filter((file) =>
    PACKAGING.test(file) && !NOT_PACKAGING.test(file)
  );
  return {
    app: app.length > 0,
    macos: app.some((file) =>
      !APP.test(file) || NEEDS_MACOS.test(file) || isMacosSource(file)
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
