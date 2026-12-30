// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import {
  captureEntry,
  describeLoginRow,
  fillTip,
  lockedSummary,
  loginFormEntry,
  pageEntries,
  remainingPendingBinds,
  unboundEntryIds,
  unlockOptions,
  unlockRequest,
  vaultLockButton,
  vaultStage,
} from "../extension/popup/model.js";

const tab = {
  tabUrl: "https://app.example.com/login?next=/home#top",
  httpsOrigin: "https://app.example.com",
  pageTitle: "Example App",
};

Deno.test("the lock button shows the vault's state and offers the other", () => {
  assert.deepEqual(vaultLockButton("unlocked"), {
    label: "Lock vault",
    icon: "lock-open",
    unlocked: true,
  });
  assert.deepEqual(vaultLockButton("locked"), {
    label: "Unlock vault",
    icon: "lock",
    unlocked: false,
  });
  for (
    const stage of ["unavailable", "permissions", "host", "create", "pair"]
  ) {
    assert.equal(vaultLockButton(stage), null, stage);
  }
});

Deno.test("the locked summary promises filling only on a web page", () => {
  assert.equal(
    lockedSummary({ hasCapture: false }),
    "Unlock to fill logins on this page",
  );
  assert.equal(
    lockedSummary({ hasCapture: false, isWebPage: false }),
    "Unlock your vault",
  );
});

Deno.test("the fill tip names the shortcut only when it would fill", () => {
  const exact = { tier: "exact" };
  const related = { tier: "related" };
  assert.equal(fillTip([exact, related], "Alt+Shift+F"), "Fill · Alt+Shift+F");
  assert.equal(fillTip([exact, exact], "Alt+Shift+F"), "");
  assert.equal(fillTip([exact], ""), "");
});

Deno.test("vault stage follows the setup order", () => {
  const ready = {
    permissionsGranted: true,
    hostConnected: true,
    paired: true,
    broker: { initialized: true, locked: false },
  };
  assert.equal(vaultStage(null), "unavailable");
  assert.equal(
    vaultStage({ ...ready, permissionsGranted: false, hostConnected: false }),
    "permissions",
  );
  assert.equal(vaultStage({ ...ready, hostConnected: false }), "host");
  assert.equal(
    vaultStage({ ...ready, paired: false, broker: { initialized: false } }),
    "create",
  );
  assert.equal(vaultStage({ ...ready, paired: false }), "pair");
  assert.equal(
    vaultStage({ ...ready, broker: { initialized: true, locked: true } }),
    "locked",
  );
  assert.equal(vaultStage(ready), "unlocked");
});

Deno.test("unlock form routes to presence, code, or the missing input", () => {
  const form = {
    usingRecoveryKey: false,
    recoveryKey: "",
    passphrase: "pass",
    totpCode: "",
  };
  const totp = { totpEnabled: true };
  assert.deepEqual(unlockRequest({ ...form, passphrase: "" }, totp), {
    focus: "unlock-pass",
  });
  assert.deepEqual(unlockRequest(form, totp), { focus: "unlock-totp" });
  assert.deepEqual(
    unlockRequest(form, { ...totp, touchIdEnabled: true }),
    { fields: { passphrase: "pass", userPresence: true }, presence: true },
  );
  assert.deepEqual(unlockRequest({ ...form, totpCode: "12a" }, totp), {
    focus: "unlock-totp",
  });
  assert.deepEqual(unlockRequest({ ...form, totpCode: " 123456 " }, totp), {
    fields: { passphrase: "pass", totpCode: "123456" },
    presence: false,
  });
  assert.deepEqual(
    unlockRequest({ ...form, usingRecoveryKey: true, recoveryKey: " " }),
    { focus: "unlock-recovery" },
  );

  const broker = { touchIdEnabled: true, quickUnlockExpiresAt: 2000 };
  const options = { preferPassphrase: false, usingRecoveryKey: false };
  assert.equal(
    unlockOptions(broker, { ...options, now: 1_000_000 }).quick,
    true,
  );
  assert.equal(
    unlockOptions(broker, { ...options, now: 3_000_000 }).quick,
    false,
  );
  assert.equal(
    unlockOptions(broker, { ...options, preferPassphrase: true, now: 0 }).quick,
    false,
  );
});

Deno.test("a password update sends only the fields it changes", () => {
  const capture = {
    origin: "https://Accounts.Example.com",
    loginUrl: "https://accounts.example.com/signin",
    username: "",
    password: "new-secret",
  };
  const target = {
    id: "work",
    label: "Work",
    username: "ada",
    loginUrl: "https://example.com/login",
    approvedOrigins: ["https://example.com"],
    tenantHint: "prod",
  };
  assert.deepEqual(captureEntry(capture, { target, newId: "unused" }), {
    id: "work",
    kind: "login",
    username: "ada",
    password: "new-secret",
    approvedOrigins: ["https://example.com", "https://accounts.example.com"],
  });
  assert.throws(
    () =>
      captureEntry({ ...capture, origin: "http://example.com" }, {
        newId: "n",
      }),
    /https/,
  );
});

Deno.test("login form validates addresses and keeps approved origins", () => {
  const form = {
    loginUrl: "",
    path: "",
    label: "",
    username: " ada ",
    password: "secret",
    sso: false,
  };
  const created = loginFormEntry(form, { id: "new", ...tab });
  assert.deepEqual(created.entry, {
    id: "new",
    kind: "login",
    label: "Example App",
    username: "ada",
    password: "secret",
    loginUrl: "https://app.example.com/login",
    approvedOrigins: ["https://app.example.com"],
    matchPathPrefix: null,
  });

  const edited = loginFormEntry(
    { ...form, loginUrl: "https://sso.example.com/start", sso: true },
    {
      id: "work",
      existing: { approvedOrigins: ["https://app.example.com"] },
      ...tab,
    },
  );
  assert.equal(edited.entry.password, null);
  assert.equal(edited.entry.label, "sso.example.com");
  assert.deepEqual(edited.entry.approvedOrigins, [
    "https://app.example.com",
    "https://sso.example.com",
  ]);

  assert.equal(
    loginFormEntry({ ...form, loginUrl: "http://example.com" }, {
      id: "x",
      ...tab,
    }).field,
    "login-url",
  );
  assert.equal(
    loginFormEntry({ ...form, path: "/a/../b" }, { id: "x", ...tab }).field,
    "login-path",
  );
});

Deno.test("pending page links keep IDs queued during a bind attempt", () => {
  const entries = [
    { id: "a", linkedPageIds: [] },
    { id: "b", linkedPageIds: ["page"] },
  ];
  assert.deepEqual(unboundEntryIds(["a", "b", "gone"], entries, "page"), [
    "a",
  ]);
  const latest = { "https://x.test/": ["a", "b", "queued"], other: ["z"] };
  assert.deepEqual(
    remainingPendingBinds(latest, "https://x.test/", ["a", "b"], ["a"]),
    { "https://x.test/": ["queued", "a"], other: ["z"] },
  );
  assert.deepEqual(
    remainingPendingBinds({ k: ["a"] }, "k", ["a"], []),
    {},
  );
});

Deno.test("page logins put exact matches first and hide redundant labels", () => {
  const exact = {
    id: "exact",
    kind: "login",
    label: "example app",
    username: "ada",
    hasTotp: true,
    approvedOrigins: ["https://app.example.com"],
  };
  const linked = {
    id: "linked",
    kind: "login",
    label: "Staging",
    approvedOrigins: ["https://staging.example.org"],
    linkedPageIds: ["page"],
  };
  const note = {
    id: "note",
    kind: "sensitive-note",
    label: "Recovery codes",
    linkedPageIds: ["page"],
  };
  const { logins, notes } = pageEntries([linked, note, exact], {
    pageId: "page",
    tabUrl: tab.tabUrl,
  });
  assert.deepEqual(logins.map((l) => l.entry.id), ["exact", "linked"]);
  assert.deepEqual(notes.map((n) => n.id), ["note"]);

  const context = { ...tab, detection: { hasLoginForm: true } };
  const exactRow = describeLoginRow(logins[0], context);
  assert.equal(exactRow.title, "ada");
  assert.equal(exactRow.subtitle, "");
  assert.equal(exactRow.action, "fill");
  assert.equal(exactRow.copyTotp, true);
  const linkedRow = describeLoginRow(logins[1], context);
  assert.equal(linkedRow.title, "Staging");
  assert.equal(linkedRow.action, "trust");
  assert.equal(linkedRow.copyTotp, false);
  assert.equal(
    describeLoginRow(logins[1], { ...context, detection: null }).action,
    null,
  );
});
