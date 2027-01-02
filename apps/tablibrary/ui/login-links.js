// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Which saved logins and pages could be linked. Only an exact HTTPS origin
// counts as the same site: related domains may not share an account.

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
  String(a.label || "").localeCompare(String(b.label || ""));

/** Entries linked to none of the saved pages, by name. Secure notes have
 * their own place on a page and are left out. */
export function entriesWithoutPage(entries, pageIds) {
  const savedIds = new Set(pageIds);
  return entries
    .filter((entry) =>
      entry.kind !== "sensitive-note" && !hasSavedPage(entry, savedIds)
    )
    .sort(byLabel);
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
      entry.kind === "sensitive-note" ||
      (entry.linkedPageIds || []).includes(page.libraryId)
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
    entry.kind !== "sensitive-note" &&
    (entry.linkedPageIds || []).includes(page.libraryId)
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
