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
  await Deno.writeTextFile(join(privacyDir, "index.md"), privacy);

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
  await Deno.copyFile(
    join(ROOT, "apps/tablibrary/icon.svg"),
    join(assetsDir, "icon.svg"),
  );
}

if (import.meta.main) await preparePages();
