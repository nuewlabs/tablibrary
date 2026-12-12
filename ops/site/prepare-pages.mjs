// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SITE = join(ROOT, "site");

export async function preparePages() {
  const privacy = await Deno.readTextFile(join(ROOT, "PRIVACY.md"));
  const privacyDir = join(SITE, "privacy");
  await Deno.mkdir(privacyDir, { recursive: true });
  const privacyFrontMatter = `---
layout: default
title: Privacy Policy
description: What TabLibrary stores locally and what the app and extension share.
permalink: /privacy/
---
`;
  await Deno.writeTextFile(
    join(privacyDir, "index.md"),
    `${privacyFrontMatter}${privacy}`,
  );

  const assetsDir = join(SITE, "assets");
  await Deno.mkdir(assetsDir, { recursive: true });
  await Deno.copyFile(
    join(ROOT, "ops/store/assets/01-dashboard-platform-engineering.jpg"),
    join(assetsDir, "dashboard.jpg"),
  );
  await Deno.copyFile(
    join(ROOT, "ops/store/assets/06-open-graph-card.jpg"),
    join(assetsDir, "og-card.jpg"),
  );
  for (
    const asset of [
      "02-search-github-docs.jpg",
      "05-running-markdown-notes.jpg",
      "08-ai-review-diff.jpg",
      "09-extension-popup.jpg",
      "10-local-vault.jpg",
      "bulk-tab-offload.mp4",
      "ai-review.mp4",
    ]
  ) {
    await Deno.copyFile(
      join(ROOT, "ops/store/assets", asset),
      join(assetsDir, asset),
    );
  }
  await Deno.copyFile(
    join(ROOT, "apps/tablibrary/icon.svg"),
    join(assetsDir, "icon.svg"),
  );
}

if (import.meta.main) await preparePages();
