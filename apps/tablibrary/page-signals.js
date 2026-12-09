// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { isSearchEngineHost } from "./organizer.js";

const DOMAIN_GROUP_MIN = 3;

export const PAGE_KINDS = Object.freeze({
  pr: "Pull request",
  issue: "Issue",
  ticket: "Ticket",
  doc: "Document",
  sheet: "Spreadsheet",
  dashboard: "Dashboard",
  search: "Saved search",
  pdf: "PDF",
  video: "Video",
});

const TITLE_SEPARATORS = [" - ", " – ", " — ", " | ", " · "];
const KNOWN_SITE_SUFFIXES = new Set([
  "bing",
  "confluence",
  "duckduckgo",
  "figma",
  "github",
  "gitlab",
  "google docs",
  "google drive",
  "google forms",
  "google search",
  "google sheets",
  "google slides",
  "grafana",
  "jira",
  "linear",
  "loom",
  "notion",
  "vimeo",
  "youtube",
]);
const GENERIC_SUFFIXES = new Set(["dashboard", "dashboards"]);
// Confluence titles end with "<space name> - Confluence".
const SUFFIXES_WITH_SECTION = new Set(["confluence"]);
const TICKET_KEY = /^[A-Z][A-Z0-9]+-\d+$/;

function parseUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return {
      url,
      host: url.hostname.toLowerCase().replace(/^www\./, ""),
      path: url.pathname,
    };
  } catch {
    return null;
  }
}

function isForgeHost(host) {
  return host === "github.com" || host.startsWith("github.") ||
    host === "gitlab.com" || host.startsWith("gitlab.");
}

function isDocHost(host, path) {
  return host === "notion.so" || host.endsWith(".notion.site") ||
    host === "quip.com" || /^\/wiki(\/|$)/.test(path) ||
    host.startsWith("confluence.");
}

function isDashboard(host, path) {
  if (host.includes("grafana") && /^\/d\//.test(path)) return true;
  return /\/dashboards?(\/|$)/i.test(path);
}

function isVideo(host, path) {
  return (host === "youtube.com" && path === "/watch") ||
    host === "youtu.be" ||
    (host === "vimeo.com" && /^\/\d+/.test(path)) ||
    (host === "loom.com" && path.startsWith("/share/"));
}

/**
 * Classifies a page by URL. Returns `{ kind, token }`, where `kind` is a key
 * of PAGE_KINDS or null and `token` is a short identifier such as `#4521`.
 */
export function pageKind(rawUrl) {
  const parsed = parseUrl(rawUrl);
  if (!parsed) return { kind: null, token: null };
  const { url, host, path } = parsed;

  if (/\.pdf$/i.test(path)) return { kind: "pdf", token: null };

  if (isForgeHost(host)) {
    const pr = path.match(/^\/[^/]+\/[^/]+\/pull\/(\d+)/);
    if (pr) return { kind: "pr", token: `#${pr[1]}` };
    const issue = path.match(/^\/[^/]+\/[^/]+\/issues\/(\d+)/);
    if (issue) return { kind: "issue", token: `#${issue[1]}` };
    const mr = path.match(/\/-\/merge_requests\/(\d+)/);
    if (mr) return { kind: "pr", token: `!${mr[1]}` };
    const glIssue = path.match(/\/-\/issues\/(\d+)/);
    if (glIssue) return { kind: "issue", token: `#${glIssue[1]}` };
  }

  const jira = path.match(/\/browse\/([A-Z][A-Z0-9]+-\d+)/);
  if (jira) return { kind: "ticket", token: jira[1] };
  const linear = host === "linear.app" &&
    path.match(/\/issue\/([A-Z][A-Z0-9]+-\d+)/);
  if (linear) return { kind: "ticket", token: linear[1] };
  const selectedIssue = url.searchParams.get("selectedIssue");
  if (selectedIssue && TICKET_KEY.test(selectedIssue)) {
    return { kind: "ticket", token: selectedIssue };
  }

  if (host === "docs.google.com") {
    if (path.startsWith("/spreadsheets/")) {
      return { kind: "sheet", token: null };
    }
    if (/^\/(document|presentation|forms)\//.test(path)) {
      return { kind: "doc", token: null };
    }
  }
  if (isDocHost(host, path)) return { kind: "doc", token: null };
  if (isDashboard(host, path)) return { kind: "dashboard", token: null };
  if (
    isSearchEngineHost(host) &&
    (path.startsWith("/search") || url.searchParams.has("q"))
  ) {
    return { kind: "search", token: null };
  }
  if (isVideo(host, path)) return { kind: "video", token: null };
  return { kind: null, token: null };
}

function brandOf(host) {
  const labels = host.split(".").filter(Boolean);
  const brand = labels.length >= 2 ? labels[labels.length - 2] : labels[0];
  return (brand || "").replace(/[^a-z0-9]/g, "");
}

function splitLastSegment(title) {
  let best = -1;
  let sepLength = 0;
  for (const sep of TITLE_SEPARATORS) {
    const at = title.lastIndexOf(sep);
    if (at > best) {
      best = at;
      sepLength = sep.length;
    }
  }
  if (best <= 0) return null;
  return {
    head: title.slice(0, best).trim(),
    last: title.slice(best + sepLength).trim(),
  };
}

function namesSite(segment, brand) {
  const lower = segment.toLowerCase();
  if (KNOWN_SITE_SUFFIXES.has(lower) || GENERIC_SUFFIXES.has(lower)) {
    return true;
  }
  const compact = lower.replace(/[^a-z0-9]/g, "");
  return brand.length >= 3 && compact.includes(brand);
}

function stripSiteSuffixes(title, brand) {
  let current = title;
  for (;;) {
    const parts = splitLastSegment(current);
    if (!parts || !parts.head || !namesSite(parts.last, brand)) break;
    current = parts.head;
    if (SUFFIXES_WITH_SECTION.has(parts.last.toLowerCase())) {
      const section = splitLastSegment(current);
      if (section?.head) current = section.head;
    }
  }
  return current;
}

function stripForgeTitle(title) {
  const pr = title.match(/^(.+?)(?: by [\w.-]+)? · Pull Request #\d+ · .+$/);
  if (pr) return pr[1].trim();
  const issue = title.match(/^(.+?) · Issue #\d+ · .+$/);
  if (issue) return issue[1].trim();
  return null;
}

/**
 * Display title for a saved page: site suffixes removed and a recognized
 * identifier moved into `token`. The stored title is never changed.
 */
export function cleanTitle(rawTitle, rawUrl) {
  const raw = typeof rawTitle === "string" ? rawTitle.trim() : "";
  const { kind, token: urlToken } = pageKind(rawUrl);
  if (!raw) return { title: "", token: urlToken, kind };
  const parsed = parseUrl(rawUrl);
  const brand = parsed ? brandOf(parsed.host) : "";

  let title = raw;
  let token = urlToken;
  const bracketKey = title.match(/^\[([A-Z][A-Z0-9]+-\d+)\]\s*(.+)$/);
  if (bracketKey) {
    token = token || bracketKey[1];
    title = bracketKey[2];
  }
  title = stripForgeTitle(title) ?? stripSiteSuffixes(title, brand);
  if (token && title.startsWith(`${token} `)) {
    title = title.slice(token.length).trim();
  }
  return { title: title || raw, token, kind };
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Short age label for a saved page (`now`, `4h`, `2d`, `3w`, `4mo`, `1y`) and
 * its ISO date, or null when `savedAt` is missing or invalid.
 */
export function formatSavedAge(savedAt, now = Date.now()) {
  if (typeof savedAt !== "string") return null;
  const savedMs = Date.parse(savedAt);
  if (Number.isNaN(savedMs)) return null;
  const elapsed = Math.max(0, now - savedMs);
  const days = Math.floor(elapsed / DAY);
  let short;
  if (elapsed < HOUR) short = "now";
  else if (elapsed < DAY) short = `${Math.floor(elapsed / HOUR)}h`;
  else if (days < 7) short = `${days}d`;
  else if (days < 35) short = `${Math.floor(days / 7)}w`;
  else if (days < 365) short = `${Math.max(1, Math.floor(days / 30))}mo`;
  else short = `${Math.floor(days / 365)}y`;
  return { short, date: new Date(savedMs).toISOString().slice(0, 10) };
}

/**
 * Groups entries whose host appears at least `minCount` times. Each group
 * takes the position of its host's first entry; other entries keep their
 * order. Returns `{ host, entries }` items, `host` null for a single row.
 */
export function groupByHost(entries, hostOf, minCount = DOMAIN_GROUP_MIN) {
  const counts = new Map();
  for (const entry of entries) {
    const key = hostOf(entry);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const items = [];
  const groups = new Map();
  for (const entry of entries) {
    const key = hostOf(entry);
    if (!key || counts.get(key) < minCount) {
      items.push({ host: null, entries: [entry] });
      continue;
    }
    if (!groups.has(key)) {
      const group = { host: key, entries: [] };
      groups.set(key, group);
      items.push(group);
    }
    groups.get(key).entries.push(entry);
  }
  return items;
}
