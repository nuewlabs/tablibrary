// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fillCredentialsInDocument } from "../../browser-extension/extension/autofill.js";
import {
  disconnectVaultPort,
  handleVaultMessage,
} from "../../browser-extension/extension/vault-bridge.js";
import { startMockLoginServers } from "./mock_login_server.js";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = dirname(TESTS_DIR);
const RELEASE_BIN = join(APP_DIR, "target", "release", "tablibrary");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

async function runTablibrary(args, { homeDir, stdinText = null } = {}) {
  const cmd = new Deno.Command("/bin/bash", {
    args: [
      "-lc",
      `HOME=${shellQuote(homeDir)} TABLIBRARY_HOME=${shellQuote(homeDir)} ${
        shellQuote(RELEASE_BIN)
      } ${args.map(shellQuote).join(" ")}`,
    ],
    stdin: stdinText !== null ? "piped" : "null",
    stdout: "piped",
    stderr: "piped",
  });
  const child = cmd.spawn();
  if (stdinText !== null) {
    const writer = child.stdin.getWriter();
    await writer.write(encoder.encode(stdinText));
    await writer.close();
  }
  const output = await child.output();
  return {
    success: output.success,
    code: output.code,
    stdout: decoder.decode(output.stdout),
    stderr: decoder.decode(output.stderr),
  };
}

/**
 * Spawns the real compiled `tablibrary vault-host` binary and exposes a
 * Chrome-compatible `connectNative` port using 4-byte LE length-prefixed JSON.
 */
function spawnNativeHostPort(homeDir) {
  const cmd = new Deno.Command("/bin/bash", {
    args: [
      "-lc",
      `exec env HOME=${shellQuote(homeDir)} TABLIBRARY_HOME=${
        shellQuote(homeDir)
      } ${shellQuote(RELEASE_BIN)} vault-host`,
    ],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  const reader = child.stdout.getReader();
  const messageListeners = [];
  const disconnectListeners = [];
  let closed = false;

  const notifyDisconnect = () => {
    if (closed) return;
    closed = true;
    for (const fn of disconnectListeners) fn();
  };

  // Background frame reader for stdout -> chrome port onMessage.
  const readLoop = (async () => {
    let buffer = new Uint8Array(0);
    const append = (chunk) => {
      const next = new Uint8Array(buffer.length + chunk.length);
      next.set(buffer, 0);
      next.set(chunk, buffer.length);
      buffer = next;
    };
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value?.length) append(value);
        while (buffer.length >= 4) {
          const view = new DataView(
            buffer.buffer,
            buffer.byteOffset,
            buffer.byteLength,
          );
          const len = view.getUint32(0, true);
          if (buffer.length < 4 + len) break;
          const body = buffer.slice(4, 4 + len);
          buffer = buffer.slice(4 + len);
          const parsed = JSON.parse(decoder.decode(body));
          for (const fn of messageListeners) fn(parsed);
        }
      }
    } finally {
      reader.releaseLock();
      notifyDisconnect();
    }
  })();

  let writeChain = Promise.resolve();

  return {
    onMessage: {
      addListener(fn) {
        messageListeners.push(fn);
      },
    },
    onDisconnect: {
      addListener(fn) {
        disconnectListeners.push(fn);
      },
    },
    postMessage(payload) {
      const body = encoder.encode(JSON.stringify(payload));
      const frame = new Uint8Array(4 + body.length);
      new DataView(frame.buffer).setUint32(0, body.length, true);
      frame.set(body, 4);
      writeChain = writeChain.then(() => writer.write(frame)).catch(() => {});
    },
    disconnect() {
      if (closed) return;
      writeChain = writeChain.then(() => writer.close()).catch(() => {});
    },
    async waitExit() {
      this.disconnect();
      await writeChain.catch(() => {});
      await readLoop.catch(() => {});
      await child.status.catch(() => {});
      await child.stderr.cancel().catch(() => {});
    },
  };
}

Deno.test("E2E: real tablibrary vault-host binary + vault-bridge.js + exact HTTPS origin fill", async () => {
  const homeDir = await Deno.makeTempDir({ prefix: "tablibrary-e2e-vault-" });
  const mockServers = await startMockLoginServers();
  const storage = new Map();
  let activeUrl = `${mockServers.httpsOrigin}/login`;
  let lastInjectedArgs = null;
  const spawnedPorts = [];

  const prevChrome = globalThis.chrome;
  try {
    // 1. Initialize encrypted tablibrary.vault via real release CLI binary.
    const initRes = await runTablibrary(["vault", "init"], {
      homeDir,
      stdinText: "e2e-master-passphrase-2026\n",
    });
    assert.equal(initRes.success, true, initRes.stderr);
    assert.match(initRes.stdout, /tablibrary\.vault/);

    // 2. Wire vault-bridge.js to the REAL `tablibrary vault-host` stdio process.
    globalThis.chrome = {
      runtime: {
        id: "knamkfagnbeolkffeiphkomdbkncoebe",
        connectNative() {
          const port = spawnNativeHostPort(homeDir);
          spawnedPorts.push(port);
          return port;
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
          return Promise.resolve(true);
        },
      },
      tabs: {
        query() {
          return Promise.resolve([{ id: 42, url: activeUrl }]);
        },
      },
      scripting: {
        executeScript(spec) {
          lastInjectedArgs = spec;
          return Promise.resolve([
            {
              result: { ok: true, filledUsername: true, filledPassword: true },
            },
          ]);
        },
      },
    };

    const st0 = await handleVaultMessage({ type: "VAULT_STATUS" });
    assert.equal(st0.hostConnected, true);
    assert.equal(st0.broker.initialized, true);
    assert.equal(st0.broker.locked, true);

    const paired = await handleVaultMessage({
      type: "VAULT_PAIR",
      label: "E2E Profile",
      browserProfile: "Profile 1",
    });
    assert.equal(paired.ok, true);

    const unlocked = await handleVaultMessage({
      type: "VAULT_UNLOCK",
      passphrase: "e2e-master-passphrase-2026",
    });
    assert.equal(unlocked.ok, true);

    // 3. Generate a 144-bit OS CSPRNG password from the real Rust broker.
    const genRes = await handleVaultMessage({ type: "VAULT_GENERATE" });
    assert.equal(genRes.ok, true);
    assert.equal(genRes.generated.value.length, 24);
    assert.equal(genRes.generated.entropyBits, 144);
    const generatedPassword = genRes.generated.value;

    // 4. Save an encrypted login for the mock HTTPS server's exact origin.
    const saved = await handleVaultMessage({
      type: "VAULT_UPSERT_ENTRY",
      entry: {
        id: "",
        kind: "login",
        label: "Mock Acme Login",
        username: "e2e-ops@acme.example",
        password: generatedPassword,
        loginUrl: `${mockServers.httpsOrigin}/login`,
        approvedOrigins: [mockServers.httpsOrigin],
        createdAt: "",
        updatedAt: "",
      },
    });
    assert.equal(saved.ok, true);

    // Verify encrypted tablibrary.vault on disk holds zero plaintext secrets.
    const vaultDisk = await Deno.readTextFile(join(homeDir, "tablibrary.vault"));
    assert.ok(!vaultDisk.includes(generatedPassword));
    assert.ok(!vaultDisk.includes("e2e-ops@acme.example"));

    // 5. Picker returns matching entry WITHOUT password.
    const listed = await handleVaultMessage({
      type: "VAULT_LIST_FOR_ORIGIN",
      originUrl: `${mockServers.httpsOrigin}/login`,
    });
    assert.equal(listed.entries.length, 1);
    assert.ok(!JSON.stringify(listed).includes(generatedPassword));

    // 6. Active-tab fill succeeds on exact HTTPS origin and passes real secret.
    const fillOk = await handleVaultMessage({
      type: "VAULT_FILL_ACTIVE_TAB",
      entryId: saved.entry.id,
      expectedOrigin: mockServers.httpsOrigin,
    });
    assert.deepEqual(fillOk, {
      ok: true,
      filledUsername: true,
      filledPassword: true,
    });
    assert.equal(lastInjectedArgs.args[0], mockServers.httpsOrigin);
    assert.equal(lastInjectedArgs.args[1], "e2e-ops@acme.example");
    assert.equal(lastInjectedArgs.args[2], generatedPassword);

    // 7. HTTP downgrade tab is refused before broker secret release.
    activeUrl = `${mockServers.httpOrigin}/login`;
    await assert.rejects(
      () =>
        handleVaultMessage({
          type: "VAULT_FILL_ACTIVE_TAB",
          entryId: saved.entry.id,
          expectedOrigin: mockServers.httpsOrigin,
        }),
      /https:\/\//,
    );

    // 8. Lock immediately revokes session in real Rust broker.
    activeUrl = `${mockServers.httpsOrigin}/login`;
    const locked = await handleVaultMessage({ type: "VAULT_LOCK" });
    assert.equal(locked.locked, true);
    await assert.rejects(
      () =>
        handleVaultMessage({
          type: "VAULT_FILL_ACTIVE_TAB",
          entryId: saved.entry.id,
          expectedOrigin: mockServers.httpsOrigin,
        }),
      /locked/i,
    );
  } finally {
    disconnectVaultPort();
    for (const p of spawnedPorts) await p.waitExit();
    globalThis.chrome = prevChrome;
    await mockServers.close();
    await Deno.remove(homeDir, { recursive: true }).catch(() => {});
  }
});

async function findChromiumBinary() {
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ];
  for (const candidate of candidates) {
    try {
      const st = await Deno.stat(candidate);
      if (st.isFile) return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

async function startTempTablibraryServer(homeDir) {
  const port = 18800 + Math.floor(Math.random() * 1000);
  const cmd = new Deno.Command("/bin/bash", {
    args: [
      "-lc",
      `exec env HOME=${shellQuote(homeDir)} TABLIBRARY_HOME=${
        shellQuote(homeDir)
      } ${shellQuote(RELEASE_BIN)} serve --port ${port}`,
    ],
    stdin: "null",
    stdout: "null",
    stderr: "null",
  });
  const child = cmd.spawn();
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        await res.body?.cancel();
        return {
          port,
          baseUrl,
          async close() {
            try {
              child.kill("SIGTERM");
            } catch {
              // Ignore if already exited.
            }
            await child.status.catch(() => {});
          },
        };
      }
      await res.body?.cancel();
    } catch {
      // Wait for startup.
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill("SIGKILL");
  await child.status.catch(() => {});
  throw new Error("TabLibrary test server failed to start.");
}

async function launchHeadlessChrome(chromePath, profileDir) {
  const cdpPort = 19200 + Math.floor(Math.random() * 600);
  const cmd = new Deno.Command("/bin/bash", {
    args: [
      "-lc",
      `exec ${shellQuote(chromePath)} --headless=new --no-first-run --no-default-browser-check --disable-gpu --ignore-certificate-errors --remote-debugging-port=${cdpPort} --user-data-dir=${
        shellQuote(profileDir)
      } about:blank`,
    ],
    stdin: "null",
    stdout: "null",
    stderr: "null",
  });
  const child = cmd.spawn();
  let wsUrl = null;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find((t) =>
          t.type === "page" && t.webSocketDebuggerUrl
        );
        if (page) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      }
    } catch {
      // Wait for DevTools endpoint.
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!wsUrl) {
    child.kill("SIGKILL");
    await child.status.catch(() => {});
    throw new Error("Headless Chrome DevTools endpoint did not come up.");
  }

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = (e) => reject(e);
  });

  let nextId = 1;
  const inflight = new Map();
  ws.onmessage = (evt) => {
    const msg = JSON.parse(String(evt.data));
    if (msg.id && inflight.has(msg.id)) {
      const { resolve, reject } = inflight.get(msg.id);
      inflight.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || "CDP error"));
      else resolve(msg.result);
    }
  };

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      inflight.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send("Page.enable");
  await send("Runtime.enable");

  const evaluate = async (expression) => {
    const res = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text || "Browser evaluation error",
      );
    }
    return res.result?.value;
  };

  const waitFor = async (predicateExpr, timeoutMs = 6000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await evaluate(`Boolean(${predicateExpr})`);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`Timed out waiting for: ${predicateExpr}`);
  };

  const goto = async (url) => {
    await send("Page.navigate", { url });
    await waitFor('document.readyState === "complete"', 8000);
  };

  return {
    goto,
    evaluate,
    waitFor,
    async close() {
      try {
        ws.close();
      } catch {
        // Ignore close error.
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore exit error.
      }
      await child.status.catch(() => {});
    },
  };
}

Deno.test("E2E (Chromium): dashboard Notes & Logins persistence + real HTTPS/HTTP mock login autofill", async () => {
  const chromePath = await findChromiumBinary();
  if (!chromePath) {
    console.warn("Skipping Chromium E2E: no local Chromium binary found.");
    return;
  }

  const homeDir = await Deno.makeTempDir({ prefix: "tablibrary-e2e-ui-" });
  const profileDir = await Deno.makeTempDir({ prefix: "tablibrary-e2e-chr-" });
  const mockServers = await startMockLoginServers();
  const appServer = await startTempTablibraryServer(homeDir);
  const browser = await launchHeadlessChrome(chromePath, profileDir);

  try {
    // --- Part A: Dashboard Running Notes + Logins E2E ---
    await browser.goto(`${appServer.baseUrl}/`);
    await browser.waitFor(
      'document.querySelector(".empty-actions button") !== null',
    );

    // Add a page with a capture-time running note (3 headings, task, code, XSS/image test).
    await browser.evaluate(`(() => {
      const addBtn = [...document.querySelectorAll("button")].find((b) =>
        b.textContent.includes("Add a page")
      );
      addBtn.click();
      document.getElementById("page-title").value = "Mock Acme Login";
      document.getElementById("page-url").value = ${
      JSON.stringify(`${mockServers.httpsOrigin}/login`)
    };
      document.getElementById("page-category").value = "Operations";
      document.getElementById("page-note-details").open = true;
      document.getElementById("page-note-input").value = [
        "## Checklist",
        "- [x] First done",
        "- [ ] Second pending",
        "## Commands",
        "\`\`\`sh",
        "echo healthy",
        "\`\`\`",
        "### 2026-12-06",
        'Sanitizer <script>window.__xssRan=true<\\/script> and ![img](https://tracker.invalid/p.png)'
      ].join("\\n");
      document.getElementById("editor-save").click();
    })()`);

    await browser.waitFor('document.querySelector(".note-ind") !== null');
    await browser.evaluate('document.querySelector(".note-ind").click()');
    await browser.waitFor('!document.getElementById("notes-backdrop").hidden');

    // Verify Read-first default, Outline, zero XSS execution, blocked remote image, and Sensitive card.
    const noteCheck = await browser.evaluate(`({
      editorHidden: document.getElementById("notes-editor").hidden,
      outlineChips: document.querySelectorAll(".notes-outline-chip").length,
      xssRan: Boolean(window.__xssRan),
      renderedImgs: document.querySelectorAll("#notes-preview img").length,
      sensitiveVisible: !document.getElementById("notes-sensitive-card").hidden,
    })`);
    assert.deepEqual(noteCheck, {
      editorHidden: true,
      outlineChips: 3,
      xssRan: false,
      renderedImgs: 0,
      sensitiveVisible: true,
    });

    // Toggle second task checkbox directly in Read view and wait for coalesced autosave.
    await browser.evaluate(`(() => {
      const cb = document.querySelectorAll('#notes-preview input[type="checkbox"]')[1];
      cb.click();
    })()`);
    await browser.waitFor(
      'document.getElementById("notes-save-state").textContent.includes("Saved") && document.getElementById("notes-snapshot-pill").textContent.includes("1 snapshot")',
      5000,
    );

    // Switch to Logins tab, toggle to Existing Manager (KeePassXC), and link an HTTPS login.
    await browser.evaluate(
      'document.getElementById("page-tab-logins").click()',
    );
    await browser.evaluate(
      'document.getElementById("cred-provider-external").click()',
    );
    await browser.waitFor(
      '!document.getElementById("logins-external-view").hidden',
    );
    await browser.evaluate(`(() => {
      document.getElementById("external-link-details").open = true;
      document.getElementById("ext-link-label").value = "E2E Work Admin";
      document.getElementById("ext-link-url").value = ${
      JSON.stringify(`${mockServers.httpsOrigin}/login`)
    };
      document.getElementById("ext-link-uri").value = "keepassxc://entry/e2e-admin";
      document.getElementById("ext-link-preferred").checked = true;
      document.querySelector('#external-link-form button[type="submit"]').click();
    })()`);
    await browser.waitFor(
      'document.querySelector(".external-link-card") !== null',
    );

    // Reload dashboard and confirm BOTH the checked checkbox AND linked Login badge persisted.
    await browser.goto(`${appServer.baseUrl}/`);
    await browser.waitFor(
      'document.querySelector(".note-ind") !== null && document.querySelector(".login-ind") !== null',
    );
    await browser.evaluate('document.querySelector(".note-ind").click()');
    await browser.waitFor('!document.getElementById("notes-backdrop").hidden');
    const persistedChecked = await browser.evaluate(
      'document.querySelectorAll(\'#notes-preview input[type="checkbox"]\')[1].checked',
    );
    assert.equal(persistedChecked, true);

    // --- Part B: Real HTTPS & HTTP Mock Login Page Autofill E2E ---
    const fillFnSrc = fillCredentialsInDocument.toString();

    // 1. Standard 1-step HTTPS login page
    await browser.goto(`${mockServers.httpsOrigin}/login`);
    const stdResult = await browser.evaluate(`(() => {
      const fill = ${fillFnSrc};
      const outcome = fill(${
      JSON.stringify(mockServers.httpsOrigin)
    }, "ops@acme.example", "Synthetic-Pass-144bit!");
      return {
        outcome,
        email: document.getElementById("email").value,
        password: document.getElementById("password").value,
        honeypot: document.getElementById("honeypot-user").value,
        disabledPass: document.getElementById("disabled-pass").value,
        state: window.__loginState,
      };
    })()`);
    assert.deepEqual(stdResult.outcome, {
      ok: true,
      filledUsername: true,
      filledPassword: true,
    });
    assert.equal(stdResult.email, "ops@acme.example");
    assert.equal(stdResult.password, "Synthetic-Pass-144bit!");
    assert.equal(stdResult.honeypot, "");
    assert.equal(stdResult.disabledPass, "");
    assert.ok(stdResult.state.inputEvents >= 2);
    assert.ok(stdResult.state.changeEvents >= 2);
    assert.equal(stdResult.state.submitted, false);

    // 2. Framework-style controlled inputs
    await browser.goto(`${mockServers.httpsOrigin}/login-controlled`);
    const ctrlResult = await browser.evaluate(`(() => {
      const fill = ${fillFnSrc};
      const outcome = fill(${
      JSON.stringify(mockServers.httpsOrigin)
    }, "ctrl@acme.example", "Controlled-Secret-99!");
      return { outcome, ctrl: window.__controlled };
    })()`);
    assert.equal(ctrlResult.outcome.ok, true);
    assert.equal(ctrlResult.ctrl.user, "ctrl@acme.example");
    assert.equal(ctrlResult.ctrl.pass, "Controlled-Secret-99!");
    assert.equal(ctrlResult.ctrl.submitted, false);

    // 3. Two-step HTTPS login
    await browser.goto(`${mockServers.httpsOrigin}/login-two-step`);
    const step1 = await browser.evaluate(`(() => {
      const fill = ${fillFnSrc};
      const outcome = fill(${
      JSON.stringify(mockServers.httpsOrigin)
    }, "step@acme.example", "Step2-Secret-88!");
      const email = document.getElementById("step-email").value;
      const hiddenPass = document.getElementById("step-password").value;
      document.getElementById("continue-btn").click();
      return { outcome, email, hiddenPass };
    })()`);
    assert.deepEqual(step1.outcome, {
      ok: true,
      filledUsername: true,
      filledPassword: false,
    });
    assert.equal(step1.email, "step@acme.example");
    assert.equal(step1.hiddenPass, "");

    const step2 = await browser.evaluate(`(() => {
      const fill = ${fillFnSrc};
      const outcome = fill(${
      JSON.stringify(mockServers.httpsOrigin)
    }, "step@acme.example", "Step2-Secret-88!");
      return { outcome, pass: document.getElementById("step-password").value };
    })()`);
    assert.deepEqual(step2.outcome, {
      ok: true,
      filledUsername: false,
      filledPassword: true,
    });
    assert.equal(step2.pass, "Step2-Secret-88!");

    // 4. Ambiguous 2-password change-password page -> must refuse
    await browser.goto(`${mockServers.httpsOrigin}/change-password`);
    const ambig = await browser.evaluate(`(() => {
      const fill = ${fillFnSrc};
      const outcome = fill(${
      JSON.stringify(mockServers.httpsOrigin)
    }, "ops@acme.example", "Synthetic-Pass-144bit!");
      return {
        outcome,
        cur: document.getElementById("cur-pass").value,
        next: document.getElementById("new-pass").value,
      };
    })()`);
    assert.equal(ambig.outcome.ok, false);
    assert.equal(ambig.cur, "");
    assert.equal(ambig.next, "");

    // 5. HTTP downgrade page -> must refuse even if form looks identical
    await browser.goto(`${mockServers.httpOrigin}/login`);
    const httpDowngrade = await browser.evaluate(`(() => {
      const fill = ${fillFnSrc};
      const outcome = fill(${
      JSON.stringify(mockServers.httpsOrigin)
    }, "ops@acme.example", "Synthetic-Pass-144bit!");
      return {
        outcome,
        email: document.getElementById("email").value,
        password: document.getElementById("password").value,
      };
    })()`);
    assert.equal(httpDowngrade.outcome.ok, false);
    assert.equal(httpDowngrade.email, "");
    assert.equal(httpDowngrade.password, "");
  } finally {
    await browser.close();
    await appServer.close();
    await mockServers.close();
    await Deno.remove(homeDir, { recursive: true }).catch(() => {});
    await Deno.remove(profileDir, { recursive: true }).catch(() => {});
  }
});
