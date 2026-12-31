// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// URL canonicalization, search engine hosts, and saved-page lookup, mirrored
// by `src/organizer.rs`. Both must pass `tests/fixtures/parity.json`.

const TRACKING_PARAMS = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "gbraid",
  "wbraid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "_hsenc",
  "_hsmi",
  "mkt_tok",
  "yclid",
]);

const SEARCH_ENGINE_HOSTS = new Set([
  "google.com",
  "bing.com",
  "duckduckgo.com",
  "search.yahoo.com",
  "yahoo.com",
  "perplexity.ai",
  "kagi.com",
  "ecosia.org",
  "search.brave.com",
]);

function normalizeHost(host) {
  return String(host || "").trim().toLowerCase().replace(/^www\./, "");
}

export function isSearchEngineHost(host) {
  const h = normalizeHost(host);
  if (!h) return false;
  if (SEARCH_ENGINE_HOSTS.has(h)) return true;
  if (h.startsWith("google.")) {
    const rest = h.slice("google.".length);
    return Boolean(rest) && rest.split(".").length <= 2;
  }
  return false;
}

/**
 * Locale-independent order matching Rust's `str` ordering, so canonical keys
 * are identical on every machine and in `src/organizer.rs`.
 */
function compareCodePoints(a, b) {
  const left = Array.from(a, (ch) => ch.codePointAt(0));
  const right = Array.from(b, (ch) => ch.codePointAt(0));
  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return left.length - right.length;
}

/**
 * Produces a canonical comparison key for exact/tracking-variant URL matching
 * without altering the stored raw URL.
 */
export function canonicalUrlKey(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return trimmed;
  }
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port === "80" || parsed.port === "443" ? "" : parsed.port;
  let pathname = parsed.pathname || "/";
  if (pathname.length > 1) {
    pathname = pathname.replace(/\/+$/, "") || "/";
  }
  const keptParams = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    const lower = key.toLowerCase();
    if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) continue;
    keptParams.push([key, value]);
  }
  keptParams.sort((a, b) =>
    compareCodePoints(a[0], b[0]) || compareCodePoints(a[1], b[1])
  );
  const search = keptParams.length
    ? `?${new URLSearchParams(keptParams).toString()}`
    : "";
  const hash = parsed.hash && parsed.hash !== "#" ? parsed.hash : "";
  const hostPort = port ? `${host}:${port}` : host;
  return `https://${hostPort}${pathname}${search}${hash}`;
}

/** The page saved in a library under the same canonical URL, if any. */
export function findPageByUrl(
  tabs,
  workspaceId,
  url,
  { excludeId = null } = {},
) {
  const key = canonicalUrlKey(url);
  if (!key) return null;
  return tabs.find((tab) =>
    tab.workspaceId === workspaceId && tab.libraryId !== excludeId &&
    canonicalUrlKey(tab.url) === key
  ) || null;
}

/** Keeps the first tab for each canonical URL, so a page open twice is listed once. */
export function uniqueByCanonicalUrl(tabs) {
  const seen = new Set();
  return tabs.filter((tab) => {
    const key = canonicalUrlKey(tab.url);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Whether an open page starts checked when saving open pages: web pages only,
 * excluding TabLibrary itself. Browser, extension, and file pages stay
 * selectable but unchecked.
 */
export function isImportPreselected(url, libraryOrigin = "") {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    return !libraryOrigin || parsed.origin !== libraryOrigin;
  } catch {
    return false;
  }
}
