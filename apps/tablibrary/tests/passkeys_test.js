// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { passkeyHintText, passkeySupportFor } from "../ui/passkeys.js";

const SITES = {
  "github.com": [true, true, "https://docs.github.com/passkeys"],
  "accounts.example.org": [false, true, "http://insecure.example.org/help"],
};

Deno.test("passkeySupportFor matches the host or a parent domain only", () => {
  assert.deepEqual(
    passkeySupportFor("https://gist.github.com/me", SITES),
    {
      domain: "github.com",
      signIn: true,
      mfa: true,
      docs: "https://docs.github.com/passkeys",
    },
  );
  assert.deepEqual(
    passkeySupportFor("https://accounts.example.org/login", SITES),
    {
      domain: "accounts.example.org",
      signIn: false,
      mfa: true,
      docs: "",
    },
  );
  assert.equal(passkeySupportFor("https://example.org/", SITES), null);
  assert.equal(passkeySupportFor("https://notgithub.com/", SITES), null);
  assert.equal(passkeySupportFor("file:///github.com/x", SITES), null);
  assert.equal(passkeySupportFor("not a url", SITES), null);
  assert.equal(passkeySupportFor("https://constructor.com/", SITES), null);
  assert.match(
    passkeyHintText(passkeySupportFor("https://github.com", SITES)),
    /^github\.com supports signing in with a passkey/,
  );
  assert.match(
    passkeyHintText(passkeySupportFor("https://accounts.example.org", SITES)),
    /second sign-in step/,
  );
});

Deno.test("bundled passkey list carries attribution and well-formed sites", async () => {
  const data = JSON.parse(
    await Deno.readTextFile(
      new URL("../ui/passkey-sites.json", import.meta.url),
    ),
  );
  assert.match(data.source, /Passkeys Directory/);
  assert.match(data.license, /CC BY 4\.0/);
  const entries = Object.entries(data.sites);
  assert.ok(entries.length >= 100);
  for (const [domain, [signIn, mfa, docs]] of entries) {
    assert.match(domain, /^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
    assert.ok(signIn || mfa, domain);
    assert.ok(docs === "" || docs.startsWith("https://"), domain);
  }
});
