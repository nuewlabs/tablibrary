// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const output = resolve(Deno.args[0] ?? join(root, "_site"));
const config = await Deno.readTextFile(join(root, "site/_config.yml"));
const baseUrl = config.match(/^url:\s*(\S+)/m)?.[1];
const basePath = (config.match(/^baseurl:\s*(\S*)/m)?.[1] ?? "").replace(
  /\/+$/,
  "",
);
assert(baseUrl, "site.url is required.");
const siteOrigin = new URL(baseUrl).origin;
const canonicalBase = new URL(basePath, baseUrl).href.replace(/\/?$/, "/");

async function filesUnder(directory) {
  const files = [];
  for await (const entry of Deno.readDir(directory)) {
    const path = join(directory, entry.name);
    if (entry.isDirectory) files.push(...await filesUnder(path));
    else files.push(path);
  }
  return files;
}

async function requireFile(path, context) {
  try {
    const info = await Deno.stat(path);
    assert(info.isFile, `${context} is not a file: ${path}`);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      assert.fail(`${context} does not resolve to ${relative(output, path)}.`);
    }
    throw error;
  }
}

const requiredRoutes = [
  "/",
  "/getting-started/",
  "/guide/",
  "/reference/",
  "/privacy/",
  "/security/",
  "/licensing/",
  "/support/",
  "/import-logins/",
];
for (const route of requiredRoutes) {
  const outputPath = route.replace(/^\/+/, "");
  const pagePath = !outputPath || outputPath.endsWith("/")
    ? `${outputPath}index.html`
    : outputPath;
  await requireFile(join(output, pagePath), `Required route ${route}`);
}

const privacyPage = await Deno.readTextFile(
  join(output, "privacy/index.html"),
);
assert.match(privacyPage, /<title>Privacy Policy · TabLibrary<\/title>/);
assert.match(privacyPage, /What the app and extension send NuewLabs/);
assert.doesNotMatch(privacyPage, /<\/?html>\s*# Privacy Policy/);
await requireFile(join(output, "assets/og-card.jpg"), "Open Graph image");
await requireFile(join(output, "404.html"), "Not-found page");
await requireFile(join(output, "assets/icon.svg"), "Favicon");

const robots = await Deno.readTextFile(join(output, "robots.txt"));
assert.match(robots, /^User-agent: \*/);
assert(
  robots.split(/\r?\n/).includes(`Sitemap: ${canonicalBase}sitemap.xml`),
);
assert.doesNotMatch(robots, /<!doctype html>|<html\b/i);

const sitemap = await Deno.readTextFile(join(output, "sitemap.xml"));
assert.match(sitemap, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
assert.match(sitemap, /<urlset\b[^>]*>[\s\S]*<\/urlset>\s*$/);
assert.doesNotMatch(
  sitemap,
  /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[\da-f]+;)/i,
);
const locations = [...sitemap.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) =>
  match[1]
);
assert(locations.length > 0, "Sitemap must list public pages.");
assert.equal((sitemap.match(/<url>/g) ?? []).length, locations.length);
for (const route of requiredRoutes) {
  assert(locations.includes(new URL(route.slice(1), canonicalBase).href));
}
assert(!locations.some((url) => url.endsWith("/robots.txt")));
assert(!locations.some((url) => url.endsWith("/sitemap.xml")));
assert(!locations.some((url) => url.endsWith("/404.html")));

const builtFiles = await filesUnder(output);
const pages = builtFiles.filter((path) => extname(path) === ".html");
const mainNavRoutes = new Set([
  "/getting-started/",
  "/guide/",
  "/reference/",
  "/privacy/",
]);
for (const path of pages) {
  const html = await Deno.readTextFile(path);
  assert.doesNotMatch(html, /\{\{|\{%/, `Unrendered template in ${path}.`);
  const route = `/${relative(output, path).split(sep).join("/")}`
    .replace(/index\.html$/, "");
  const currentLinks = [...html.matchAll(
    /<a\s+href="([^"]+)"\s+aria-current="page">/g,
  )].map(([, href]) => href);
  assert.deepEqual(
    currentLinks,
    mainNavRoutes.has(route) ? [`${basePath}${route}`] : [],
    `Current navigation link for ${route}`,
  );
  assert(
    html.includes(`href="${basePath}/support/"`),
    `${route} must link to Support.`,
  );
  const ids = new Set(
    [...html.matchAll(/\sid="([^"]+)"/g)].map(([, id]) => id),
  );
  for (const match of html.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
    const reference = match[1];
    if (reference.startsWith("#")) {
      assert(
        ids.has(decodeURIComponent(reference.slice(1))),
        `No anchor for ${reference} on ${route}.`,
      );
      continue;
    }
    if (
      !reference || /^(?:https?:|mailto:|data:|tel:)/i.test(reference)
    ) continue;
    const url = new URL(reference, canonicalBase);
    if (url.origin !== siteOrigin) continue;
    assert(
      url.pathname.startsWith(`${basePath}/`) ||
        url.pathname === `${basePath}/`,
      `Internal URL is outside the configured base path: ${reference}`,
    );
    const relativeUrl = decodeURIComponent(
      url.pathname.slice(basePath.length).replace(/^\/+/, ""),
    );
    const target = !relativeUrl || relativeUrl.endsWith("/")
      ? `${relativeUrl}index.html`
      : relativeUrl;
    await requireFile(
      join(output, target),
      `${relative(output, path)} → ${reference}`,
    );
  }
}

const css = await Deno.readTextFile(join(output, "assets/site.css"));
assert.doesNotMatch(css, /url\(\s*["']?https?:/i);
console.log(
  `Verified ${pages.length} rendered pages and ${locations.length} sitemap entries.`,
);
