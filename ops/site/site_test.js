// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SITE = join(ROOT, "site");

async function siteFiles(directory = SITE) {
  const files = [];
  for await (const entry of Deno.readDir(directory)) {
    const path = join(directory, entry.name);
    if (entry.isDirectory) files.push(...await siteFiles(path));
    else files.push(path);
  }
  return files;
}

function routeFor(path, text) {
  const permalink = text.match(/^permalink:\s*["']?([^"'\s"']+)/m)?.[1];
  if (permalink) return permalink;
  const route = relative(SITE, path).split(sep).join("/");
  if (route.endsWith("/index.md") || route.endsWith("/index.html")) {
    return `/${route.replace(/index\.(md|html)$/, "")}`;
  }
  if (route.endsWith(".md")) return `/${route.slice(0, -3)}/`;
  return `/${route}`;
}

Deno.test("published privacy page follows the canonical policy", async () => {
  const source = await Deno.readTextFile(join(ROOT, "PRIVACY.md"));
  const published = await Deno.readTextFile(
    join(ROOT, "site/privacy/index.md"),
  );
  const frontMatter = `---
layout: default
title: Privacy Policy
description: What TabLibrary stores locally and what the app and extension share.
permalink: /privacy/
---
`;
  assert.equal(published, `${frontMatter}${source}`);
});

Deno.test("installation guides link to the latest release instead of pinned downloads", async () => {
  for (
    const guide of [
      "site/getting-started.md",
      "apps/tablibrary/USER_GUIDE.md",
    ]
  ) {
    const text = await Deno.readTextFile(join(ROOT, guide));
    const releases = text.match(
      /https:\/\/github\.com\/nuewlabs\/tablibrary\/releases[^\s)>\]]*/g,
    ) ?? [];
    assert(
      releases.length > 0 && releases.every((url) => url.endsWith("/latest")),
      `${guide} must link to the latest release, not to a versioned asset.`,
    );
  }
});

Deno.test("site social preview uses the prepared Open Graph image", async () => {
  const layout = await Deno.readTextFile(
    join(ROOT, "site/_layouts/default.html"),
  );
  const source = await Deno.readFile(
    join(ROOT, "ops/store/assets/06-open-graph-card.jpg"),
  );
  const published = await Deno.readFile(join(ROOT, "site/assets/og-card.jpg"));
  assert.match(layout, /\/assets\/og-card\.jpg/);
  assert.deepEqual(published, source);
});

Deno.test("site stages the screenshots and demo videos it shows", async () => {
  const media = [
    "02-search-github-docs-retina.jpg",
    "08-ai-review-diff-retina.jpg",
    "09-extension-popup-retina.jpg",
    "10-local-vault-retina.jpg",
    "11-dashboard-wide.jpg",
    "11-dashboard-wide-retina.jpg",
    "13-dashboard-wide-dark.jpg",
    "13-dashboard-wide-dark-retina.jpg",
    "bulk-tab-offload.mp4",
    "ai-review.mp4",
  ];
  for (const asset of media) {
    const source = await Deno.readFile(join(ROOT, "ops/store/assets", asset));
    const published = await Deno.readFile(join(SITE, "assets", asset));
    assert.deepEqual(
      published,
      source,
      `${asset} must match its source asset.`,
    );
  }
  const landing = await Deno.readTextFile(join(SITE, "index.html"));
  for (const asset of media) assert(landing.includes(asset), asset);
});

// Reads width and height from a JPEG's start-of-frame segment.
function jpegSize(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 2; at < bytes.length;) {
    const marker = view.getUint16(at);
    if (marker >= 0xffc0 && marker <= 0xffc2) {
      return [view.getUint16(at + 7), view.getUint16(at + 5)];
    }
    at += 2 + view.getUint16(at + 2);
  }
  assert.fail("JPEG has no size.");
}

Deno.test("site images keep their proportions", async () => {
  const landing = await Deno.readTextFile(join(SITE, "index.html"));
  const images = [...landing.matchAll(/<img\b[^>]*>/g)].map(([tag]) => tag);
  assert(images.length > 0);
  for (const tag of images) {
    const asset = tag.match(/src="\{\{ '([^']+)'/)[1];
    const size = jpegSize(await Deno.readFile(join(SITE, asset)));
    const declared = [
      Number(tag.match(/\bwidth="(\d+)"/)?.[1]),
      Number(tag.match(/\bheight="(\d+)"/)?.[1]),
    ];
    assert.deepEqual(declared, size, `${asset} must declare its real size.`);
  }

  // The height attribute stretches an image unless CSS sets height to auto.
  const css = await Deno.readTextFile(join(SITE, "assets/site.css"));
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const imageRules = rules.filter(([, selector]) => /\bimg\s*$/.test(selector));
  assert(imageRules.some(([, , body]) => /(?:^|\s)height:\s*auto;/.test(body)));
  for (const [, selector, body] of imageRules) {
    assert.doesNotMatch(
      body,
      /(?:^|\s)height:(?!\s*auto;)/,
      `${selector.trim()} must not fix the image height.`,
    );
  }
});

Deno.test("site pages contain no remote runtime assets", async () => {
  for (const path of await siteFiles()) {
    if (!/\.(html|md|css)$/.test(path)) continue;
    const text = await Deno.readTextFile(path);
    assert.doesNotMatch(text, /<script\b/i);
    assert.doesNotMatch(
      text,
      /<(?:iframe|img|source|video|audio)\b[^>]*\b(?:src|poster)\s*=\s*["']https?:/i,
    );
    assert.doesNotMatch(
      text,
      /<link\b[^>]*\b(?:href\s*=\s*["']https?:|fonts\.|cdn\.)/i,
    );
    assert.doesNotMatch(text, /@import\s+url\(\s*["']?https?:/i);
  }
  const css = await Deno.readTextFile(join(SITE, "assets/site.css"));
  assert.doesNotMatch(css, /url\(\s*["']?https?:/i);
  assert.match(css, /@media \(prefers-color-scheme: light\)/);
  assert.match(css, /:focus-visible/);
});

Deno.test("every local template route resolves to a site page or asset", async () => {
  const files = await siteFiles();
  const pages = new Map();
  for (const path of files) {
    if (!/\.(html|md)$/.test(path)) continue;
    const text = await Deno.readTextFile(path);
    if (relative(SITE, path).split(sep).includes("_layouts")) continue;
    pages.set(routeFor(path, text), path);
  }

  const references = [];
  for (const path of files.filter((entry) => /\.(html|md)$/.test(entry))) {
    const text = await Deno.readTextFile(path);
    for (
      const match of text.matchAll(
        /\{\{\s*["']([^"']+)["']\s*\|\s*(?:relative_url|absolute_url)\s*\}\}/g,
      )
    ) {
      references.push(match[1]);
    }
  }
  for (const reference of references) {
    const asset = join(SITE, reference.replace(/^\/+/, ""));
    assert(
      pages.has(reference) || await Deno.stat(asset).then(() => true).catch(
        () => false,
      ),
      `No page or asset exists for ${reference}.`,
    );
  }
});

Deno.test("site publishes crawler and social metadata", async () => {
  const layout = await Deno.readTextFile(join(SITE, "_layouts/default.html"));
  const robots = await Deno.readTextFile(join(SITE, "robots.txt"));
  const sitemap = await Deno.readTextFile(join(SITE, "sitemap.xml"));
  assert.match(layout, /property="og:image:alt"/);
  assert.match(layout, /property="og:url"/);
  assert.match(layout, /name="twitter:card"/);
  assert.match(layout, /class="skip-link"/);
  assert.match(robots, /Sitemap: \{\{ '\/sitemap\.xml' \| absolute_url \}\}/);
  assert.match(sitemap, /<urlset\b/);
  assert.match(sitemap, /page\.url \| absolute_url/);
});
