// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// URL canonicalization, duplicate detection, and organizer plans, mirrored by
// `src/organizer.rs` for MCP and the broker. Both must pass
// `tests/fixtures/parity.json`.

import { isPinnedTab, PINNED_CATEGORY } from "./query.js";

export const BATCH_THRESHOLD = 180;
export const DEFAULT_BATCH_SIZE = 150;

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
 * Finds non-search domains with at least `minCount` pages so prompts can
 * keep specialized platform pages (e.g. Jira, Confluence, GitHub) coherent.
 */
export function detectDomainClusters(tabs, minCount = 3) {
  const counts = new Map();
  for (const tab of tabs) {
    if (typeof tab?.url !== "string" || !tab.url.trim()) continue;
    let parsed;
    try {
      parsed = new URL(tab.url.trim());
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    const host = normalizeHost(parsed.hostname);
    if (!host || isSearchEngineHost(host)) continue;
    counts.set(host, (counts.get(host) || 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= minCount)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([host, count]) => ({ host, count }));
}

export const GOAL_PRESETS = [
  {
    id: "cleanup",
    title: "Full Library Cleanup",
    description:
      "Organize every page into clean categories with tags and spot semantic duplicates.",
    defaults: {
      preferExistingCategories: true,
      granularity: "auto",
      conciseTags: true,
      detectSemanticDuplicates: true,
    },
  },
  {
    id: "triage",
    title: "Quick Triage",
    description:
      "Focus only on pages in Needs Review or Inbox so curated cards stay untouched.",
    defaults: {
      preferExistingCategories: true,
      granularity: "auto",
      conciseTags: true,
      detectSemanticDuplicates: true,
    },
  },
  {
    id: "dedupe-tag",
    title: "Deduplicate & Tag Only",
    description:
      "Keep all existing categories exactly as they are; add concise tags and flag duplicates.",
    defaults: {
      preferExistingCategories: true,
      granularity: "auto",
      conciseTags: true,
      detectSemanticDuplicates: true,
    },
  },
  {
    id: "regroup",
    title: "Re-group by Project / Topic",
    description:
      "Propose a fresh, coherent category taxonomy across the entire library.",
    defaults: {
      preferExistingCategories: false,
      granularity: "auto",
      conciseTags: true,
      detectSemanticDuplicates: true,
    },
  },
];

export function presetById(id) {
  return GOAL_PRESETS.find((preset) => preset.id === id) || GOAL_PRESETS[0];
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

function keeperScore(tab, originalIndex) {
  let score = 0;
  if (isPinnedTab(tab)) score += 1000;
  const cat = (tab.category || "").trim();
  if (cat && cat !== "Needs Review" && cat !== "Inbox") score += 100;
  else if (cat && cat !== "Needs Review") score += 50;
  const tagCount = Array.isArray(tab.tags) ? tab.tags.length : 0;
  score += Math.min(tagCount, 10) * 5;
  if (
    typeof tab.title === "string" &&
    tab.title.trim() &&
    tab.title.trim() !== tab.url
  ) {
    score += 10;
  }
  if (typeof tab.url === "string" && tab.url.startsWith("https://")) {
    score += 2;
  }
  return { score, originalIndex };
}

/**
 * Finds deterministic exact & canonical-URL duplicates up front.
 * Keeps the strongest representative per canonical URL and excludes duplicates
 * from `uniqueTabs` so the AI does not waste tokens on them.
 */
export function detectExactDuplicates(tabs) {
  const byKey = new Map();
  tabs.forEach((tab, index) => {
    const key = canonicalUrlKey(tab.url);
    if (!key) return;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push({ tab, index });
  });

  const exactDuplicates = [];
  const duplicateIds = new Set();

  for (const entries of byKey.values()) {
    if (entries.length < 2) continue;
    const ranked = [...entries].sort((a, b) => {
      const sa = keeperScore(a.tab, a.index);
      const sb = keeperScore(b.tab, b.index);
      return sb.score - sa.score || sa.originalIndex - sb.originalIndex;
    });
    const keeper = ranked[0].tab;
    for (let i = 1; i < ranked.length; i++) {
      const dup = ranked[i].tab;
      duplicateIds.add(dup.libraryId);
      const sameRaw = (dup.url || "").trim() === (keeper.url || "").trim();
      exactDuplicates.push({
        libraryId: dup.libraryId,
        tab: dup,
        duplicateOfLibraryId: keeper.libraryId,
        duplicateOfTab: keeper,
        source: "exact",
        reason: sameRaw
          ? "Exact duplicate URL"
          : "Same canonical URL (tracking params, protocol, or trailing slash)",
      });
    }
  }

  const uniqueTabs = tabs.filter((tab) => !duplicateIds.has(tab.libraryId));
  return { exactDuplicates, uniqueTabs };
}

export function filterTabsForPreset(uniqueTabs, presetId) {
  if (presetId === "triage") {
    return uniqueTabs.filter((tab) =>
      tab.category === "Needs Review" || tab.category === "Inbox"
    );
  }
  return uniqueTabs;
}

export function buildBatches(tabs, batchSize = DEFAULT_BATCH_SIZE) {
  if (tabs.length <= BATCH_THRESHOLD) return [tabs];
  const size = Math.max(1, batchSize);
  const batches = [];
  for (let i = 0; i < tabs.length; i += size) {
    batches.push(tabs.slice(i, i + size));
  }
  return batches;
}

function truncateText(text, maxLen) {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 1))}…`;
}

/**
 * Strips sensitive query/fragment info (by default) and maps to a compact
 * AI-facing payload indexed `0..N-1`, including browser group & pinned hints.
 */
export function sanitizePage(
  tab,
  index,
  { stripQuery = true, groupNames = null } = {},
) {
  const rawTitle = typeof tab.title === "string" && tab.title.trim()
    ? tab.title.trim()
    : tab.url || "Untitled";
  let hostName = "invalid";
  let pathText = "";
  if (typeof tab.url === "string" && tab.url.trim()) {
    try {
      const parsed = new URL(tab.url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        hostName = parsed.hostname.replace(/^www\./, "") || "web";
        const basePath = parsed.pathname || "/";
        const rawPath = stripQuery
          ? basePath
          : `${basePath}${parsed.search}${parsed.hash}`;
        pathText = truncateText(rawPath, 160);
      } else {
        hostName = parsed.protocol.replace(":", "") || "link";
        if (!stripQuery) {
          pathText = truncateText(`${parsed.pathname}${parsed.search}`, 160);
        }
      }
    } catch {
      hostName = "invalid";
    }
  }
  const page = {
    id: index,
    title: truncateText(rawTitle, 200),
    host: hostName,
    path: pathText,
    category: typeof tab.category === "string" && tab.category.trim()
      ? tab.category.trim()
      : "Needs Review",
    tags: Array.isArray(tab.tags) ? tab.tags.slice(0, 10) : [],
  };
  if (Number.isInteger(tab.groupId) && tab.groupId !== -1 && groupNames) {
    const groupTitle = groupNames.get(tab.groupId);
    if (typeof groupTitle === "string" && groupTitle.trim()) {
      page.group = truncateText(groupTitle.trim(), 80);
    }
  }
  return page;
}

/**
 * Builds the complete zero-prompt-engineering AI prompt plus metadata.
 */
export function buildOrganizationPrompt({
  workspaceName,
  tabs,
  existingCategories = [],
  existingCategoryCounts = null,
  existingTags = [],
  groupNames = null,
  presetId = "cleanup",
  options = {},
}) {
  const preset = presetById(presetId);
  const opts = {
    preferExistingCategories: options.preferExistingCategories ??
      preset.defaults.preferExistingCategories,
    granularity: options.granularity ?? preset.defaults.granularity,
    conciseTags: options.conciseTags ?? preset.defaults.conciseTags,
    detectSemanticDuplicates: options.detectSemanticDuplicates ??
      preset.defaults.detectSemanticDuplicates,
    flagJunkTabs: options.flagJunkTabs ?? true,
    stripQuery: options.stripQuery ?? true,
    groupWebSearches: Boolean(options.groupWebSearches),
    customNote: typeof options.customNote === "string"
      ? options.customNote.trim()
      : "",
    batchInfo: options.batchInfo || null,
  };

  const sanitizedPages = tabs.map((tab, index) =>
    sanitizePage(tab, index, { stripQuery: opts.stripQuery, groupNames })
  );
  const indexToLibraryId = tabs.map((tab) => tab.libraryId);
  const domainClusters = detectDomainClusters(tabs, 3);

  const lines = [
    `You are organizing saved browser bookmarks in the "${workspaceName}" workspace for TabLibrary.`,
    "",
    `Goal: ${preset.title} — ${preset.description}`,
  ];

  if (opts.batchInfo && opts.batchInfo.total > 1) {
    lines.push(
      `Batch: ${opts.batchInfo.current} of ${opts.batchInfo.total} (${tabs.length} pages in this batch).`,
    );
  }

  lines.push("", "Rules:");

  if (preset.id === "dedupe-tag") {
    lines.push(
      "- Keep EVERY page's existing category UNCHANGED. Only update tags and suggest removals.",
    );
  } else {
    if (opts.granularity === "compact") {
      lines.push(
        "- Aim for a compact set of 4–7 clear, high-level categories overall.",
      );
    } else if (opts.granularity === "detailed") {
      lines.push(
        "- Use a detailed set of 8–14 specific categories so distinct topics stay separated.",
      );
    } else {
      lines.push(
        "- Choose clean, clear, human-readable categories (title-cased, concise).",
      );
    }
    lines.push(
      "- Group related pages by their shared initiative, project, or objective, even across different domains and tools. Infer relationships from titles, URL paths, original tab groups, categories, and tags; do not invent initiative names or relationships without supporting evidence.",
      '- Give pages for the same identifiable initiative the same category (e.g., a Jira ticket, GitHub repository, Confluence plan, and dashboard for "Customer Migration" belong together under "Customer Migration"). Initiative grouping takes priority over tool-type and same-domain grouping; do not merge unrelated initiatives merely because they use the same platform.',
      '- When no shared initiative is evident, group equivalent tools by functional type rather than creating separate vendor categories (e.g., Gmail, Outlook, Fastmail -> "Email"; Zoom, Meet, Teams -> "Meetings"; Calendar apps -> "Calendar"; Slack, Discord -> "Messaging").',
      "- When no distinct initiatives are evident, keep related pages on specialized platforms (e.g., Jira, Confluence, GitHub, Linear) together in a coherent platform or workflow category.",
      opts.groupWebSearches
        ? '- Search-engine exception: group kept web search tabs (Google, Bing, DuckDuckGo, Perplexity) under "Saved Searches" instead of a vendor name like "Google".'
        : '- Search-engine exception: NEVER create a "Google", "Bing", "DuckDuckGo", or generic search category solely because pages share a search domain; categorize kept search tabs by the topic of their query.',
      '- Avoid fragmentation: avoid 1-page orphan categories unless genuinely distinct, merge singular/plural or synonymous names into the larger category, and NEVER create vague catch-alls like "Misc", "Miscellaneous", "Other", or "General".',
    );
    if (domainClusters.length) {
      const clusterText = domainClusters
        .slice(0, 8)
        .map((c) => `${c.host} (${c.count})`)
        .join(", ");
      lines.push(
        `- Detected single-domain clusters in this batch: ${clusterText}. Keep related pages coherent, but split a cluster when titles or paths identify different initiatives.`,
      );
    }
    if (opts.preferExistingCategories) {
      if (
        Array.isArray(existingCategoryCounts) && existingCategoryCounts.length
      ) {
        const weighted = existingCategoryCounts
          .slice(0, 40)
          .map((c) => `${c.name} (${c.count})`);
        lines.push(
          `- Prefer reusing existing workspace categories (weighted by current page counts): ${
            JSON.stringify(weighted)
          }`,
        );
      } else if (existingCategories.length) {
        lines.push(
          `- Prefer reusing existing workspace categories where appropriate: ${
            JSON.stringify(existingCategories.slice(0, 40))
          }`,
        );
      }
    } else if (preset.id === "regroup") {
      lines.push(
        "- Design a fresh, coherent project/topic taxonomy rather than keeping messy legacy categories.",
      );
    }
    if (opts.batchInfo && opts.batchInfo.total > 1) {
      lines.push(
        "- Multi-batch consistency: reuse the exact existing category names and casing listed above so all batches merge into one consistent taxonomy.",
      );
    }
  }

  lines.push(
    '- Use `group` (original Chrome tab group title) and `category: "Pinned"` as strong intent signals; NEVER put `"Pinned"` pages in "removals" and NEVER change a `"Pinned"` page\'s category (you may still update its tags).',
  );

  if (opts.conciseTags) {
    lines.push(
      "- Assign 1–3 concise, lowercase kebab-case tags per page (no leading `#`). Make tags orthogonal search facets (content type like `docs`, `runbook`, `dashboard`, `ticket`, `tool`, `article`, or vendor/project) and NEVER repeat the page's category name as a tag.",
    );
  } else {
    lines.push(
      "- Assign relevant tags without a leading `#`, avoiding repeating the page's category name as a tag.",
    );
  }

  if (existingTags.length) {
    lines.push(
      `- Reuse existing tags when they fit: ${
        JSON.stringify(existingTags.slice(0, 40))
      }`,
    );
  }

  if (opts.detectSemanticDuplicates) {
    lines.push(
      '- Flag clear semantic duplicates (same article/tool/doc saved under different URLs or mirrors) in "removals", keeping the best entry in "duplicateOf" and explaining briefly in "reason".',
    );
  }
  if (opts.flagJunkTabs) {
    lines.push(
      '- Flag obvious broken or ephemeral junk pages (SSO/login prompts, OAuth callback redirects, 404/Access Denied error pages, blank/new-tab placeholders) in "removals" with a clear `"reason"` and no "duplicateOf" field (never use null). If a page is merely outdated or read-later rather than broken, keep it and tag it `"stale"` instead of removing.',
    );
  }
  if (!opts.detectSemanticDuplicates && !opts.flagJunkTabs) {
    lines.push('- Do NOT suggest removals; return "removals": [].');
  }

  lines.push(
    '- Omit pages from "updates" if neither their category nor tags need changing.',
    '- Pages omitted from both "updates" and "removals" stay unchanged. Related pages are not necessarily duplicates; keep distinct resources for the same initiative.',
  );

  if (opts.customNote) {
    lines.push(`- Extra user preference: ${opts.customNote}`);
  }

  lines.push(
    "",
    "Required JSON output schema:",
    ...planOutputInstructions(),
    "",
    `Pages (${sanitizedPages.length}):`,
    JSON.stringify(sanitizedPages),
    "",
    "Return ONLY the JSON plan object, not the input pages array or a category/group mapping. Before replying, verify schemaVersion is 1, both updates and removals are arrays, and every referenced ID belongs to the pages above.",
  );

  const prompt = lines.join("\n");
  return {
    prompt,
    sanitizedPages,
    indexToLibraryId,
    pageCount: sanitizedPages.length,
    estimatedTokens: Math.ceil(prompt.length / 4),
  };
}

/**
 * Forgivingly extracts JSON from raw pasted AI output (handles markdown fences
 * and leading/trailing prose).
 */
export function extractJsonFromReply(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) {
    return { ok: false, error: "Paste the JSON response from your AI first." };
  }
  const trimmed = rawText.trim();

  // 1. Direct parse
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    // Continue to fence / balanced-brace extraction.
  }

  // 2. Markdown fenced code blocks (preferring ```json)
  const fenceMatches = [
    ...trimmed.matchAll(/```(?:json)?\s*\n?([\s\S]*?)```/gi),
  ];
  for (const match of fenceMatches) {
    const candidate = match[1].trim();
    if (!candidate) continue;
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      // Try next block or fallback.
    }
  }

  // 3. Balanced outermost `{ ... }` scan respecting JSON strings & escapes
  const start = trimmed.indexOf("{");
  if (start >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          const candidate = trimmed.slice(start, i + 1);
          try {
            return { ok: true, value: JSON.parse(candidate) };
          } catch (err) {
            return {
              ok: false,
              error: `Found a JSON block, but parsing failed: ${err.message}`,
            };
          }
        }
      }
    }
  }

  return {
    ok: false,
    error: "Could not find a valid JSON object in the pasted response.",
  };
}

function planOutputInstructions() {
  return [
    "Reply ONLY with a single valid JSON object matching this exact structure. Do not include markdown, code fences, explanations, or extra fields.",
    JSON.stringify(
      {
        schemaVersion: 1,
        summary: "Short summary",
        updates: [{ id: 0, category: "Category Name", tags: ["tag-one"] }],
        removals: [{ id: 5, duplicateOf: 0, reason: "Why it is a duplicate" }],
      },
      null,
      2,
    ),
    "",
    'The entries above illustrate the structure only; do not copy the example IDs or invent changes. Always include "schemaVersion": 1, a short "summary" string, and both "updates" and "removals" arrays. Use [] for either array when there are no changes of that type.',
    'Every "id" and "duplicateOf" must be a valid integer ID from the original pages array, never null, a URL, title, libraryId, or numeric string. Omit "duplicateOf" only for junk removals that are not duplicates of another page.',
    'No removal may point to itself or another removed page. Include each ID at most once per array, and do not list a removed page in "updates".',
    'Each update must include a non-empty "category" string of at most 160 characters and a "tags" array of concise strings (each at most 128 characters, at most 64 tags). Each removal must include a brief "reason" string.',
  ];
}

export function buildFixPrompt(errorMessage) {
  return [
    "Your previous reply could not be parsed/validated by TabLibrary.",
    `Error: ${errorMessage}`,
    "",
    ...planOutputInstructions(),
  ].join("\n");
}

function sameTagList(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function failPlan(error) {
  return { ok: false, error, fixPrompt: buildFixPrompt(error) };
}

/**
 * Validates pasted AI JSON against the submitted page index map, merges
 * deterministic exact duplicates, and produces a reviewable diff plan.
 */
export function parseAndValidatePlan(rawText, {
  indexToLibraryId,
  tabsById,
  exactDuplicates = [],
  presetId = "cleanup",
  existingCategories = [],
}) {
  const extracted = extractJsonFromReply(rawText);
  if (!extracted.ok) {
    return failPlan(extracted.error);
  }

  const root = extracted.value;
  if (!root || typeof root !== "object" || Array.isArray(root)) {
    return failPlan("The AI output must be a JSON object.");
  }

  if (root.schemaVersion !== undefined && root.schemaVersion !== 1) {
    return failPlan("Expected schemaVersion: 1 in the JSON object.");
  }
  if (
    root.schemaVersion === undefined &&
    !Array.isArray(root.updates) &&
    !Array.isArray(root.removals)
  ) {
    return failPlan(
      "Expected schemaVersion: 1 with updates and/or removals arrays.",
    );
  }

  const rawUpdates = root.updates === undefined ? [] : root.updates;
  const rawRemovals = root.removals === undefined ? [] : root.removals;

  if (!Array.isArray(rawUpdates)) {
    return failPlan('The "updates" field must be an array.');
  }
  if (!Array.isArray(rawRemovals)) {
    return failPlan('The "removals" field must be an array.');
  }

  const pageCount = indexToLibraryId.length;
  const resolveId = (num, fieldName) => {
    if (!Number.isInteger(num) || num < 0 || num >= pageCount) {
      return {
        error: `${fieldName} (${num}) is outside valid page range 0..${
          Math.max(0, pageCount - 1)
        }.`,
      };
    }
    const libraryId = indexToLibraryId[num];
    const tab = tabsById.get(libraryId);
    if (!tab) {
      return { error: `Page for ${fieldName} (${num}) no longer exists.` };
    }
    return { libraryId, tab };
  };

  // 1. Validate AI removals
  const aiRemovals = [];
  const aiRemovedSet = new Set();
  for (const item of rawRemovals) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return failPlan('Every item in "removals" must be an object.');
    }
    const target = resolveId(item.id, "removal id");
    if (target.error) return failPlan(target.error);
    if (isPinnedTab(target.tab)) continue;
    if (aiRemovedSet.has(target.libraryId)) {
      return failPlan(`Duplicate removal entry for page id ${item.id}.`);
    }

    let dupLibraryId = null;
    let dupTab = null;
    if (item.duplicateOf !== undefined && item.duplicateOf !== null) {
      if (item.duplicateOf === item.id) {
        return failPlan(
          `Removal for id ${item.id} cannot mark itself as duplicateOf.`,
        );
      }
      const keeper = resolveId(item.duplicateOf, "duplicateOf");
      if (keeper.error) return failPlan(keeper.error);
      dupLibraryId = keeper.libraryId;
      dupTab = keeper.tab;
    }

    const reason = typeof item.reason === "string" && item.reason.trim()
      ? item.reason.trim().slice(0, 240)
      : "Semantic duplicate";
    aiRemovedSet.add(target.libraryId);
    aiRemovals.push({
      libraryId: target.libraryId,
      tab: target.tab,
      duplicateOfLibraryId: dupLibraryId,
      duplicateOfTab: dupTab,
      source: "ai",
      reason,
    });
  }

  // Reject chained removals where duplicateOf itself is removed
  for (const rem of aiRemovals) {
    if (
      rem.duplicateOfLibraryId && aiRemovedSet.has(rem.duplicateOfLibraryId)
    ) {
      return failPlan(
        `Invalid removal: kept page "${
          rem.duplicateOfTab?.title || rem.duplicateOfLibraryId
        }" is also listed in removals.`,
      );
    }
  }

  // 2. Validate AI updates
  const existingCatSet = new Set(existingCategories);
  const proposedNewCats = new Set();
  const seenUpdateIds = new Set();
  const updates = [];
  let unchangedCount = 0;

  for (const item of rawUpdates) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return failPlan('Every item in "updates" must be an object.');
    }
    const target = resolveId(item.id, "update id");
    if (target.error) return failPlan(target.error);

    // Removals take precedence if AI listed an ID in both updates and removals.
    if (aiRemovedSet.has(target.libraryId)) continue;
    if (seenUpdateIds.has(target.libraryId)) {
      return failPlan(`Duplicate update entry for page id ${item.id}.`);
    }
    seenUpdateIds.add(target.libraryId);

    const tab = target.tab;
    const oldCategory = tab.category;
    let newCategory = oldCategory;
    if (
      presetId !== "dedupe-tag" &&
      oldCategory !== PINNED_CATEGORY &&
      item.category !== undefined
    ) {
      if (typeof item.category !== "string") {
        return failPlan(`Invalid category for page id ${item.id}.`);
      }
      const trimmedCat = item.category.trim();
      if (!trimmedCat || trimmedCat.length > 160) {
        return failPlan(
          `Category for page id ${item.id} must be 1–160 characters.`,
        );
      }
      newCategory = trimmedCat.toLowerCase() === PINNED_CATEGORY.toLowerCase()
        ? PINNED_CATEGORY
        : trimmedCat;
    }

    const oldTags = Array.isArray(tab.tags) ? tab.tags : [];
    let newTags = [...oldTags];
    if (item.tags !== undefined) {
      if (!Array.isArray(item.tags)) {
        return failPlan(`Tags for page id ${item.id} must be an array.`);
      }
      const normalizedTags = [];
      const tagSeen = new Set();
      for (const rawTag of item.tags) {
        if (typeof rawTag !== "string") {
          return failPlan(
            `Every tag for page id ${item.id} must be text.`,
          );
        }
        const cleanTag = rawTag.trim().replace(/^#+/, "").trim();
        if (!cleanTag) continue;
        if (cleanTag.length > 128) {
          return failPlan(
            `Tag "${cleanTag.slice(0, 24)}…" exceeds 128 characters.`,
          );
        }
        const key = cleanTag.toLowerCase();
        if (tagSeen.has(key)) continue;
        tagSeen.add(key);
        normalizedTags.push(cleanTag);
      }
      if (normalizedTags.length > 64) {
        return failPlan(`Page id ${item.id} has more than 64 tags.`);
      }
      newTags = normalizedTags;
    }

    const categoryChanged = newCategory !== oldCategory;
    const tagsChanged = !sameTagList(oldTags, newTags);
    if (!categoryChanged && !tagsChanged) {
      unchangedCount++;
      continue;
    }

    const isNewCategory = categoryChanged && !existingCatSet.has(newCategory);
    if (isNewCategory) proposedNewCats.add(newCategory);

    updates.push({
      libraryId: target.libraryId,
      tab,
      oldCategory,
      newCategory,
      isNewCategory,
      oldTags,
      newTags,
      categoryChanged,
      tagsChanged,
    });
  }

  const omittedCount = Math.max(
    0,
    pageCount - seenUpdateIds.size - aiRemovedSet.size,
  );
  const removals = [...exactDuplicates, ...aiRemovals];
  const summary = typeof root.summary === "string" && root.summary.trim()
    ? root.summary.trim().slice(0, 300)
    : `${updates.length} updates, ${removals.length} removals`;

  return {
    ok: true,
    plan: {
      summary,
      removals,
      updates,
      newCategories: [...proposedNewCats].sort((a, b) => a.localeCompare(b)),
      unchangedCount: unchangedCount + omittedCount,
      omittedCount,
    },
  };
}

/**
 * Immutably applies checked removals and updates strictly inside `workspaceId`.
 * Never alters url, title, pinned, groupId, workspaceId, libraryId, or extra fields.
 */
export function applyOrganizationPlan(
  libraryData,
  workspaceId,
  { removeIds = [], updates = [] },
) {
  const nextData = structuredClone(libraryData);
  const removeSet = new Set(removeIds);
  const updateMap = new Map(
    updates.map((u) => [
      u.libraryId,
      { category: u.newCategory, tags: [...u.newTags] },
    ]),
  );

  let removedCount = 0;
  let updatedCount = 0;
  const keptTabs = [];

  for (const tab of nextData.tabs) {
    if (tab.workspaceId !== workspaceId) {
      keptTabs.push(tab);
      continue;
    }
    if (removeSet.has(tab.libraryId) && !isPinnedTab(tab)) {
      removedCount++;
      continue;
    }
    const patch = updateMap.get(tab.libraryId);
    if (patch) {
      if (!isPinnedTab(tab)) {
        tab.category = patch.category;
      }
      tab.tags = patch.tags;
      updatedCount++;
    }
    keptTabs.push(tab);
  }

  nextData.tabs = keptTabs;
  return { nextData, removedCount, updatedCount };
}
