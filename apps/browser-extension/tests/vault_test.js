// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import {
  fillCredentialsInDocument,
  normalizeHttpsOrigin,
} from "../extension/autofill.js";
import {
  disconnectVaultPort,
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
      return hidden
        ? { width: 0, height: 0 }
        : { width: 220, height: 32 };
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
    el.hidden ? { display: "none" } : { display: "block", visibility: "visible", opacity: "1" };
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
                brokerLocked = false;
                messageListener({ ok: true, data: { locked: false } });
              } else if (req.op === "lock") {
                brokerLocked = true;
                messageListener({ ok: true, data: { locked: true } });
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
  } finally {
    disconnectVaultPort();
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
