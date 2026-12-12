// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "npm:playwright@1.66.0";

const root = fileURLToPath(new URL("../../", import.meta.url));
const binary = join(root, "apps/tablibrary/target/release/tablibrary");
const chrome = Deno.env.get("TABLIBRARY_CHROMIUM") ?? chromium.executablePath();
const output = Deno.args[0];
if (!output) throw new Error("Pass an output directory.");
const record = Deno.args.includes("--record");
const temp = await Deno.makeTempDir({ prefix: "tablibrary-store-demo-" });
const home = join(temp, "home");
const env = { ...Deno.env.toObject(), HOME: home, TABLIBRARY_HOME: home };
const fixture = "https://console.acme.example/";
const title = "Acme Console";
const viewport = { width: 1280, height: 800 };
let server;
let browser;

async function ready(read, label) {
  for (let i = 0; i < 80; i++) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 125));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

async function screenshot(page, name) {
  const retina = join(output, `${name}-retina.jpg`);
  await page.screenshot({ path: retina, type: "jpeg", quality: 90 });
  const result = await new Deno.Command("sips", {
    args: ["-z", "800", "1280", retina, "--out", join(output, `${name}.jpg`)],
  }).output();
  if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
}

async function chapter(page, name, caption, work) {
  if (!record) return await work();
  assert.equal(await page.evaluate(() => document.visibilityState), "visible");
  await page.screencast.start({
    path: join(output, `${name}.webm`),
    size: viewport,
  });
  try {
    await page.screencast.showActions();
    await page.screencast.showChapter(caption);
    await work();
  } finally {
    await page.screencast.stop();
  }
}

try {
  await Deno.mkdir(output, { recursive: true });
  await Deno.mkdir(home);
  server = new Deno.Command(binary, {
    args: [
      "serve",
      "--port",
      "0",
      "--seed",
      join(root, "ops/store/demo-library.json"),
    ],
    env,
    stdout: "null",
  }).spawn();
  const { port } = await ready(async () => {
    try {
      return JSON.parse(await Deno.readTextFile(join(home, "runtime.json")));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    }
  }, "TabLibrary");
  const stage = await new Deno.Command(binary, {
    args: ["extension", "update", "--port", String(port)],
    env,
  }).output();
  assert(stage.success, new TextDecoder().decode(stage.stderr));
  const extension = join(home, "extension");
  browser = await chromium.launchPersistentContext(join(temp, "profile"), {
    executablePath: chrome,
    env,
    viewport,
    colorScheme: "light",
    deviceScaleFactor: 2,
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      "--disable-background-networking",
      "--disable-sync",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost",
    ],
  });
  browser.setDefaultTimeout(10000);
  const worker = browser.serviceWorkers()[0] ??
    await browser.waitForEvent("serviceworker");
  await browser.route("https://*.acme.example/**", (route) => {
    const host = new URL(route.request().url()).hostname;
    const name = host.startsWith("console.") ? title : "Acme Runbooks";
    return route.fulfill({
      contentType: "text/html",
      body:
        `<!doctype html><html lang="en"><meta charset="utf-8"><title>${name}</title>
<style>
  body { margin: 0; font: 16px system-ui; color: #24354b; background: #f0f4f8; }
  header { padding: 22px 48px; background: #1e3048; color: #fff; font-weight: 650; }
  main { max-width: 620px; margin: 96px 48px; }
  h1 { font-size: 44px; }
  section { padding: 24px; background: white; border: 1px solid #d9e2ec; border-radius: 12px; }
</style>
<header>Acme Engineering</header>
<main><p>PLATFORM ENGINEERING / DEMO</p><h1>${name}</h1>
<p>Reference pages for a synthetic engineering workspace.</p>
<section><h2>Workspace resources</h2><ul><li>Deployment checklist</li><li>Service runbooks</li><li>Platform documentation</li></ul></section>
</main></html>`,
    });
  });
  const runbooks = browser.pages()[0];
  await runbooks.goto("https://runbooks.acme.example/");
  const consolePage = await browser.newPage();
  await consolePage.goto(fixture);
  const backdrop = await consolePage.screenshot({ scale: "css" });
  const popup = await browser.newPage();
  await consolePage.bringToFront();
  const popupUrl = new URL("popup.html", worker.url()).href;
  await popup.goto(popupUrl);
  const save = popup.getByRole("button", {
    name: "Save pages (2)",
    exact: true,
  });
  await save.waitFor();
  await popup.bringToFront();
  const background = Buffer.from(backdrop).toString("base64");
  await popup.addStyleTag({
    content: `
      html { min-height: 100vh; background: url(data:image/png;base64,${background}) center / cover; }
      body { position: absolute; top: 16px; right: 16px; margin: 0; overflow: hidden;
        border-radius: 12px; box-shadow: 0 12px 40px #0003; }
    `,
  });
  await screenshot(popup, "09-extension-popup");

  const dashboardReady = browser.waitForEvent("page", {
    predicate: (page) => page !== popup,
  });
  await chapter(
    popup,
    "bulk-offload-extension",
    "Save open pages",
    async () => {
      if (record) await popup.waitForTimeout(3500);
      await save.click();
    },
  );
  const dashboard = await dashboardReady;
  const picker = dashboard.locator("#import-dialog");
  await picker.getByRole("heading", { name: "Save open pages" }).waitFor();
  await picker.getByText(title, { exact: true }).waitFor();
  await picker.getByText("Acme Runbooks", { exact: true }).waitFor();
  await chapter(
    dashboard,
    "bulk-offload-dashboard",
    "Import and find a page",
    async () => {
      if (record) await dashboard.waitForTimeout(3000);
      await picker.locator("#import-workspace").selectOption(
        "platform-engineering",
      );
      await picker.getByRole("button", { name: "Save selected" }).click();
      await picker.waitFor({ state: "hidden" });
      const savedConsole = dashboard.getByRole("link", {
        name: title,
        exact: true,
      });
      const savedRunbooks = dashboard.getByRole("link", {
        name: "Acme Runbooks",
        exact: true,
      });
      await savedConsole.waitFor();
      await savedRunbooks.waitFor();
      const search = dashboard.locator("#q");
      await search.pressSequentially("site:console.acme.example", {
        delay: record ? 85 : 0,
      });
      await savedRunbooks.waitFor({ state: "hidden" });
      await search.press("Escape");
      await savedConsole.waitFor();
      assert.equal(await search.inputValue(), "site:console.acme.example");
      if (record) await dashboard.waitForTimeout(4500);
    },
  );

  const credentials = new URL(dashboard.url());
  credentials.search = new URLSearchParams({
    add: "1",
    url: fixture,
    title,
    pane: "logins",
  });
  await dashboard.goto(credentials.href);
  await dashboard.locator("#logins-add-btn").click();
  const passphrase = `synthetic-${crypto.randomUUID()}`;
  await dashboard.locator("#vu-init-pass").fill(passphrase);
  await dashboard.locator("#vu-init-confirm").fill(passphrase);
  await dashboard.locator('#vu-init-form button[type="submit"]').click();
  await dashboard.locator("#vu-recovery-done").click();
  await dashboard.locator("#ve-user").fill("admin@acme.example");
  await dashboard.locator("#ve-pass").fill(crypto.randomUUID());
  await dashboard.locator('#ve-form button[type="submit"]').click();
  await dashboard.locator("#logins-builtin-view").getByText(
    "admin@acme.example",
    {
      exact: true,
    },
  ).waitFor();
  await screenshot(dashboard, "10-local-vault");
  console.log(
    "Verified extension import, filtered search, and synthetic vault login.",
  );
} finally {
  await browser?.close();
  server?.kill("SIGTERM");
  await server?.status;
  await Deno.remove(temp, { recursive: true });
}
