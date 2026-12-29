// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Refreshes the bundled list of sites that support passkeys from the
// Passkeys Directory API (CC BY 4.0). Run before each release:
//
//   deno run --allow-net=passkeys-api.2fa.directory --allow-write=apps/tablibrary/ui/passkey-sites.json ops/release/update-passkey-sites.js

const SOURCE = "https://passkeys-api.2fa.directory/v1/supported.json";
const OUTPUT = new URL(
  "../../apps/tablibrary/ui/passkey-sites.json",
  import.meta.url,
);

function httpsUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

function siteKey(domain) {
  const key = String(domain || "").trim().toLowerCase().replace(/\.$/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(key) ? key : "";
}

const response = await fetch(SOURCE);
if (!response.ok) throw new Error(`${SOURCE} returned ${response.status}`);
const directory = await response.json();

const sites = [];
for (const [domain, entry] of Object.entries(directory)) {
  const key = siteKey(domain);
  const signIn = Boolean(entry?.passwordless);
  const mfa = Boolean(entry?.mfa);
  if (!key || (!signIn && !mfa)) continue;
  sites.push([key, [signIn, mfa, httpsUrl(entry.documentation)]]);
}
sites.sort(([a], [b]) => a.localeCompare(b));
if (sites.length < 100) {
  throw new Error(`Only ${sites.length} sites; refusing to shrink the list.`);
}

// One site per line keeps refresh diffs readable.
const lines = sites.map(([key, value]) =>
  `    ${JSON.stringify(key)}: ${JSON.stringify(value)}`
);
const header = {
  source: "Passkeys Directory, https://passkeys.2fa.directory",
  license: "CC BY 4.0, https://creativecommons.org/licenses/by/4.0/",
  changes: "Reduced to [sign-in, second step, https setup guide] per domain.",
  retrieved: new Date().toISOString().slice(0, 10),
};
const head = Object.entries(header)
  .map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)},`)
  .join("\n");
await Deno.writeTextFile(
  OUTPUT,
  `{\n${head}\n  "sites": {\n${lines.join(",\n")}\n  }\n}\n`,
);
console.log(`Wrote ${sites.length} sites.`);
