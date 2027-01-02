// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// What the Logins view lists, and which saved logins and pages could be
// linked. Only an exact HTTPS origin counts as the same site: related domains
// may not share an account.

function httpsOrigin(value) {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" ? url.origin : "";
  } catch {
    return "";
  }
}

function loginOrigins(entry) {
  const urls = [entry.loginUrl, ...(entry.approvedOrigins || [])];
  return new Set(urls.map(httpsOrigin).filter(Boolean));
}

const hasSavedPage = (entry, savedIds) =>
  (entry.linkedPageIds || []).some((id) => savedIds.has(id));

const byLabel = (a, b) =>
  String(a.label || a.username || "").localeCompare(
    String(b.label || b.username || ""),
  );

/** API tokens and SSH keys: handed to commands by `tablibrary run`, never
 * filled into web pages. */
export function isDeveloperSecretKind(kind) {
  return kind === "api-token" || kind === "ssh-key";
}

const isNote = (entry) => entry.kind === "sensitive-note";

const matchesWords = (entry, words) => {
  const text = [
    entry.label,
    entry.username,
    entry.loginUrl,
    ...(entry.approvedOrigins || []),
  ].filter(Boolean).join(" ").toLowerCase();
  return words.every((word) => text.includes(word));
};

export const LOGIN_FILTERS = ["all", "without-page", "secrets", "notes"];

/** What the Logins view shows for a filter and lowercase search words: groups
 * of entries with their saved pages, or with the pages on their site when they
 * have none, and how many entries each filter holds.
 * A secure note is listed only when no saved page shows it. */
export function loginList(entries, pages, filter, words = []) {
  // Library order, so undoing an unlink puts the page back where it was.
  const order = new Map(pages.map((page, index) => [page.libraryId, index]));
  const pagesOnSite = sitePageFinder(pages);
  const items = entries
    .map((entry) => {
      const linked = (entry.linkedPageIds || [])
        .filter((id) => order.has(id))
        .sort((a, b) => order.get(a) - order.get(b))
        .map((id) => pages[order.get(id)]);
      return {
        entry,
        pages: linked,
        matches: linked.length || isNote(entry) ? [] : pagesOnSite(entry),
      };
    })
    .sort((a, b) => byLabel(a.entry, b.entry));
  const logins = items.filter(({ entry }) => !isNote(entry));
  const sets = {
    "all": logins,
    "without-page": logins.filter((item) => !item.pages.length),
    "secrets": logins.filter(({ entry }) => isDeveloperSecretKind(entry.kind)),
    "notes": items.filter((item) => isNote(item.entry) && !item.pages.length),
  };
  const found = sets[filter].filter(({ entry }) => matchesWords(entry, words));
  let groups = [{ heading: "", items: found }];
  if (filter === "without-page") {
    // Logins with a saved page on their site are quick to link, so they lead.
    const { matched = [], others = [] } = Object.groupBy(
      found,
      (item) => item.matches.length ? "matched" : "others",
    );
    if (matched.length) {
      groups = [
        { heading: "Matches a saved page", items: matched },
        { heading: "Other logins", items: others },
      ];
    }
  }
  return {
    counts: Object.fromEntries(
      LOGIN_FILTERS.map((name) => [name, sets[name].length]),
    ),
    groups: groups.filter((group) => group.items.length),
    total: found.length,
  };
}

/** Logins a page could still be linked to: those for its site first, then
 * those without a page, then the rest. */
export function loginChoices(entries, page, pageIds) {
  const savedIds = new Set(pageIds);
  const origin = httpsOrigin(page.url);
  const sameSite = [];
  const withoutPage = [];
  const elsewhere = [];
  for (const entry of [...entries].sort(byLabel)) {
    if (
      isNote(entry) || (entry.linkedPageIds || []).includes(page.libraryId)
    ) continue;
    if (origin && loginOrigins(entry).has(origin)) sameSite.push(entry);
    else if (hasSavedPage(entry, savedIds)) elsewhere.push(entry);
    else withoutPage.push(entry);
  }
  return { sameSite, withoutPage, elsewhere };
}

/** Same-site logins to offer on a page: those without a page, and any others
 * while the page has no login of its own. */
export function suggestedLogins(entries, page, pageIds) {
  const savedIds = new Set(pageIds);
  const pageHasLogin = entries.some((entry) =>
    !isNote(entry) && (entry.linkedPageIds || []).includes(page.libraryId)
  );
  return loginChoices(entries, page, pageIds).sameSite.filter((entry) =>
    !pageHasLogin || !hasSavedPage(entry, savedIds)
  );
}

/** Pages a login could still be linked to, those on its site first. Within
 * each group the current library leads. */
export function pageChoices(entry, pages, workspaceId = "") {
  const origins = loginOrigins(entry);
  const linked = new Set(entry.linkedPageIds || []);
  const open = pages.filter((page) => !linked.has(page.libraryId));
  const ordered = [
    ...open.filter((page) => page.workspaceId === workspaceId),
    ...open.filter((page) => page.workspaceId !== workspaceId),
  ];
  const onSite = (page) => origins.has(httpsOrigin(page.url));
  return {
    sameSite: ordered.filter(onSite),
    others: ordered.filter((page) => !onSite(page)),
  };
}

/** Returns a lookup from a login to the pages on its site. Pages are indexed
 * once, so it stays quick for a long list of logins. */
export function sitePageFinder(pages) {
  const byOrigin = new Map();
  for (const page of pages) {
    const origin = httpsOrigin(page.url);
    if (!origin) continue;
    if (!byOrigin.has(origin)) byOrigin.set(origin, []);
    byOrigin.get(origin).push(page);
  }
  return (entry) =>
    [...loginOrigins(entry)].flatMap((origin) => byOrigin.get(origin) || []);
}
