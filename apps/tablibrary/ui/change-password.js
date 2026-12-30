// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Where to change a login's password, worked out without a network request.

function httpsUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * The standard address that sites redirect to their change-password page
 * (https://w3c.github.io/webappsec-change-password-url/), or "" when the
 * login has no HTTPS address. Not every site supports it.
 */
export function changePasswordUrl(loginUrl) {
  const url = httpsUrl(loginUrl);
  return url ? `${url.origin}/.well-known/change-password` : "";
}

/**
 * The linked page whose browser profile the site should open in: one in the
 * chosen library first, then one on the login's own site.
 */
export function pageForLogin(loginUrl, linkedPages, workspaceId = "") {
  const origin = httpsUrl(loginUrl)?.origin;
  const score = (page) =>
    (workspaceId && page.workspaceId === workspaceId ? 2 : 0) +
    (origin && httpsUrl(page.url)?.origin === origin ? 1 : 0);
  return linkedPages.reduce(
    (best, page) => !best || score(page) > score(best) ? page : best,
    null,
  );
}
