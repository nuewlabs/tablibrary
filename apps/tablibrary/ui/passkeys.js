// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Passkey hints: matches a page URL against the bundled Passkeys Directory
// list (passkey-sites.json) without any network request.

let sitesPromise = null;

/** Loads the bundled list once; a failed load yields no hints. */
export function loadPasskeySites() {
  sitesPromise ??= fetch("/ui/passkey-sites.json")
    .then((response) => (response.ok ? response.json() : { sites: {} }))
    .then((data) => data?.sites || {})
    .catch(() => ({}));
  return sitesPromise;
}

/**
 * Returns `{ domain, signIn, mfa, docs }` for an http(s) URL whose host or a
 * parent domain is listed, otherwise null.
 */
export function passkeySupportFor(url, sites) {
  let host;
  try {
    const parsed = new URL(String(url || ""));
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
  const labels = host.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    const domain = labels.slice(i).join(".");
    const entry = Object.hasOwn(sites || {}, domain) ? sites[domain] : null;
    if (Array.isArray(entry)) {
      const [signIn, mfa, docs] = entry;
      return {
        domain,
        signIn: Boolean(signIn),
        mfa: Boolean(mfa),
        docs: typeof docs === "string" && docs.startsWith("https://")
          ? docs
          : "",
      };
    }
  }
  return null;
}

/** Short sentence describing how the site uses passkeys. */
export function passkeyHintText(support) {
  if (support.signIn) {
    return `${support.domain} supports signing in with a passkey instead of a password.`;
  }
  return `${support.domain} supports a passkey as the second sign-in step.`;
}
