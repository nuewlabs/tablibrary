// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Search parsing and ranking, mirrored by `src/query.rs` for MCP and the API.
// Both must pass `tests/fixtures/parity.json`.

export const REVIEW_CATEGORY = "Needs Review";
export const PINNED_CATEGORY = "Pinned";

export function isPinnedCategory(cat) {
  return typeof cat === "string" && cat.trim() === PINNED_CATEGORY;
}

export function isPinnedTab(tab) {
  return isPinnedCategory(tab?.category);
}

/**
 * Category a page is stored under. A legacy `pinned: true` flag (old
 * libraries, Chrome tab exports) places the page in the Pinned category.
 */
export function storedCategory(category, legacyPinned = false) {
  if (
    legacyPinned ||
    (typeof category === "string" &&
      category.trim().toLowerCase() === PINNED_CATEGORY.toLowerCase())
  ) {
    return PINNED_CATEGORY;
  }
  return category;
}

const OPERATOR_KEYS = new Set([
  "lib",
  "library",
  "ws",
  "workspace",
  "t",
  "tag",
  "tags",
  "site",
  "host",
  "cat",
  "category",
  "is",
  "note",
  "notes",
]);

function normalizeIsFlag(raw) {
  const value = raw.toLowerCase();
  if (value === "pinned") return "pinned";
  if (value === "review") return "review";
  if (value === "dupe" || value === "duplicate" || value === "duplicates") {
    return "dupe";
  }
  if (value === "stale") return "stale";
  if (value === "open") return "open";
  if (value === "note" || value === "notes") return "note";
  if (value === "login" || value === "logins") return "login";
  if (value === "secure" || value === "secret") return "secure";
  return null;
}

function readWordOrQuoted(input, start) {
  let i = start;
  const first = input[i];
  if (first === '"' || first === "'") {
    i++;
    let out = "";
    while (i < input.length && input[i] !== first) {
      out += input[i];
      i++;
    }
    if (i < input.length && input[i] === first) i++;
    return { text: out, next: i, quoted: true };
  }
  let out = "";
  while (i < input.length && !/\s/.test(input[i])) {
    out += input[i];
    i++;
  }
  return { text: out, next: i, quoted: false };
}

function readCommaValue(input, start) {
  let i = start;
  const first = input[i];
  if (first === '"' || first === "'") {
    i++;
    let out = "";
    while (i < input.length && input[i] !== first) {
      out += input[i];
      i++;
    }
    if (i < input.length && input[i] === first) i++;
    return { text: out, next: i };
  }
  let out = "";
  while (i < input.length && !/\s/.test(input[i]) && input[i] !== ",") {
    out += input[i];
    i++;
  }
  return { text: out, next: i };
}

function skipHorizontalSpace(input, start) {
  let i = start;
  while (i < input.length && (input[i] === " " || input[i] === "\t")) i++;
  return i;
}

function readCommaValues(input, start) {
  let pos = start;
  const rawValues = [];
  const displayValues = [];
  let hadComma = false;
  if (pos < input.length && !/\s/.test(input[pos])) {
    while (pos < input.length) {
      const { text, next } = readCommaValue(input, pos);
      const display = text.trim();
      const cleaned = display.toLowerCase();
      if (cleaned) {
        displayValues.push(display);
        rawValues.push(cleaned);
      }
      pos = next;
      const afterItem = skipHorizontalSpace(input, pos);
      if (afterItem < input.length && input[afterItem] === ",") {
        hadComma = true;
        pos = skipHorizontalSpace(input, afterItem + 1);
        continue;
      }
      break;
    }
  }
  return { rawValues, displayValues, hadComma, next: pos };
}

/**
 * Parse search query text into structured operators and search words.
 * Supported operators (with optional leading `-` to negate):
 * - `tag:` / `tags:` (comma-separated OR group; repeat clause for AND)
 * - `site:` / `host:` (hostname or subdomain)
 * - `cat:` / `category:` (quoted values allowed, e.g. `cat:"Needs Review"`)
 * - `is:` (`pinned`, `review`, `dupe`|`duplicate`|`duplicates`, `stale`)
 * - `-word` / `-"phrase"` (negative text exclusion)
 */
export function parseStructuredQuery(raw = "") {
  const input = String(raw || "");
  const parsed = {
    libraries: [],
    negLibraries: [],
    tags: [],
    negTags: [],
    sites: [],
    negSites: [],
    categories: [],
    negCategories: [],
    states: [],
    negStates: [],
    notes: [],
    negNotes: [],
    words: [],
    negWords: [],
    hasStructured: false,
  };

  let i = 0;
  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i])) i++;
    if (i >= input.length) break;

    let negated = false;
    let tokenStart = i;
    if (input[i] === "-" && i + 1 < input.length && !/\s/.test(input[i + 1])) {
      negated = true;
      tokenStart = i + 1;
    }

    if (input[tokenStart] === "#") {
      if (tokenStart + 1 >= input.length || /\s/.test(input[tokenStart + 1])) {
        i = tokenStart + 1;
        continue;
      }
      const { rawValues, hadComma, next } = readCommaValues(
        input,
        tokenStart + 1,
      );
      i = next;
      if (!hadComma && rawValues.length === 1 && /^\d+$/.test(rawValues[0])) {
        const word = `#${rawValues[0]}`;
        if (negated) {
          parsed.negWords.push(word);
          parsed.hasStructured = true;
        } else {
          parsed.words.push(word);
        }
      } else if (rawValues.length) {
        applyOperator(parsed, "tag", negated, rawValues);
      }
      continue;
    }

    const colonIdx = findOperatorColon(input, tokenStart);
    if (colonIdx !== -1) {
      const key = input.slice(tokenStart, colonIdx).toLowerCase();
      if (OPERATOR_KEYS.has(key)) {
        const afterColon = colonIdx + 1;
        const pos = skipHorizontalSpace(input, afterColon);
        const isProseFallback = key === "is" &&
          pos > afterColon &&
          pos < input.length &&
          normalizeIsFlag(readCommaValue(input, pos).text.trim()) === null;
        if (!isProseFallback) {
          const { rawValues, next } = readCommaValues(input, pos);
          i = next;
          if (rawValues.length) {
            applyOperator(parsed, key, negated, rawValues);
          }
          continue;
        }
      }
    }

    const { text, next } = readWordOrQuoted(input, tokenStart);
    i = next;
    const lowered = text.trim().toLowerCase();
    if (!lowered) continue;
    if (negated) {
      parsed.negWords.push(lowered);
      parsed.hasStructured = true;
    } else {
      parsed.words.push(lowered);
    }
  }

  return parsed;
}

function findOperatorColon(input, start) {
  let i = start;
  while (i < input.length) {
    const ch = input[i];
    if (ch === ":") return i > start ? i : -1;
    if (!/[a-zA-Z]/.test(ch)) return -1;
    i++;
  }
  return -1;
}

function applyOperator(parsed, key, negated, values) {
  if (
    key === "lib" || key === "library" || key === "ws" || key === "workspace"
  ) {
    if (negated) parsed.negLibraries.push(values);
    else parsed.libraries.push(values);
    parsed.hasStructured = true;
    return;
  }
  if (key === "t" || key === "tag" || key === "tags") {
    const clean = values.map((v) => v.replace(/^#+/, "")).filter(Boolean);
    if (!clean.length) return;
    if (negated) parsed.negTags.push(clean);
    else parsed.tags.push(clean);
    parsed.hasStructured = true;
    return;
  }
  if (key === "site" || key === "host") {
    const clean = values.map((v) => v.replace(/^www\./, "")).filter(Boolean);
    if (!clean.length) return;
    if (negated) parsed.negSites.push(clean);
    else parsed.sites.push(clean);
    parsed.hasStructured = true;
    return;
  }
  if (key === "cat" || key === "category") {
    if (negated) parsed.negCategories.push(values);
    else parsed.categories.push(values);
    parsed.hasStructured = true;
    return;
  }
  if (key === "is") {
    const flags = values.map(normalizeIsFlag).filter(Boolean);
    if (!flags.length) return;
    if (negated) parsed.negStates.push(flags);
    else parsed.states.push(flags);
    parsed.hasStructured = true;
    return;
  }
  if (key === "note" || key === "notes") {
    if (negated) parsed.negNotes.push(values);
    else parsed.notes.push(values);
    parsed.hasStructured = true;
  }
}

export function hostNameOf(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname.toLowerCase().replace(/^www\./, "") ||
      parsed.protocol.toLowerCase().replace(":", "");
  } catch {
    return "";
  }
}

export function buildUrlCounts(tabs) {
  const counts = new Map();
  for (const tab of tabs) {
    if (!tab?.url) continue;
    counts.set(tab.url, (counts.get(tab.url) || 0) + 1);
  }
  return counts;
}

function tagMatches(tabTagsLower, pattern, knownTags) {
  if (knownTags && knownTags.has(pattern)) {
    return tabTagsLower.some((t) => t === pattern);
  }
  return knownTags
    ? tabTagsLower.some((t) => t.startsWith(pattern))
    : tabTagsLower.some((t) => t === pattern);
}

function siteMatches(tabHost, needle) {
  if (!tabHost || !needle) return false;
  return tabHost === needle || tabHost.endsWith(`.${needle}`);
}

function categoryMatches(tabCategoryLower, needle) {
  if (tabCategoryLower === needle) return true;
  const tokens = tabCategoryLower.split(/[\s/&_-]+/).filter(Boolean);
  return tokens.includes(needle);
}

function stateMatches(
  tab,
  flag,
  dupes,
  loginPageIds,
  securePageIds,
  openPageIds,
  pinnedCategoriesByWorkspace,
) {
  if (flag === "pinned") {
    if (pinnedCategoriesByWorkspace) {
      return Boolean(
        pinnedCategoriesByWorkspace.get(tab?.workspaceId)?.has(tab?.category),
      );
    }
    return isPinnedTab(tab);
  }
  if (flag === "review") {
    return (tab.category || REVIEW_CATEGORY) === REVIEW_CATEGORY;
  }
  if (flag === "dupe") return (dupes?.get(tab.url) || 0) > 1;
  if (flag === "stale") {
    return (tab.tags || []).some((t) => String(t).toLowerCase() === "stale");
  }
  if (flag === "open") {
    return Boolean(openPageIds?.has?.(tab.libraryId));
  }
  if (flag === "note") {
    return typeof tab.notesMarkdown === "string" &&
      tab.notesMarkdown.trim().length > 0;
  }
  if (flag === "login") {
    return Boolean(loginPageIds?.has?.(tab.libraryId));
  }
  if (flag === "secure") {
    return Boolean(securePageIds?.has?.(tab.libraryId));
  }
  return false;
}

function libraryMatches(tab, needle, workspaceNames) {
  const wsId = String(tab.workspaceId || "").trim().toLowerCase();
  if (wsId && categoryMatches(wsId, needle)) return true;
  const wsName = workspaceNames?.get?.(tab.workspaceId);
  if (wsName) {
    return categoryMatches(String(wsName).trim().toLowerCase(), needle);
  }
  return false;
}

export function matchesStructuredFilters(tab, parsed, context = {}) {
  const {
    knownTags = null,
    dupes = null,
    workspaceNames = null,
    loginPageIds = null,
    securePageIds = null,
    openPageIds = null,
    pinnedCategoriesByWorkspace = null,
  } = context;
  const tabTagsLower = (tab.tags || []).map((t) => String(t).toLowerCase());
  const tabHost = hostNameOf(tab.url || "");
  const tabCatLower =
    String(tab.category || REVIEW_CATEGORY).trim().toLowerCase() ||
    REVIEW_CATEGORY.toLowerCase();

  for (const group of parsed.libraries || []) {
    if (!group.some((needle) => libraryMatches(tab, needle, workspaceNames))) {
      return false;
    }
  }
  for (const group of parsed.negLibraries || []) {
    if (group.some((needle) => libraryMatches(tab, needle, workspaceNames))) {
      return false;
    }
  }
  for (const group of parsed.tags) {
    if (
      !group.some((pattern) => tagMatches(tabTagsLower, pattern, knownTags))
    ) {
      return false;
    }
  }
  for (const group of parsed.negTags) {
    if (group.some((pattern) => tagMatches(tabTagsLower, pattern, knownTags))) {
      return false;
    }
  }
  for (const group of parsed.sites) {
    if (!group.some((needle) => siteMatches(tabHost, needle))) return false;
  }
  for (const group of parsed.negSites) {
    if (group.some((needle) => siteMatches(tabHost, needle))) return false;
  }
  for (const group of parsed.categories) {
    if (!group.some((needle) => categoryMatches(tabCatLower, needle))) {
      return false;
    }
  }
  for (const group of parsed.negCategories) {
    if (group.some((needle) => categoryMatches(tabCatLower, needle))) {
      return false;
    }
  }
  for (const group of parsed.states) {
    if (
      !group.some((flag) =>
        stateMatches(
          tab,
          flag,
          dupes,
          loginPageIds,
          securePageIds,
          openPageIds,
          pinnedCategoriesByWorkspace,
        )
      )
    ) {
      return false;
    }
  }
  for (const group of parsed.negStates) {
    if (
      group.some((flag) =>
        stateMatches(
          tab,
          flag,
          dupes,
          loginPageIds,
          securePageIds,
          openPageIds,
          pinnedCategoriesByWorkspace,
        )
      )
    ) {
      return false;
    }
  }
  const tabNoteLower = typeof tab.notesMarkdown === "string"
    ? tab.notesMarkdown.toLowerCase()
    : "";
  for (const group of parsed.notes || []) {
    if (!group.some((needle) => needle && tabNoteLower.includes(needle))) {
      return false;
    }
  }
  for (const group of parsed.negNotes || []) {
    if (group.some((needle) => needle && tabNoteLower.includes(needle))) {
      return false;
    }
  }
  if (parsed.negWords.length) {
    const hay = `${tab.title || ""} ${tab.url || ""} ${tab.category || ""} ${
      tabTagsLower.join(" ")
    }`.toLowerCase();
    if (parsed.negWords.some((w) => hay.includes(w))) return false;
  }
  return true;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// One-line excerpt of a plaintext note around the first `note:` match, for result rows.
export function noteMatchSnippet(markdown, needles, radius = 60) {
  if (typeof markdown !== "string" || !markdown) return "";
  const flat = markdown.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  let at = -1;
  let len = 0;
  for (const needle of needles || []) {
    if (!needle) continue;
    const idx = lower.indexOf(needle.toLowerCase());
    if (idx !== -1 && (at === -1 || idx < at)) {
      at = idx;
      len = needle.length;
    }
  }
  if (at === -1) return "";
  const start = Math.max(0, at - radius);
  const end = Math.min(flat.length, at + len + radius);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${
    end < flat.length ? "…" : ""
  }`;
}

export function scoreWords(tab, words) {
  if (!words.length) return 1;
  const title = (tab.title || "").toLowerCase();
  const host = hostNameOf(tab.url || "");
  const fields = [
    [host, 40],
    [(tab.tags || []).join(" ").toLowerCase(), 30],
    [String(tab.category || "").toLowerCase(), 20],
    [(tab.url || "").toLowerCase(), 10],
  ];
  let total = 0;
  for (const word of words) {
    let best = 0;
    if (title.startsWith(word)) best = 100;
    else if (new RegExp(`\\b${escapeRegExp(word)}`).test(title)) best = 80;
    else if (title.includes(word)) best = 60;
    for (const [text, weight] of fields) {
      if (!best && text.includes(word)) best = weight;
    }
    if (!best) return 0;
    total += best;
  }
  return total;
}

export function filterAndRankTabs(tabs, rawQuery, context = {}) {
  const parsed = typeof rawQuery === "string"
    ? parseStructuredQuery(rawQuery)
    : rawQuery;
  const dupes = context.dupes || buildUrlCounts(tabs);
  const scored = [];
  for (let order = 0; order < tabs.length; order++) {
    const tab = tabs[order];
    if (!matchesStructuredFilters(tab, parsed, { ...context, dupes })) continue;
    const score = scoreWords(tab, parsed.words);
    if (score <= 0) continue;
    scored.push({ tab, order, score });
  }
  if (parsed.words.length) {
    scored.sort((a, b) => b.score - a.score || a.order - b.order);
  }
  return scored;
}

function normalizeOperatorKind(key) {
  if (
    key === "lib" || key === "library" || key === "ws" || key === "workspace"
  ) {
    return "lib";
  }
  if (key === "t" || key === "tag" || key === "tags") return "tag";
  if (key === "site" || key === "host") return "site";
  if (key === "cat" || key === "category") return "cat";
  if (key === "is") return "is";
  if (key === "note" || key === "notes") return "note";
  return null;
}

function scanCommaContext(input, pos, kind, negated, stripLeadingHashes) {
  let itemCount = 0;
  if (!/\s/.test(input[pos])) {
    while (pos < input.length) {
      const itemStart = pos;
      const { text, next, closedQuote } = scanCommaValue(input, pos);
      itemCount++;
      if (next === input.length && !closedQuote) {
        if (
          stripLeadingHashes && itemCount === 1 && /^\d+$/.test(text.trim())
        ) {
          return { done: true, result: null, next };
        }
        const leadingHashes = stripLeadingHashes
          ? (text.match(/^#+/)?.[0].length || 0)
          : 0;
        return {
          done: true,
          result: {
            kind,
            negated,
            partial: text.slice(leadingHashes).trim().toLowerCase(),
            replaceFrom: itemStart + leadingHashes,
          },
          next,
        };
      }
      pos = next;
      const afterItem = skipHorizontalSpace(input, pos);
      if (afterItem < input.length && input[afterItem] === ",") {
        pos = skipHorizontalSpace(input, afterItem + 1);
        if (pos === input.length) {
          return {
            done: true,
            result: { kind, negated, partial: "", replaceFrom: pos },
            next: pos,
          };
        }
        continue;
      }
      break;
    }
  }
  return { done: false, result: null, next: pos };
}

function scanCommaValue(input, start) {
  let i = start;
  const first = input[i];
  if (first === '"' || first === "'") {
    i++;
    let out = "";
    while (i < input.length && input[i] !== first) {
      out += input[i];
      i++;
    }
    const closed = i < input.length && input[i] === first;
    if (closed) i++;
    return { text: out, next: i, closedQuote: closed };
  }
  let out = "";
  while (i < input.length && !/\s/.test(input[i]) && input[i] !== ",") {
    out += input[i];
    i++;
  }
  return { text: out, next: i, closedQuote: false };
}

export function formatOperatorValue(value) {
  const str = String(value);
  if (!/\s/.test(str)) return str;
  const escaped = str.replace(/"/g, "");
  return `"${escaped}"`;
}

/**
 * Inspects an in-progress filter operator at the end of a query string for UI autocomplete.
 */
export function getOperatorContext(raw = "") {
  const input = String(raw || "");
  let i = 0;

  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i])) i++;
    if (i >= input.length) break;

    let negated = false;
    let tokenStart = i;
    if (input[i] === "-") {
      if (i + 1 === input.length) {
        return { kind: "negate", negated: true, partial: "", replaceFrom: i };
      }
      if (!/\s/.test(input[i + 1])) {
        negated = true;
        tokenStart = i + 1;
      }
    }

    if (input[tokenStart] === "#") {
      if (tokenStart + 1 === input.length) {
        return {
          kind: "tag",
          negated,
          partial: "",
          replaceFrom: tokenStart + 1,
        };
      }
      if (/\s/.test(input[tokenStart + 1])) {
        i = tokenStart + 1;
        continue;
      }
      const scanned = scanCommaContext(
        input,
        tokenStart + 1,
        "tag",
        negated,
        true,
      );
      if (scanned.done) return scanned.result;
      i = scanned.next;
      continue;
    }

    const colonIdx = findOperatorColon(input, tokenStart);
    if (colonIdx !== -1) {
      const rawKey = input.slice(tokenStart, colonIdx).toLowerCase();
      const kind = normalizeOperatorKind(rawKey);
      if (kind) {
        const afterColon = colonIdx + 1;
        const pos = skipHorizontalSpace(input, afterColon);
        const isProseFallback = kind === "is" &&
          pos > afterColon &&
          pos < input.length &&
          normalizeIsFlag(readCommaValue(input, pos).text.trim()) === null;
        if (!isProseFallback) {
          if (pos === input.length) {
            return { kind, negated, partial: "", replaceFrom: pos };
          }
          const scanned = scanCommaContext(input, pos, kind, negated, false);
          if (scanned.done) return scanned.result;
          i = scanned.next;
          continue;
        }
      }
    }

    const { next } = readWordOrQuoted(input, tokenStart);
    i = next;
  }

  return null;
}

/**
 * Extracts removable structured filter tokens with exact character spans `[start, end)`.
 */
export function extractQueryChips(raw = "") {
  const input = String(raw || "");
  const chips = [];
  let i = 0;

  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i])) i++;
    if (i >= input.length) break;

    const tokenBegin = i;
    let negated = false;
    let tokenStart = i;
    if (input[i] === "-" && i + 1 < input.length && !/\s/.test(input[i + 1])) {
      negated = true;
      tokenStart = i + 1;
    }

    if (input[tokenStart] === "#") {
      if (tokenStart + 1 >= input.length || /\s/.test(input[tokenStart + 1])) {
        i = tokenStart + 1;
        continue;
      }
      const { rawValues, displayValues, hadComma, next } = readCommaValues(
        input,
        tokenStart + 1,
      );
      i = next;
      if (!hadComma && rawValues.length === 1 && /^\d+$/.test(rawValues[0])) {
        continue;
      }
      const cleaned = displayValues
        .map((v) => v.replace(/^#+/, "").trim())
        .filter(Boolean);
      if (cleaned.length) {
        chips.push({
          id: `tag-${tokenBegin}`,
          kind: "tag",
          negated,
          raw: input.slice(tokenBegin, i),
          label: `${negated ? "-" : ""}${
            cleaned.map((v) => `#${v}`).join(", ")
          }`,
          dot: null,
          start: tokenBegin,
          end: i,
        });
      }
      continue;
    }

    const colonIdx = findOperatorColon(input, tokenStart);
    if (colonIdx !== -1) {
      const rawKey = input.slice(tokenStart, colonIdx).toLowerCase();
      const kind = normalizeOperatorKind(rawKey);
      if (kind) {
        const afterColon = colonIdx + 1;
        const pos = skipHorizontalSpace(input, afterColon);
        const isProseFallback = kind === "is" &&
          pos > afterColon &&
          pos < input.length &&
          normalizeIsFlag(readCommaValue(input, pos).text.trim()) === null;
        if (!isProseFallback) {
          const { displayValues, next } = readCommaValues(input, pos);
          i = next;
          if (displayValues.length) {
            if (kind === "lib") {
              const singlePositive = !negated && displayValues.length === 1;
              chips.push({
                id: `lib-${tokenBegin}`,
                kind: "lib",
                negated,
                isLibrary: singlePositive,
                raw: input.slice(tokenBegin, i),
                label: singlePositive
                  ? displayValues[0]
                  : `${negated ? "-lib: " : "lib: "}${
                    displayValues.join(", ")
                  }`,
                dot: null,
                start: tokenBegin,
                end: i,
              });
            } else if (kind === "tag") {
              const cleaned = displayValues
                .map((v) => v.replace(/^#+/, "").trim())
                .filter(Boolean);
              if (cleaned.length) {
                chips.push({
                  id: `tag-${tokenBegin}`,
                  kind: "tag",
                  negated,
                  raw: input.slice(tokenBegin, i),
                  label: `${negated ? "-" : ""}${
                    cleaned.map((v) => `#${v}`).join(", ")
                  }`,
                  dot: null,
                  start: tokenBegin,
                  end: i,
                });
              }
            } else if (kind === "site") {
              const cleaned = displayValues
                .map((v) => v.replace(/^www\./i, "").trim())
                .filter(Boolean);
              if (cleaned.length) {
                chips.push({
                  id: `site-${tokenBegin}`,
                  kind: "site",
                  negated,
                  raw: input.slice(tokenBegin, i),
                  label: `${negated ? "-site: " : "site: "}${
                    cleaned.join(", ")
                  }`,
                  dot: null,
                  start: tokenBegin,
                  end: i,
                });
              }
            } else if (kind === "cat") {
              const singlePositive = !negated && displayValues.length === 1;
              chips.push({
                id: `cat-${tokenBegin}`,
                kind: "cat",
                negated,
                raw: input.slice(tokenBegin, i),
                label: singlePositive
                  ? displayValues[0]
                  : `${negated ? "-cat: " : "cat: "}${
                    displayValues.join(", ")
                  }`,
                dot: singlePositive ? displayValues[0] : null,
                start: tokenBegin,
                end: i,
              });
            } else if (kind === "is") {
              const flags = displayValues
                .map((v) => normalizeIsFlag(v))
                .filter(Boolean);
              if (flags.length) {
                chips.push({
                  id: `is-${tokenBegin}`,
                  kind: "is",
                  negated,
                  raw: input.slice(tokenBegin, i),
                  label: `${negated ? "-is: " : "is: "}${flags.join(", ")}`,
                  dot: null,
                  start: tokenBegin,
                  end: i,
                });
              }
            } else if (kind === "note") {
              chips.push({
                id: `note-${tokenBegin}`,
                kind: "note",
                negated,
                raw: input.slice(tokenBegin, i),
                label: `${negated ? "-note: " : "note: "}${
                  displayValues.join(", ")
                }`,
                dot: null,
                start: tokenBegin,
                end: i,
              });
            }
          }
          continue;
        }
      }
    }

    const { text, next } = readWordOrQuoted(input, tokenStart);
    i = next;
    const trimmed = text.trim();
    if (negated && trimmed) {
      chips.push({
        id: `word-${tokenBegin}`,
        kind: "word",
        negated: true,
        raw: input.slice(tokenBegin, i),
        label: `-${formatOperatorValue(trimmed)}`,
        dot: null,
        start: tokenBegin,
        end: i,
      });
    }
  }

  return chips;
}

export function removeQuerySpan(raw = "", start, end) {
  const input = String(raw || "");
  return `${input.slice(0, start)} ${input.slice(end)}`
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function splitQueryTokens(raw = "") {
  const input = String(raw || "");
  const chips = extractQueryChips(input);
  let remainder = input;
  for (let idx = chips.length - 1; idx >= 0; idx--) {
    remainder = removeQuerySpan(remainder, chips[idx].start, chips[idx].end);
  }
  return { chips, remainder };
}
