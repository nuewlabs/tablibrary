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
  submitLoginFormInDocument,
} from "../extension/autofill.js";
import { startBackground } from "../extension/background-service.js";
import {
  createVaultBridge,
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

/** A minimal page for the injected autofill functions. */
function fakePage(href, document) {
  return {
    location: { href },
    document,
    getComputedStyle: (el) =>
      el.hidden
        ? { display: "none" }
        : { display: "block", visibility: "visible", opacity: "1" },
    Event: globalThis.Event,
  };
}

function withFakeDom(href, inputs, fn) {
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
  const page = fakePage(href, { querySelectorAll: () => inputs });
  return { result: fn(page), submitted };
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
    (page) =>
      fillCredentialsInDocument(
        "https://login.acme.example",
        "ops@acme.example",
        "canary-fill-pw-999",
        page,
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
    (page) =>
      fillCredentialsInDocument(
        "https://login.acme.example",
        "ops@acme.example",
        "canary-fill-pw-999",
        page,
      ),
  );
  assert.equal(httpRun.result.ok, false);

  // Navigation race / wrong origin fails closed.
  const raceRun = withFakeDom(
    "https://phish.acme.example/sign-in",
    [makeFakeInput({ type: "password" })],
    (page) =>
      fillCredentialsInDocument(
        "https://login.acme.example",
        "ops@acme.example",
        "canary-fill-pw-999",
        page,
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
    (page) =>
      fillCredentialsInDocument(
        "https://login.acme.example",
        "ops@acme.example",
        "canary-fill-pw-999",
        page,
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

  const chrome = {
    runtime: {
      id: "ppmheabhkegcboehdbhmcdcjbinklkfo",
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
  const vault = createVaultBridge({ chrome });

  try {
    // Without optional permissions, vault reports permissionsGranted: false.
    const beforeOptIn = await vault.handleVaultMessage({
      type: "VAULT_STATUS",
    });
    assert.equal(beforeOptIn.permissionsGranted, false);

    // Grant permissions, pair, unlock, and fill active HTTPS tab.
    permissionsGranted = true;
    const paired = await vault.handleVaultMessage({
      type: "VAULT_PAIR",
      label: "Chrome Client A",
    });
    assert.equal(paired.ok, true);
    assert.equal(storage.get(STORAGE_PAIRING_KEY).pairingId, "pair-1");

    const note = await vault.handleVaultMessage({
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

    const unlocked = await vault.handleVaultMessage({
      type: "VAULT_UNLOCK",
      passphrase: "correct-horse-local-pass",
    });
    assert.equal(unlocked.ok, true);

    const fillRes = await vault.handleVaultMessage({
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
        vault.handleVaultMessage({
          type: "VAULT_FILL_ACTIVE_TAB",
          entryId: "entry-1",
          expectedOrigin: "https://login.acme.example",
        }),
      /https:\/\//,
    );

    // Locking disconnects the port and clears active unlock state.
    const locked = await vault.handleVaultMessage({ type: "VAULT_LOCK" });
    assert.equal(locked.locked, true);

    // Touch ID unlocks forward only the approval flags the broker needs.
    await vault.handleVaultMessage({
      type: "VAULT_UNLOCK",
      quickUnlock: true,
      passphrase: "ignored",
    });
    await vault.handleVaultMessage({
      type: "VAULT_UNLOCK",
      passphrase: "correct-horse-local-pass",
      userPresence: true,
    });
    await vault.handleVaultMessage({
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
    vault.disconnectVaultPort();
    vault.disconnectVaultPort();
  }
});

Deno.test("Option B capture candidate stores in RAM, badges tab, and clears on dismiss", async () => {
  const badges = [];
  const chrome = {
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
  const vault = createVaultBridge({ chrome });
  try {
    const cap = await vault.handleVaultMessage(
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

    const det = await vault.handleVaultMessage({
      type: "VAULT_DETECT_ACTIVE_TAB",
    });
    assert.equal(det.pendingCapture?.username, "alice@acme.example");
    assert.equal(det.pendingCapture?.password, "captured-secret-123");

    await vault.handleVaultMessage({ type: "VAULT_DISMISS_PENDING_CAPTURE" });
    const afterDismiss = await vault.handleVaultMessage({
      type: "VAULT_DETECT_ACTIVE_TAB",
    });
    assert.equal(afterDismiss.pendingCapture, null);
    assert.equal(badges[badges.length - 1].text, "");
  } finally {
    vault.disconnectVaultPort();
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
  const chrome = {
    runtime: {
      id: "ppmheabhkegcboehdbhmcdcjbinklkfo",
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
  const vault = createVaultBridge({ chrome });
  try {
    await vault.handleVaultMessage({ type: "VAULT_UNLOCK", passphrase: "x" });

    // Unchanged password is suppressed (no SAVE/UPD badge, no pending capture).
    const sameRes = await vault.handleVaultMessage(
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
    const detSame = await vault.handleVaultMessage({
      type: "VAULT_DETECT_ACTIVE_TAB",
    });
    assert.equal(detSame.pendingCapture, null);

    // Changed password (even without username on a change-password page) triggers UPD badge.
    const changedRes = await vault.handleVaultMessage(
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
    const detChanged = await vault.handleVaultMessage({
      type: "VAULT_DETECT_ACTIVE_TAB",
    });
    assert.equal(
      detChanged.pendingCapture?.password,
      "rotated-new-password-999",
    );

    // Redirecting to /dashboard on sibling subdomain preserves UPD badge;
    // navigating to an unrelated domain clears the pending capture.
    badges.length = 0;
    await vault.handleTabUpdatedForVault(
      101,
      { status: "complete", url: "https://app.acme.example/dashboard" },
      { url: "https://app.acme.example/dashboard" },
    );
    assert.equal(badges[badges.length - 1].text, "UPD");

    await vault.handleTabUpdatedForVault(
      101,
      { status: "complete", url: "https://other-site.example/home" },
      { url: "https://other-site.example/home" },
    );
    const afterLeave = await vault.handleVaultMessage({
      type: "VAULT_DETECT_ACTIVE_TAB",
    });
    assert.equal(afterLeave.pendingCapture, null);

    // Navigating back to /dashboard while unlocked shows the site match count badge.
    badges.length = 0;
    await vault.handleTabUpdatedForVault(
      101,
      { status: "complete", url: "https://app.acme.example/dashboard" },
      { url: "https://app.acme.example/dashboard" },
    );
    assert.equal(badges[badges.length - 1].text, "1");
  } finally {
    vault.disconnectVaultPort();
    vault.disconnectVaultPort();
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
  {
    const detected = detectLoginFormInDocument(
      "https://account.acme.com",
      fakePage("https://account.acme.com/security", {
        querySelectorAll(sel) {
          return sel === "input" ? [p1, p2, p3] : [];
        },
        getElementById: () => null,
      }),
    );
    assert.equal(detected.ok, true);
    assert.equal(detected.isPasswordChange, true);
    assert.equal(detected.typedPassword, "Brand-New-Secret-222");

    // Even with ZERO label text at all (completely unlabeled 2-password form),
    // must pick the second (new) password, never the first (old) password.
    p1.labels = [];
    p2.labels = [];
    const unlabeled = detectLoginFormInDocument(
      "https://account.acme.com",
      fakePage("https://account.acme.com/security", {
        querySelectorAll(sel) {
          return sel === "input" ? [p1, p2] : [];
        },
        getElementById: () => null,
      }),
    );
    assert.equal(unlabeled.isPasswordChange, true);
    assert.equal(unlabeled.typedPassword, "Brand-New-Secret-222");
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
  const chrome = {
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
  const vault = createVaultBridge({ chrome });
  try {
    const ok = await vault.ensureAutoMonitorSynced();
    assert.equal(ok, true);
    assert.equal(registered.length, 1);
    assert.deepEqual(injectedTabs, [10, 20]);
  } finally {
    vault.disconnectVaultPort();
  }
});

Deno.test("external dashboard messages cannot invoke VAULT_* operations", async () => {
  const externalListeners = [];
  const chrome = {
    runtime: {
      id: "ppmheabhkegcboehdbhmcdcjbinklkfo",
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
  const vault = createVaultBridge({ chrome });
  try {
    startBackground({
      chrome,
      fetch: () => Promise.reject(new Error("No network in tests.")),
      vault,
    });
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
    vault.disconnectVaultPort();
  }
});

function fakeButton(label, onClick) {
  return {
    tagName: "BUTTON",
    type: "submit",
    textContent: label,
    getAttribute: () => "",
    getBoundingClientRect: () => ({ width: 80, height: 32 }),
    click: onClick,
  };
}

/** A two-step sign-in page: username + Next, then password + Sign in. */
function twoStepSignInPage(href) {
  const doc = { activeElement: null };
  const page = fakePage(href, doc);
  const state = { step: 1, signInClicks: 0 };
  const focusable = (input) =>
    Object.assign(input, {
      focus() {
        doc.activeElement = input;
      },
    });
  const userInput = focusable(
    makeFakeInput({ type: "email", name: "email", autocomplete: "username" }),
  );
  const passInput = focusable(
    makeFakeInput({ type: "password", name: "password" }),
  );
  const formWith = (input, button) => {
    const form = {
      querySelectorAll: (sel) =>
        sel === "button, input"
          ? [input, button]
          : sel === "input"
          ? [input]
          : [],
    };
    input.form = form;
    return form;
  };
  formWith(userInput, fakeButton("Next", () => (state.step = 2)));
  formWith(passInput, fakeButton("Sign in", () => state.signInClicks++));
  doc.querySelectorAll = (sel) =>
    sel === "input" ? [state.step === 1 ? userInput : passInput] : [];
  return { page, state, userInput, passInput };
}

Deno.test("submitLoginFormInDocument submits the focused form and refuses other origins", () => {
  const { page, state, passInput } = twoStepSignInPage(
    "https://login.acme.example/sign-in",
  );
  state.step = 2;
  passInput.focus();
  assert.equal(
    submitLoginFormInDocument("https://evil.example", page).ok,
    false,
  );
  assert.equal(state.signInClicks, 0);
  assert.deepEqual(
    submitLoginFormInDocument("https://login.acme.example", page),
    { ok: true },
  );
  assert.equal(state.signInClicks, 1);
});

function agentSignInChrome({ page, granted = true }) {
  const ops = [];
  const storage = new Map([
    [
      STORAGE_PAIRING_KEY,
      { pairingId: "pair-1", pairingToken: "tok-secret-1", label: "Test" },
    ],
  ]);
  const chrome = {
    runtime: {
      connectNative() {
        let listener = null;
        return {
          onMessage: { addListener: (fn) => (listener = fn) },
          onDisconnect: { addListener() {} },
          postMessage(req) {
            ops.push(req);
            queueMicrotask(() => {
              if (req.op === "agent_sign_in") {
                listener({
                  ok: true,
                  data: {
                    ready: true,
                    entryId: "entry-1",
                    origin: "https://login.acme.example",
                    username: "alice@acme.example",
                    password: "canary-agent-pw",
                  },
                });
              } else if (req.op === "list_all_entries") {
                listener({ ok: true, data: { entries: [] } });
              } else {
                listener({ ok: true, data: { status: "signed-in" } });
              }
            });
          },
          disconnect() {},
        };
      },
    },
    storage: {
      local: {
        get: (key) => Promise.resolve({ [key]: storage.get(key) }),
      },
    },
    permissions: { contains: () => Promise.resolve(granted) },
    tabs: {
      get: () => Promise.resolve({ id: 7, url: page.location.href }),
    },
    scripting: {
      executeScript: ({ func, args }) =>
        Promise.resolve([{ result: func(...args, page) }]),
    },
  };
  return { chrome, ops };
}

Deno.test("vault-bridge agent sign-in fills each step, submits, and reports without echoing the password", async () => {
  const href =
    "https://login.acme.example/sign-in#tablibrary-sign-in=0123456789abcdef0123456789abcdef";
  const { page, state, userInput, passInput } = twoStepSignInPage(href);
  const { chrome, ops } = agentSignInChrome({ page });
  const vault = createVaultBridge({ chrome, sleep: () => Promise.resolve() });
  try {
    await vault.handleTabUpdatedForVault(7, { url: href }, { url: href });
    assert.equal(ops.length, 0);
    await vault.handleTabUpdatedForVault(7, { status: "complete" }, {
      url: href,
    });
    const agentOps = ops.filter((req) => req.op.startsWith("agent_sign_in"));
    assert.deepEqual(agentOps.map((req) => req.op), [
      "agent_sign_in",
      "agent_sign_in",
      "agent_sign_in_result",
    ]);
    assert.equal(
      agentOps[0].requestId,
      "0123456789abcdef0123456789abcdef",
    );
    assert.equal(agentOps[0].pageUrl, href);
    assert.equal(agentOps[2].ok, true);
    assert.equal(userInput.value, "alice@acme.example");
    assert.equal(passInput.value, "canary-agent-pw");
    assert.equal(state.step, 2);
    assert.equal(state.signInClicks, 1);
    assert.ok(!JSON.stringify(agentOps[2]).includes("canary-agent-pw"));

    // The finished request no longer drives the tab.
    ops.length = 0;
    await vault.handleTabUpdatedForVault(7, { status: "complete" }, {
      url: href,
    });
    assert.ok(!ops.some((req) => req.op.startsWith("agent_sign_in")));
  } finally {
    vault.disconnectVaultPort();
  }
});

Deno.test("vault-bridge agent sign-in reports failure without the https site permission", async () => {
  const href =
    "https://login.acme.example/sign-in#tablibrary-sign-in=0123456789abcdef0123456789abcdef";
  const { page, userInput } = twoStepSignInPage(href);
  const { chrome, ops } = agentSignInChrome({ page, granted: false });
  const vault = createVaultBridge({ chrome, sleep: () => Promise.resolve() });
  try {
    await vault.handleTabUpdatedForVault(7, { status: "complete", url: href }, {
      url: href,
    });
    const agentOps = ops.filter((req) => req.op.startsWith("agent_sign_in"));
    assert.deepEqual(agentOps.map((req) => [req.op, req.ok]), [
      ["agent_sign_in_result", false],
    ]);
    assert.match(agentOps[0].reason, /Detect sign-ins/);
    assert.equal(userInput.value, "");
  } finally {
    vault.disconnectVaultPort();
  }
});

/** A paired bridge on `url` whose broker holds `entries`. */
function shortcutFixture({ url, entries, locked = false, outcome }) {
  const fills = [];
  const ops = [];
  let onMessage;
  const reply = (req) => {
    ops.push(req.op);
    if (locked) return { ok: false, error: "Vault is locked." };
    if (req.op === "list_all_entries") return { ok: true, data: { entries } };
    return {
      ok: true,
      data: { username: "ops@acme.example", password: "canary-password" },
    };
  };
  const chrome = {
    runtime: {
      connectNative: () => ({
        onMessage: { addListener: (fn) => onMessage = fn },
        onDisconnect: { addListener() {} },
        postMessage: (req) => queueMicrotask(() => onMessage(reply(req))),
        disconnect() {},
      }),
    },
    storage: {
      local: {
        get: (key) =>
          Promise.resolve({
            [key]: { pairingId: "pair-1", pairingToken: "tok-1" },
          }),
      },
    },
    permissions: { contains: () => Promise.resolve(true) },
    tabs: { query: () => Promise.resolve([{ id: 7, url }]) },
    scripting: {
      executeScript(spec) {
        fills.push(spec);
        return Promise.resolve([{
          result: outcome ||
            { ok: true, filledUsername: true, filledPassword: true },
        }]);
      },
    },
  };
  return { vault: createVaultBridge({ chrome }), fills, ops };
}

const shortcutLogin = (id, origin, extra = {}) => ({
  id,
  kind: "login",
  approvedOrigins: [origin],
  ...extra,
});

Deno.test("the fill shortcut fills the only login approved for the page", async () => {
  const { vault, fills } = shortcutFixture({
    url: "https://login.acme.example/sign-in",
    entries: [
      shortcutLogin("match", "https://login.acme.example"),
      shortcutLogin("same-site", "https://app.acme.example"),
      shortcutLogin("other", "https://other.example"),
    ],
  });
  assert.equal(await vault.fillOnlyMatch(), true);
  assert.equal(fills.length, 1);
  assert.equal(fills[0].target.tabId, 7);
  assert.equal(fills[0].args[0], "https://login.acme.example");
});

Deno.test("the fill shortcut leaves anything unclear to the popup and releases no password", async () => {
  const origin = "https://login.acme.example";
  const url = `${origin}/sign-in`;
  const cases = {
    "two matching logins": {
      url,
      entries: [shortcutLogin("a", origin), shortcutLogin("b", origin)],
    },
    "only a same-site login": {
      url,
      entries: [shortcutLogin("a", "https://app.acme.example")],
    },
    "a login for another path": {
      url,
      entries: [shortcutLogin("a", origin, { matchPathPrefix: "/admin" })],
    },
    "a page without https": {
      url: "http://login.acme.example/",
      entries: [shortcutLogin("a", origin)],
    },
    "a locked vault": {
      url,
      entries: [shortcutLogin("a", origin)],
      locked: true,
    },
  };
  for (const [name, options] of Object.entries(cases)) {
    const { vault, fills, ops } = shortcutFixture(options);
    assert.equal(await vault.fillOnlyMatch(), false, name);
    assert.equal(fills.length, 0, name);
    assert.ok(!ops.includes("get_fill_secret"), name);
  }
});

Deno.test("the fill shortcut reports a page with nothing to fill", async () => {
  const origin = "https://login.acme.example";
  const { vault } = shortcutFixture({
    url: `${origin}/home`,
    entries: [shortcutLogin("a", origin)],
    outcome: { ok: false, reason: "No login form found." },
  });
  assert.equal(await vault.fillOnlyMatch(), false);
});
