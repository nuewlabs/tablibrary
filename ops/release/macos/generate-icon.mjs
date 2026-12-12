// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "npm:playwright@1.66.0";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const output = Deno.args[0] ??
  join(root, "ops/release/macos/AppIcon.icns");
const temp = await Deno.makeTempDir({ prefix: "tablibrary-icon-" });
let browser;
try {
  browser = await chromium.launch({
    executablePath: Deno.env.get("TABLIBRARY_CHROMIUM") ??
      chromium.executablePath(),
    headless: true,
  });
  const page = await browser.newPage({
    viewport: { width: 1024, height: 1024 },
  });
  const svg = await Deno.readTextFile(join(root, "apps/tablibrary/icon.svg"));
  await page.setContent(
    `<style>html,body{margin:0}svg{width:1024px;height:1024px;display:block}</style>${svg}`,
  );
  const png = join(temp, "icon.png");
  await page.screenshot({ path: png, omitBackground: true });
  const iconset = join(temp, "AppIcon.iconset");
  await Deno.mkdir(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const name = `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`;
      const result = await new Deno.Command("sips", {
        args: [
          "-z",
          String(size * scale),
          String(size * scale),
          png,
          "--out",
          join(iconset, name),
        ],
        stdout: "null",
        stderr: "piped",
      }).output();
      if (!result.success) {
        throw new Error(new TextDecoder().decode(result.stderr));
      }
    }
  }
  const result = await new Deno.Command("iconutil", {
    args: ["-c", "icns", iconset, "-o", output],
    stderr: "piped",
  }).output();
  if (!result.success) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }
  console.log(`App icon: ${output}`);
} finally {
  try {
    if (browser) await browser.close();
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
}
