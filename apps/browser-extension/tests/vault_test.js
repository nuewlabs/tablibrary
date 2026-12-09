// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import {
  classifyEntryForUrl,
  detectLoginFormInDocument,
  fillCredentialsInDocument,
  findMatchingLoginForCapture,
  normalizeHttpsOrigin,
  normalizePathPrefix,
  pathMatchesPrefix,
  registrableDomain,
} from "../extension/autofill.js";
import {
  disconnectVaultPort,
  ensureAutoMonitorSynced,
  handleTabUpdatedForVault,
  handleVaultMessage,
  STORAGE_PAIRING_KEY,
} from "../extension/vault-bridge.js";

function makeFakeInput({
  type = "text",
  name = "",
  id = "",
  autocomplete = "",
  hidden = false,
  disabled = false,
  readOnly = false,
  form = null,
} = {}) {
  const events = [];
  return {
    type,
    name,
    id,
    placeholder: "",
    hidden,
    disabled,
    readOnly,
    form,
    value: "",
    events,
    getAttribute(attr) {
      if (attr === "autocomplete") return autocomplete;
      return "";
    },
    getBoundingClientRect() {
      return hidden ? { width: 0, height: 0 } : { width: 220, height: 32 };
    },
    dispatchEvent(evt) {
      events.push(evt?.type || "event");
      return true;
    },
  };
}

function withFakeDom(href, inputs, fn) {
  const prevLocation = globalThis.location;
  const prevDocument = globalThis.document;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  let submitted = false;
  const form = {
    querySelectorAll: () => inputs,
    submit() {
      submitted = true;
    },
  };
  for (const input of inputs) {
    if (input.form === null) input.form = form;
  }
  globalThis.location = { href };
  globalThis.document = { querySelectorAll: () => inputs };
  globalThis.getComputedStyle = (el) =>
    el.hidden
      ? { display: "none" }
      : { display: "block", visibility: "visible", opacity: "1" };
  try {
    return { result: fn(), submitted };
  } finally {
    globalThis.location = prevLocation;
    globalThis.document = prevDocument;
    globalThis.getComputedStyle = prevGetComputedStyle;
  }
}

Deno.test("normalizeHttpsOrigin accepts exact HTTPS origins and rejects HTTP, wildcards, and credentials", () => {
  assert.equal(
    normalizeHttpsOrigin("https://Login.Acme.Example:443/auth"),
    "https://login.acme.example",
  );
  assert.equal(
    normalizeHttpsOrigin("https://login.acme.example:8443/auth"),
    "https://login.acme.example:8443",
  );
  assert.equal(normalizeHttpsOrigin("http://login.acme.example/auth"), null);
  assert.equal(normalizeHttpsOrigin("https://*.acme.example/auth"), null);
  assert.equal(
    normalizeHttpsOrigin("https://user:pass@login.acme.example/auth"),
    null,
  );
  assert.equal(normalizeHttpsOrigin("chrome://settings"), null);
});

Deno.test("fillCredentialsInDocument enforces origin checks, skips hidden fields, never submits, and echoes no secrets", () => {
  const hiddenUser = makeFakeInput({
    type: "text",
    name: "username",
    hidden: true,
  });
  const userInput = makeFakeInput({
    type: "email",
    name: "email",
    autocomplete: "username",
  });
  const passInput = makeFakeInput({ type: "password", name: "password" });

  // Approved exact HTTPS origin fills visible fields without submitting or echoing secrets.
  const okRun = withFakeDom(
    "https://login.acme.example/sign-in",
    [hiddenUser, userInput, passInput],
    () =>
      fillCredentialsInDocument(
        "https://login.acme.example",
        "ops@acme.example",
        "canary-fill-pw-999",
      ),
  );
  assert.equal(okRun.submitted, false);
  assert.deepEqual(okRun.result, {
    ok: true,
    filledUsername: true,
    filledPassword: true,
  });
  assert.ok(!JSON.stringify(okRun.result).includes("canary-fill-pw-999"));
  assert.equal(hiddenUser.value, "");
  assert.equal(userInput.value, "ops@acme.example");
  assert.equal(passInput.value, "canary-fill-pw-999");
  assert.deepEqual(passInput.events, ["input", "change"]);

  // HTTP downgrade fails closed.
  const httpRun = withFakeDom(
    "http://login.acme.example/sign-in",
    [makeFakeInput({ type: "password" })],
    () =>
      fillCredentialsInDocument(
        "https://login.acme.example",
        "ops@acme.example",
        "canary-fill-pw-999",
      ),
  );
  assert.equal(httpRun.result.ok, false);

  // Navigation race / wrong origin fails closed.
  const raceRun = withFakeDom(
    "https://phish.acme.example/sign-in",
    [makeFakeInput({ type: "password" })],
    () =>
      fillCredentialsInDocument(
        "https://login.acme.example",
        "ops@acme.example",
        "canary-fill-pw-999",
      ),
  );
  assert.equal(raceRun.result.ok, false);

  // Ambiguous form (two visible password fields) fails closed.
  const ambigRun = withFakeDom(
    "https://login.acme.example/change-password",
    [
      makeFakeInput({ type: "password", name: "current" }),
      makeFakeInput({ type: "password", name: "new" }),
    ],
    () =>
      fillCredentialsInDocument(
        "https://login.acme.example",
        "ops@acme.example",
        "canary-fill-pw-999",
      ),
  );
  assert.equal(ambigRun.result.ok, false);
});

Deno.test("vault-bridge handles opt-in permissions, pairing, unlock, activeTab fill, and lock", async () => {
  const storage = new Map();
  let messageListener = null;
  let disconnectListener = null;
  let executedArgs = null;
  let brokerLocked = true;
  let permissionsGranted = false;
  let activeUrl = "https://login.acme.example/sign-in";
  const unlockRequests = [];
  const noteRequests = [];

  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      id: "knamkfagnbeolkffeiphkomdbkncoebe",
      connectNative(_name) {
        return {
          onMessage: {
            addListener(fn) {
              messageListener = fn;
            },
          },
          onDisconnect: {
            addListener(fn) {
              disconnectListener = fn;
            },
          },
          postMessage(req) {
            queueMicrotask(() => {
              if (!messageListener) return;
              if (req.op === "status") {
                messageListener({
                  ok: true,
                  data: {
                    provider: "built-in",
                    initialized: true,
                    locked: brokerLocked,
                    totpEnabled: false,
                  },
                });
              } else if (req.op === "pair") {
                messageListener({
                  ok: true,
                  data: {
                    pairingId: "pair-1",
                    pairingToken: "tok-secret-1",
                    label: req.label,
                    browserProfile: req.browserProfile,
                  },
                });
              } else if (req.op === "unlock") {
                unlockRequests.push(req);
                brokerLocked = false;
                messageListener({ ok: true, data: { locked: false } });
              } else if (req.op === "lock") {
                brokerLocked = true;
                messageListener({ ok: true, data: { locked: true } });
              } else if (req.op === "update_page_note") {
                noteRequests.push(req);
                messageListener({
                  ok: true,
                  data: {
                    pageId: req.pageId,
                    notesMarkdown: req.notesMarkdown,
                  },
                });
              } else if (req.op === "get_fill_secret") {
                if (brokerLocked) {
                  messageListener({ ok: false, error: "Vault is locked." });
                } else {
                  messageListener({
                    ok: true,
                    data: {
                      entryId: req.entryId,
                      origin: req.originUrl,
                      username: "ops@acme.example",
                      password: "canary-vault-password",
                    },
                  });
                }
              }
            });
          },
          disconnect() {
            disconnectListener?.();
          },
        };
      },
    },
    storage: {
      local: {
        get(key) {
          return Promise.resolve({ [key]: storage.get(key) });
        },
        set(obj) {
          for (const [k, v] of Object.entries(obj)) storage.set(k, v);
          return Promise.resolve();
        },
        remove(key) {
          storage.delete(key);
          return Promise.resolve();
        },
      },
    },
    permissions: {
      contains() {
        return Promise.resolve(permissionsGranted);
      },
    },
    tabs: {
      query() {
        return Promise.resolve([{ id: 77, url: activeUrl }]);
      },
    },
    scripting: {
      executeScript(spec) {
        executedArgs = spec;
        return Promise.resolve([
          { result: { ok: true, filledUsername: true, filledPassword: true } },
        ]);
      },
    },
  };

  try {
    disconnectVaultPort();

    // Without optional permissions, vault reports permissionsGranted: false.
    const beforeOptIn = await handleVaultMessage({ type: "VAULT_STATUS" });
    assert.equal(beforeOptIn.permissionsGranted, false);

    // Grant permissions, pair, unlock, and fill active HTTPS tab.
    permissionsGranted = true;
    const paired = await handleVaultMessage({
      type: "VAULT_PAIR",
      label: "Chrome Client A",
    });
    assert.equal(paired.ok, true);
    assert.equal(storage.get(STORAGE_PAIRING_KEY).pairingId, "pair-1");

    const note = await handleVaultMessage({
      type: "VAULT_UPDATE_PAGE_NOTE",
      pageId: "page-1",
      pageUrl: activeUrl,
      expectedNotesMarkdown: "Original",
      notesMarkdown: "## Running note",
    });
    assert.equal(brokerLocked, true);
    assert.equal(note.notesMarkdown, "## Running note");
    assert.deepEqual(noteRequests[0], {
      op: "update_page_note",
      pairingId: "pair-1",
      pairingToken: "tok-secret-1",
      pageId: "page-1",
      pageUrl: activeUrl,
      expectedNotesMarkdown: "Original",
      notesMarkdown: "## Running note",
    });

    const unlocked = await handleVaultMessage({
      type: "VAULT_UNLOCK",
      passphrase: "correct-horse-local-pass",
    });
    assert.equal(unlocked.ok, true);

    const fillRes = await handleVaultMessage({
      type: "VAULT_FILL_ACTIVE_TAB",
      entryId: "entry-1",
      expectedOrigin: "https://login.acme.example",
    });
    assert.deepEqual(fillRes, {
      ok: true,
      filledUsername: true,
      filledPassword: true,
    });
    assert.equal(executedArgs.target.tabId, 77);
    assert.deepEqual(executedArgs.target.frameIds, [0]);
    assert.equal(executedArgs.args[0], "https://login.acme.example");

    // Non-HTTPS active tab is refused before broker release.
    activeUrl = "http://login.acme.example/sign-in";
    await assert.rejects(
      () =>
        handleVaultMessage({
          type: "VAULT_FILL_ACTIVE_TAB",
          entryId: "entry-1",
          expectedOrigin: "https://login.acme.example",
        }),
      /https:\/\//,
    );

    // Locking disconnects the port and clears active unlock state.
    const locked = await handleVaultMessage({ type: "VAULT_LOCK" });
    assert.equal(locked.locked, true);

    // Touch ID unlocks forward only the approval flags the broker needs.
    await handleVaultMessage({
      type: "VAULT_UNLOCK",
      quickUnlock: true,
      passphrase: "ignored",
    });
    await handleVaultMessage({
      type: "VAULT_UNLOCK",
      passphrase: "correct-horse-local-pass",
      userPresence: true,
    });
    await handleVaultMessage({
      type: "VAULT_UNLOCK",
      passphrase: "correct-horse-local-pass",
      totpCode: "123456",
      userPresence: true,
    });
    const [, quick, presence, withCode] = unlockRequests;
    assert.equal(quick.quickUnlock, true);
    assert.equal(quick.passphrase, undefined);
    assert.equal(presence.userPresence, true);
    assert.equal(withCode.totpCode, "123456");
    assert.equal(withCode.userPresence, undefined);
  } finally {
    disconnectVaultPort();
    globalThis.chrome = prevChrome;
  }
});

Deno.test("Option B capture candidate stores in RAM, badges tab, and clears on dismiss", async () => {
  const badges = [];
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    action: {
      setBadgeText(arg) {
        badges.push(arg);
        return Promise.resolve();
      },
      setBadgeBackgroundColor() {
        return Promise.resolve();
      },
    },
    tabs: {
      query() {
        return Promise.resolve([
          { id: 99, url: "https://login.acme.example/sign-in" },
        ]);
      },
    },
    scripting: {
      executeScript() {
        return Promise.resolve([{ result: { ok: true, hasLoginForm: true } }]);
      },
    },
  };
  try {
    const cap = await handleVaultMessage(
      {
        type: "VAULT_CAPTURE_CANDIDATE",
        originUrl: "https://login.acme.example",
        loginUrl: "https://login.acme.example/sign-in",
        title: "Acme Login",
        username: "alice@acme.example",
        password: "captured-secret-123",
      },
      { tab: { id: 99 } },
    );
    assert.equal(cap.ok, true);
    assert.equal(badges[0].text, "SAVE");

    const det = await handleVaultMessage({ type: "VAULT_DETECT_ACTIVE_TAB" });
    assert.equal(det.pendingCapture?.username, "alice@acme.example");
    assert.equal(det.pendingCapture?.password, "captured-secret-123");

    await handleVaultMessage({ type: "VAULT_DISMISS_PENDING_CAPTURE" });
    const afterDismiss = await handleVaultMessage({
      type: "VAULT_DETECT_ACTIVE_TAB",
    });
    assert.equal(afterDismiss.pendingCapture, null);
    assert.equal(badges[badges.length - 1].text, "");
  } finally {
    globalThis.chrome = prevChrome;
  }
});

Deno.test("Option B capture suppresses unchanged password and flags UPD on password change", async () => {
  const badges = [];
  const storage = new Map([
    [
      STORAGE_PAIRING_KEY,
      { pairingId: "pair-1", pairingToken: "tok-secret-1", label: "Test" },
    ],
  ]);
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      id: "knamkfagnbeolkffeiphkomdbkncoebe",
      connectNative() {
        let messageListener = null;
        return {
          onMessage: {
            addListener(fn) {
              messageListener = fn;
            },
          },
          onDisconnect: { addListener() {} },
          postMessage(req) {
            queueMicrotask(() => {
              if (!messageListener) return;
              if (req.op === "unlock") {
                messageListener({ ok: true, data: { locked: false } });
              } else if (
                req.op === "list_entries_for_origin" ||
                req.op === "list_all_entries"
              ) {
                messageListener({
                  ok: true,
                  data: {
                    entries: [
                      {
                        id: "entry-1",
                        kind: "login",
                        label: "Acme",
                        username: "alice@acme.example",
                        approvedOrigins: ["https://login.acme.example"],
                      },
                    ],
                  },
                });
              } else if (req.op === "get_entry_secret") {
                messageListener({
                  ok: true,
                  data: {
                    id: "entry-1",
                    kind: "login",
                    label: "Acme",
                    username: "alice@acme.example",
                    password: "old-saved-password",
                  },
                });
              }
            });
          },
          disconnect() {},
        };
      },
    },
    storage: {
      local: {
        get(key) {
          return Promise.resolve({ [key]: storage.get(key) });
        },
        set(obj) {
          for (const [k, v] of Object.entries(obj)) storage.set(k, v);
          return Promise.resolve();
        },
        remove(key) {
          storage.delete(key);
          return Promise.resolve();
        },
      },
    },
    action: {
      setBadgeText(arg) {
        badges.push(arg);
        return Promise.resolve();
      },
      setBadgeBackgroundColor() {
        return Promise.resolve();
      },
    },
    tabs: {
      query() {
        return Promise.resolve([
          { id: 101, url: "https://login.acme.example/change-password" },
        ]);
      },
    },
    scripting: {
      executeScript() {
        return Promise.resolve([{ result: { ok: true, hasLoginForm: true } }]);
      },
    },
  };
  try {
    disconnectVaultPort();
    await handleVaultMessage({ type: "VAULT_UNLOCK", passphrase: "x" });

    // Unchanged password is suppressed (no SAVE/UPD badge, no pending capture).
    const sameRes = await handleVaultMessage(
      {
        type: "VAULT_CAPTURE_CANDIDATE",
        originUrl: "https://login.acme.example",
        username: "alice@acme.example",
        password: "old-saved-password",
      },
      { tab: { id: 101 } },
    );
    assert.equal(sameRes.ok, true);
    assert.equal(sameRes.unchanged, true);
    const detSame = await handleVaultMessage({
      type: "VAULT_DETECT_ACTIVE_TAB",
    });
    assert.equal(detSame.pendingCapture, null);

    // Changed password (even without username on a change-password page) triggers UPD badge.
    const changedRes = await handleVaultMessage(
      {
        type: "VAULT_CAPTURE_CANDIDATE",
        originUrl: "https://login.acme.example",
        loginUrl: "https://login.acme.example/change-password",
        username: "",
        password: "rotated-new-password-999",
      },
      { tab: { id: 101 } },
    );
    assert.equal(changedRes.ok, true);
    assert.equal(changedRes.isUpdate, true);
    assert.equal(badges[badges.length - 1].text, "UPD");
    const detChanged = await handleVaultMessage({
      type: "VAULT_DETECT_ACTIVE_TAB",
    });
    assert.equal(
      detChanged.pendingCapture?.password,
      "rotated-new-password-999",
    );

    // Redirecting to /dashboard on sibling subdomain preserves UPD badge;
    // navigating to an unrelated domain clears the pending capture.
    badges.length = 0;
    await handleTabUpdatedForVault(
      101,
      { status: "complete", url: "https://app.acme.example/dashboard" },
      { url: "https://app.acme.example/dashboard" },
    );
    assert.equal(badges[badges.length - 1].text, "UPD");

    await handleTabUpdatedForVault(
      101,
      { status: "complete", url: "https://other-site.example/home" },
      { url: "https://other-site.example/home" },
    );
    const afterLeave = await handleVaultMessage({
      type: "VAULT_DETECT_ACTIVE_TAB",
    });
    assert.equal(afterLeave.pendingCapture, null);

    // Navigating back to /dashboard while unlocked shows the site match count badge.
    badges.length = 0;
    await handleTabUpdatedForVault(
      101,
      { status: "complete", url: "https://app.acme.example/dashboard" },
      { url: "https://app.acme.example/dashboard" },
    );
    assert.equal(badges[badges.length - 1].text, "1");
  } finally {
    disconnectVaultPort();
    globalThis.chrome = prevChrome;
  }
});

Deno.test("3-tier site classification isolates multi-tenant hosts and honors virtual path prefixes", () => {
  assert.equal(registrableDomain("login.acme.com"), "acme.com");
  assert.equal(registrableDomain("app.acme.co.uk"), "acme.co.uk");
  assert.equal(registrableDomain("team-a.github.io"), "team-a.github.io");
  assert.notEqual(
    registrableDomain("team-a.github.io"),
    registrableDomain("team-b.github.io"),
  );
  assert.equal(registrableDomain("127.0.0.1"), "127.0.0.1");
  assert.equal(normalizePathPrefix("/portal/hr/"), "/portal/hr");
  assert.equal(normalizePathPrefix("/../bad"), null);
  assert.equal(
    pathMatchesPrefix("https://corp.example/portal/hr/login", "/portal/hr"),
    true,
  );
  assert.equal(
    pathMatchesPrefix("https://corp.example/portal/hr-other", "/portal/hr"),
    false,
  );

  const login = {
    id: "e1",
    kind: "login",
    approvedOrigins: ["https://login.acme.com"],
    linkedPageIds: ["page-dash"],
    matchPathPrefix: null,
  };
  assert.equal(
    classifyEntryForUrl(login, "https://login.acme.com/sign-in", [])?.tier,
    "exact",
  );
  assert.equal(
    classifyEntryForUrl(login, "https://app.acme.com/dashboard", [])?.tier,
    "related",
  );
  assert.equal(
    classifyEntryForUrl(login, "https://external.other.com/work", ["page-dash"])
      ?.tier,
    "related",
  );

  const scoped = {
    id: "e2",
    kind: "login",
    approvedOrigins: ["https://portal.corp.example"],
    matchPathPrefix: "/hr",
    linkedPageIds: [],
  };
  assert.equal(
    classifyEntryForUrl(scoped, "https://portal.corp.example/hr/login", [])
      ?.tier,
    "exact",
  );
  assert.equal(
    classifyEntryForUrl(scoped, "https://portal.corp.example/finance/login", [])
      ?.tier,
    "related",
  );

  const note = {
    id: "n1",
    kind: "sensitive-note",
    approvedOrigins: [],
    linkedPageIds: ["page-dash"],
  };
  assert.equal(
    classifyEntryForUrl(note, "https://app.acme.com/dashboard", ["page-dash"])
      ?.tier,
    "linked-note",
  );
  assert.equal(
    classifyEntryForUrl(note, "https://app.acme.com/dashboard", []),
    null,
  );
});

Deno.test("password-change detection picks new password on generic-id forms and matches sibling subdomains", () => {
  // Simulate a 3-field change-password form whose inputs have generic IDs (p1, p2, p3)
  // and only <label> text distinguishes Current vs New vs Confirm.
  const makePw = (id, labelText, value) => ({
    type: "password",
    id,
    name: id,
    value,
    disabled: false,
    readOnly: false,
    hidden: false,
    labels: [{ textContent: labelText }],
    getAttribute: () => "",
    getBoundingClientRect: () => ({ width: 200, height: 32 }),
  });
  const p1 = makePw("field-1", "Current password", "Old-Secret-111");
  const p2 = makePw("field-2", "New password", "Brand-New-Secret-222");
  const p3 = makePw("field-3", "Confirm new password", "Brand-New-Secret-222");
  const prevLoc = globalThis.location;
  const prevDoc = globalThis.document;
  try {
    globalThis.location = { href: "https://account.acme.com/security" };
    globalThis.document = {
      querySelectorAll(sel) {
        return sel === "input" ? [p1, p2, p3] : [];
      },
      getElementById: () => null,
    };
    const detected = detectLoginFormInDocument("https://account.acme.com");
    assert.equal(detected.ok, true);
    assert.equal(detected.isPasswordChange, true);
    assert.equal(detected.typedPassword, "Brand-New-Secret-222");

    // Even with ZERO label text at all (completely unlabeled 2-password form),
    // must pick the second (new) password, never the first (old) password.
    p1.labels = [];
    p2.labels = [];
    globalThis.document = {
      querySelectorAll(sel) {
        return sel === "input" ? [p1, p2] : [];
      },
      getElementById: () => null,
    };
    const unlabeled = detectLoginFormInDocument("https://account.acme.com");
    assert.equal(unlabeled.isPasswordChange, true);
    assert.equal(unlabeled.typedPassword, "Brand-New-Secret-222");
  } finally {
    globalThis.location = prevLoc;
    globalThis.document = prevDoc;
  }

  // Sibling subdomain password change without username matches sole site login.
  const entries = [
    {
      id: "e1",
      kind: "login",
      label: "Acme",
      username: "ops@acme.com",
      approvedOrigins: ["https://login.acme.com"],
    },
  ];
  const matched = findMatchingLoginForCapture(
    entries,
    "https://account.acme.com",
    "",
    true,
  );
  assert.equal(matched?.id, "e1");

  // Password change on same origin still matches sole entry even if form had unrelated text.
  const matchedNoisy = findMatchingLoginForCapture(
    entries,
    "https://login.acme.com",
    "Wael",
    true,
  );
  assert.equal(matchedNoisy?.id, "e1");
});

Deno.test("ensureAutoMonitorSynced re-registers content-monitor and injects into open HTTPS tabs", async () => {
  const registered = [];
  const injectedTabs = [];
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    permissions: {
      contains: () => Promise.resolve(true),
    },
    scripting: {
      getRegisteredContentScripts: () => Promise.resolve([]),
      registerContentScripts: (scripts) => {
        registered.push(...scripts);
        return Promise.resolve();
      },
      executeScript: (spec) => {
        injectedTabs.push(spec.target.tabId);
        return Promise.resolve([]);
      },
    },
    tabs: {
      query: () => Promise.resolve([{ id: 10 }, { id: 20 }]),
    },
  };
  try {
    const ok = await ensureAutoMonitorSynced();
    assert.equal(ok, true);
    assert.equal(registered.length, 1);
    assert.deepEqual(injectedTabs, [10, 20]);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

Deno.test("external dashboard messages cannot invoke VAULT_* operations", async () => {
  const externalListeners = [];
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      id: "knamkfagnbeolkffeiphkomdbkncoebe",
      onMessageExternal: {
        addListener(fn) {
          externalListeners.push(fn);
        },
      },
      onMessage: { addListener() {} },
    },
    storage: {
      local: {
        get() {
          return Promise.resolve({});
        },
      },
    },
  };
  try {
    await import(`../extension/background.js?t=${Date.now()}`);
    assert.equal(externalListeners.length, 1);
    const reply = await new Promise((resolve) => {
      externalListeners[0](
        { type: "VAULT_UNLOCK", passphrase: "x" },
        { url: "http://localhost:8765/" },
        resolve,
      );
    });
    assert.equal(reply.ok, false);
    assert.match(reply.error, /Unsupported request/);
  } finally {
    globalThis.chrome = prevChrome;
  }
});
