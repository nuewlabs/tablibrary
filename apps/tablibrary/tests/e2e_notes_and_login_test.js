// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  detectLoginFormInDocument,
  fillCredentialsInDocument,
} from "../../browser-extension/extension/autofill.js";
import {
  createVaultBridge,
} from "../../browser-extension/extension/vault-bridge.js";
import { startMockLoginServers } from "./mock_login_server.js";
import {
  EXE_SUFFIX,
  IS_WINDOWS,
  programCommand,
  removeTempDir,
} from "./platform.js";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = dirname(TESTS_DIR);
const DEVTOOLS_TIMEOUT_MS = 30_000;
const DEVTOOLS_SLOW_MS = 3_000;
// ops/release/test-package.sh points this at the program inside a package.
const RELEASE_BIN = Deno.env.get("TABLIBRARY_TEST_PROGRAM") ?? join(
  APP_DIR,
  "target",
  "release",
  `tablibrary${EXE_SUFFIX}`,
);
// The dashboard labels shortcuts with the host platform's modifier key.
const MOD_KEY = Deno.build.os === "darwin" ? "⌘" : "Ctrl+";
const PRESENCE_NAME = IS_WINDOWS ? "Windows Hello" : "Touch ID";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Points HOME and TABLIBRARY_HOME at a temp dir so tests never touch real data. */
function isolatedEnv(homeDir) {
  return { HOME: homeDir, TABLIBRARY_HOME: homeDir };
}

async function runTablibrary(args, { homeDir, stdinText = null } = {}) {
  const cmd = programCommand(RELEASE_BIN, args, {
    env: isolatedEnv(homeDir),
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
  const cmd = programCommand(RELEASE_BIN, ["vault-host"], {
    env: isolatedEnv(homeDir),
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
    /** Closes the host as `tablibrary service stop` does on Windows. */
    async stopHost() {
      if (Deno.build.os === "windows") {
        const event =
          `Local\\com.nuewlabs.tablibrary.vault-host-shutdown.${child.pid}`;
        const { success, stderr } = await new Deno.Command("powershell.exe", {
          args: [
            "-NoProfile",
            "-Command",
            `if (-not [Threading.EventWaitHandle]::OpenExisting('${event}').Set()) { exit 1 }`,
          ],
        }).output();
        assert.ok(success, decoder.decode(stderr));
      } else {
        child.kill("SIGTERM");
      }
      await readLoop;
      const { code } = await child.status;
      if (Deno.build.os === "windows") assert.equal(code, 0);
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

  let vault = null;
  try {
    // 1. Initialize encrypted tablibrary.vault via real release CLI binary.
    const initRes = await runTablibrary(["vault", "init"], {
      homeDir,
      stdinText: "e2e-master-passphrase-2026\n",
    });
    assert.equal(initRes.success, true, initRes.stderr);
    assert.match(initRes.stdout, /tablibrary\.vault/);

    // 2. Wire vault-bridge.js to the REAL `tablibrary vault-host` stdio process.
    const chrome = {
      runtime: {
        id: "ppmheabhkegcboehdbhmcdcjbinklkfo",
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
    vault = createVaultBridge({ chrome });

    const st0 = await vault.handleVaultMessage({ type: "VAULT_STATUS" });
    assert.equal(st0.hostConnected, true);
    assert.equal(st0.broker.initialized, true);
    assert.equal(st0.broker.locked, true);

    const paired = await vault.handleVaultMessage({
      type: "VAULT_PAIR",
      label: "E2E Profile",
      browserProfile: "Profile 1",
    });
    assert.equal(paired.ok, true);

    const unlocked = await vault.handleVaultMessage({
      type: "VAULT_UNLOCK",
      passphrase: "e2e-master-passphrase-2026",
    });
    assert.equal(unlocked.ok, true);

    // 3. Generate a 144-bit OS CSPRNG password from the real Rust broker.
    const genRes = await vault.handleVaultMessage({ type: "VAULT_GENERATE" });
    assert.equal(genRes.ok, true);
    assert.equal(genRes.generated.value.length, 24);
    assert.equal(genRes.generated.entropyBits, 144);
    const generatedPassword = genRes.generated.value;

    // 4. Save an encrypted login for the mock HTTPS server's exact origin.
    const saved = await vault.handleVaultMessage({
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
    const vaultDisk = await Deno.readTextFile(
      join(homeDir, "tablibrary.vault"),
    );
    assert.ok(!vaultDisk.includes(generatedPassword));
    assert.ok(!vaultDisk.includes("e2e-ops@acme.example"));

    // 5. Bind to a page, verify VAULT_LIST_ALL (passwordless) + VAULT_LIST_FOR_ORIGIN.
    const bound = await vault.handleVaultMessage({
      type: "VAULT_BIND_PAGE",
      pageId: "e2e-page-1",
      entryId: saved.entry.id,
      preferred: true,
    });
    assert.equal(bound.ok, true);

    const allRes = await vault.handleVaultMessage({ type: "VAULT_LIST_ALL" });
    assert.equal(allRes.entries.length, 1);
    assert.deepEqual(allRes.entries[0].linkedPageIds, ["e2e-page-1"]);
    assert.ok(!JSON.stringify(allRes).includes(generatedPassword));

    const listed = await vault.handleVaultMessage({
      type: "VAULT_LIST_FOR_ORIGIN",
      originUrl: `${mockServers.httpsOrigin}/login`,
    });
    assert.equal(listed.entries.length, 1);
    assert.ok(!JSON.stringify(listed).includes(generatedPassword));

    // 5b. Closing the helper for an update locks the vault; the next request
    // starts a new helper, and the pairing and entries are still there.
    await spawnedPorts.at(-1).stopHost();
    const reconnected = await vault.handleVaultMessage({
      type: "VAULT_STATUS",
    });
    assert.equal(spawnedPorts.length, 2);
    assert.equal(reconnected.hostConnected, true);
    assert.equal(reconnected.broker.locked, true);
    const reopened = await vault.handleVaultMessage({
      type: "VAULT_UNLOCK",
      passphrase: "e2e-master-passphrase-2026",
    });
    assert.equal(reopened.ok, true);

    // 6. Active-tab fill succeeds on exact HTTPS origin and passes real secret.
    const fillOk = await vault.handleVaultMessage({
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

    // 6b. Real-broker password-change detection & in-place update without duplicating entry.
    const sameCap = await vault.handleVaultMessage(
      {
        type: "VAULT_CAPTURE_CANDIDATE",
        originUrl: mockServers.httpsOrigin,
        username: "e2e-ops@acme.example",
        password: generatedPassword,
      },
      { tab: { id: 42 } },
    );
    assert.equal(sameCap.ok, true);
    assert.equal(sameCap.unchanged, true);

    const rotatedPassword = "Rotated-Real-Broker-Pass-2026!";
    const changedCap = await vault.handleVaultMessage(
      {
        type: "VAULT_CAPTURE_CANDIDATE",
        originUrl: mockServers.httpsOrigin,
        loginUrl: `${mockServers.httpsOrigin}/change-password`,
        username: "",
        password: rotatedPassword,
      },
      { tab: { id: 42 } },
    );
    assert.equal(changedCap.ok, true);
    assert.equal(changedCap.isUpdate, true);

    const updated = await vault.handleVaultMessage({
      type: "VAULT_UPSERT_ENTRY",
      entry: {
        id: saved.entry.id,
        kind: "login",
        label: "Mock Acme Login",
        username: "e2e-ops@acme.example",
        password: rotatedPassword,
        loginUrl: `${mockServers.httpsOrigin}/login`,
        approvedOrigins: [mockServers.httpsOrigin],
        createdAt: "",
        updatedAt: "",
      },
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.entry.id, saved.entry.id);
    const afterUpdateAll = await vault.handleVaultMessage({
      type: "VAULT_LIST_ALL",
    });
    assert.equal(afterUpdateAll.entries.length, 1);
    assert.deepEqual(afterUpdateAll.entries[0].linkedPageIds, ["e2e-page-1"]);
    const afterUpdateSecret = await vault.handleVaultMessage({
      type: "VAULT_GET_ENTRY_SECRET",
      entryId: saved.entry.id,
    });
    assert.equal(afterUpdateSecret.entry.password, rotatedPassword);

    // 7. HTTP downgrade tab is refused before broker secret release.
    activeUrl = `${mockServers.httpOrigin}/login`;
    await assert.rejects(
      () =>
        vault.handleVaultMessage({
          type: "VAULT_FILL_ACTIVE_TAB",
          entryId: saved.entry.id,
          expectedOrigin: mockServers.httpsOrigin,
        }),
      /https:\/\//,
    );

    // 8. Lock immediately revokes session in real Rust broker.
    activeUrl = `${mockServers.httpsOrigin}/login`;
    const locked = await vault.handleVaultMessage({ type: "VAULT_LOCK" });
    assert.equal(locked.locked, true);
    await assert.rejects(
      () =>
        vault.handleVaultMessage({
          type: "VAULT_FILL_ACTIVE_TAB",
          entryId: saved.entry.id,
          expectedOrigin: mockServers.httpsOrigin,
        }),
      /locked/i,
    );
  } finally {
    vault?.disconnectVaultPort();
    for (const p of spawnedPorts) await p.waitExit();
    await mockServers.close();
    await Deno.remove(homeDir, { recursive: true }).catch(() => {});
  }
});

async function findChromiumBinary() {
  const configured = Deno.env.get("TABLIBRARY_CHROMIUM");
  if (configured) {
    assert(
      (await Deno.stat(configured)).isFile,
      "TABLIBRARY_CHROMIUM must point to an executable.",
    );
    return configured;
  }
  const candidates = IS_WINDOWS
    ? [
      ["LOCALAPPDATA", "Google\\Chrome for Testing\\Application\\chrome.exe"],
      ["ProgramFiles", "Google\\Chrome\\Application\\chrome.exe"],
      ["LOCALAPPDATA", "Google\\Chrome\\Application\\chrome.exe"],
      ["ProgramFiles(x86)", "Microsoft\\Edge\\Application\\msedge.exe"],
      ["ProgramFiles", "Microsoft\\Edge\\Application\\msedge.exe"],
    ].flatMap(([root, rel]) => {
      const base = Deno.env.get(root);
      return base ? [join(base, rel)] : [];
    })
    : [
      "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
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
  throw new Error(
    "Chromium is required. Install Chrome or set TABLIBRARY_CHROMIUM.",
  );
}

async function startTempTablibraryServer(homeDir) {
  const cmd = programCommand(RELEASE_BIN, ["serve", "--port", "0"], {
    env: isolatedEnv(homeDir),
    stdin: "null",
    stdout: "null",
    stderr: "inherit",
  });
  const child = cmd.spawn();
  for (let i = 0; i < 60; i++) {
    try {
      const { pid, port } = JSON.parse(
        await Deno.readTextFile(join(homeDir, "runtime.json")),
      );
      assert.equal(pid, child.pid);
      const baseUrl = `http://127.0.0.1:${port}`;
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

async function closeBrowserViaDevTools(devTools) {
  try {
    const response = await fetch(`${devTools}/json/version`, {
      signal: AbortSignal.timeout(2000),
    });
    const { webSocketDebuggerUrl } = await response.json();
    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        ws.close();
        resolve();
      }, 5000);
      ws.onopen = () =>
        ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
      ws.onclose = ws.onerror = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  } catch {
    // Fall back to killing the process.
  }
}

// Prints the main-thread stacks of a stalled Chrome, for hangs that only
// happen on a CI runner. macOS only: it ships the `sample` tool.
async function printChromeStacks(pid) {
  if (Deno.build.os !== "darwin") return;
  const script = `for p in ${pid} $(pgrep -P ${pid}); do
    ps -o pid=,command= -p "$p" | cut -c1-200
    sample "$p" 1 2>/dev/null | grep -A60 "^Call graph" | cut -c1-200
  done`;
  const { stdout } = await new Deno.Command("/bin/bash", {
    args: ["-c", script],
    signal: AbortSignal.timeout(20_000),
  }).output();
  console.warn(new TextDecoder().decode(stdout));
}

async function launchHeadlessChrome(
  chromePath,
  profileDir,
  { homeDir = profileDir, extension } = {},
) {
  const args = [
    "--headless=new",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-background-networking",
    "--disable-sync",
    "--use-mock-keychain",
    "--ignore-certificate-errors",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    ...(extension ? [`--load-extension=${extension}`] : []),
    "about:blank",
  ];
  // Windows resolves Downloads from the user's known folder, not HOME, so
  // pin downloads inside the throwaway profile.
  const prefsPath = join(profileDir, "Default", "Preferences");
  const hasPrefs = await Deno.stat(prefsPath).then(() => true, () => false);
  if (!hasPrefs) {
    await Deno.mkdir(join(profileDir, "Default"), { recursive: true });
    await Deno.writeTextFile(
      prefsPath,
      JSON.stringify({
        download: {
          default_directory: join(profileDir, "Downloads"),
          prompt_for_download: false,
        },
      }),
    );
  }
  const cmd = programCommand(chromePath, args, {
    env: isolatedEnv(homeDir),
    stdin: "null",
    stdout: "null",
    stderr: "null",
  });
  const child = cmd.spawn();
  let devTools = null;
  for (let i = 0; i < 60; i++) {
    try {
      const [port] =
        (await Deno.readTextFile(join(profileDir, "DevToolsActivePort"))).split(
          "\n",
        );
      devTools = `http://127.0.0.1:${port}`;
      break;
    } catch {
      // Wait for DevTools endpoint.
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!devTools) {
    child.kill("SIGKILL");
    await child.status.catch(() => {});
    throw new Error("Headless Chrome DevTools endpoint did not come up.");
  }

  const sockets = [];
  const targets = async () => {
    const response = await fetch(`${devTools}/json/list`, {
      signal: AbortSignal.timeout(4000),
    });
    assert(response.ok, "Chromium could not list DevTools targets.");
    return await response.json();
  };
  const connect = async (target) => {
    assert(
      target?.webSocketDebuggerUrl,
      "Chromium did not expose the expected target.",
    );
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    sockets.push(ws);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out connecting to DevTools.")),
        5000,
      );
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("DevTools WebSocket failed to connect."));
      };
    });

    let nextId = 1;
    const inflight = new Map();
    ws.onclose = () => {
      for (const { reject } of inflight.values()) {
        reject(new Error("DevTools target closed."));
      }
      inflight.clear();
    };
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
        // Names the command, so a slow runner's log shows which step waited.
        const command = `${method} ${params.expression ?? ""}`
          .replace(/\s+/g, " ").trim().slice(0, 300);
        const startedAt = Date.now();
        const timeout = setTimeout(() => {
          inflight.delete(id);
          const error = new Error(`DevTools timed out on ${command}`);
          printChromeStacks(child.pid).catch(console.warn)
            .finally(() => reject(error));
        }, DEVTOOLS_TIMEOUT_MS);
        inflight.set(id, {
          resolve(value) {
            clearTimeout(timeout);
            const elapsed = Date.now() - startedAt;
            if (elapsed >= DEVTOOLS_SLOW_MS) {
              console.warn(`DevTools took ${elapsed} ms on ${command}`);
            }
            resolve(value);
          },
          reject(error) {
            clearTimeout(timeout);
            reject(error);
          },
        });
        ws.send(JSON.stringify({ id, method, params }));
      });

    await send("Page.enable");
    await send("Runtime.enable");

    const evaluate = async (expression, { userGesture = false } = {}) => {
      const res = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture,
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
      let navigation;
      for (let attempt = 1;; attempt++) {
        navigation = await send("Page.navigate", { url });
        // A freshly launched Chromium can abort the first navigation while
        // its initial tab settles; retry only that case.
        if (navigation.errorText !== "net::ERR_ABORTED" || attempt === 3) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      const { loaderId, errorText } = navigation;
      if (errorText) {
        throw new Error(`Navigation to ${url} failed: ${errorText}`);
      }
      if (loaderId) {
        const deadline = Date.now() + 8000;
        for (;;) {
          const { frameTree } = await send("Page.getFrameTree");
          if (frameTree.frame.loaderId === loaderId) break;
          if (Date.now() >= deadline) {
            throw new Error(`Navigation timed out: ${url}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 80));
        }
      }
      const expected = new URL(url);
      await waitFor(
        `location.protocol === ${JSON.stringify(expected.protocol)} &&
         location.host === ${JSON.stringify(expected.host)} &&
         document.readyState === "complete"`,
        8000,
      );
    };
    return {
      goto,
      evaluate,
      waitFor,
      addInitScript(source) {
        return send("Page.addScriptToEvaluateOnNewDocument", { source });
      },
      /** Makes focus and blur events fire as in a front window. */
      emulateFocus() {
        return send("Emulation.setFocusEmulationEnabled", { enabled: true });
      },
    };
  };
  const close = async () => {
    for (const ws of sockets) ws.close();
    // Close Chromium cleanly so helper processes release the profile.
    await closeBrowserViaDevTools(devTools);
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore exit error.
    }
    await child.status.catch(() => {});
  };
  try {
    const initial = (await targets()).find((target) =>
      target.type === "page" && target.url === "about:blank"
    );
    const page = await connect(initial);
    return {
      ...page,
      targets,
      connect,
      async newTab(url) {
        const response = await fetch(
          `${devTools}/json/new?${encodeURIComponent(url)}`,
          { method: "PUT" },
        );
        assert(response.ok, "Chromium could not create a DevTools target.");
        return await connect(await response.json());
      },
      async activate(url) {
        const target = (await targets()).find((candidate) =>
          candidate.url === url
        );
        assert(target, `Could not activate ${url}.`);
        const response = await fetch(`${devTools}/json/activate/${target.id}`);
        assert(response.ok);
        await response.body?.cancel();
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function fixture(stack, withApp = false) {
  const homeDir = await Deno.makeTempDir({ prefix: "tablibrary-e2e-" });
  stack.defer(() => removeTempDir(homeDir));
  const profileDir = join(homeDir, "chromium");
  await Deno.mkdir(profileDir);
  const mockServers = await startMockLoginServers();
  stack.defer(() => mockServers.close());
  const appServer = withApp ? await startTempTablibraryServer(homeDir) : null;
  if (appServer) stack.defer(() => appServer.close());
  const chromePath = await findChromiumBinary();
  return { homeDir, profileDir, mockServers, appServer, chromePath };
}

Deno.test("E2E (Chromium): dashboard Notes & Logins persistence", async () => {
  await using stack = new AsyncDisposableStack();
  const { homeDir, profileDir, mockServers, appServer, chromePath } =
    await fixture(stack, true);
  const browser = await launchHeadlessChrome(chromePath, profileDir, {
    homeDir,
  });
  stack.defer(() => browser.close());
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
  assert.deepEqual(
    await browser.evaluate(`(() => {
      const row = document.querySelector(".row");
      const tip = (sel) => row.querySelector(sel)?.dataset.tip;
      const text = (sel) => row.querySelector(sel)?.textContent.trim();
      return {
        twoRows: row.querySelector(".body > .title-line + .meta") !== null,
        noRowAge: row.querySelector(".age") === null,
        url: tip(".meta > .page-url"),
        pageBesideMenu: row.querySelector(".row-actions > .row-page-btn + .row-menu-btn") !== null,
        page: tip(".row-page-btn"),
        pageText: text(".row-page-btn"),
        note: tip(".row-chips .note-ind"),
        noteText: text(".row-chips .note-ind"),
        menu: tip(".row-menu-btn"),
        menuText: text(".row-menu-btn"),
        cardMenuVertical: document.querySelector(".card-menu-btn .more-v-svg") !== null,
        vaultBtnHidden: document.getElementById("vault-lock-btn").hidden,
      };
    })()`),
    {
      twoRows: true,
      noRowAge: true,
      url: `${mockServers.httpsOrigin}/login`,
      pageBesideMenu: true,
      page: `Page details · ${MOD_KEY}I`,
      pageText: "",
      note: "Note",
      noteText: "",
      menu: `Page actions · ${MOD_KEY}K`,
      menuText: "",
      cardMenuVertical: true,
      vaultBtnHidden: true,
    },
  );
  // Search popup stays closed on focus/blur, opens on click with tabs & quick filters,
  // stays open after selection, and closes on Esc.
  assert.deepEqual(
    await browser.evaluate(`(() => {
      const q = document.getElementById("q");
      q.focus();
      const hiddenAfterFocus = document.getElementById("suggest").hidden;
      q.blur();
      const hiddenAfterBlur = document.getElementById("suggest").hidden;
      q.click();
      const noLibFilterBtn = document.getElementById("lib-filter") === null;
      const openAfterClick = !document.getElementById("suggest").hidden;
      const noFooter = document.querySelector("#suggest .suggest-footer") === null;
      const tabTips = [...document.querySelectorAll("#suggest .suggest-tab")].map((t) => t.dataset.tip);
      const noteChip = [...document.querySelectorAll("#suggest .chip-btn")].find((b) =>
        b.textContent.includes("Notes")
      );
      noteChip.click();
      const staysOpenAfterFilter = !document.getElementById("suggest").hidden;
      const libTab = [...document.querySelectorAll("#suggest .suggest-tab")].find((t) =>
        t.textContent === "Libraries"
      );
      libTab.click();
      const staysOpenOnLibTab = !document.getElementById("suggest").hidden;
      const cmdTab = [...document.querySelectorAll("#suggest .suggest-tab")].find((t) =>
        t.textContent === "Commands"
      );
      cmdTab.click();
      const cmdTitles = [...document.querySelectorAll("#suggest .cmd-title")].map((t) => t.textContent);
      const hasNewLibraryCmd = cmdTitles.includes("New library…");
      const hasSwitchToLibraryCmd = cmdTitles.some((t) => t.startsWith("Switch to "));
      const hasOpenVaultCmd = cmdTitles.some((t) => t.includes("Open Local Vault"));
      const noVaultManagerDialog = document.getElementById("vault-manager-dialog") === null;
      return {
        hiddenAfterFocus,
        hiddenAfterBlur,
        noLibFilterBtn,
        openAfterClick,
        noFooter,
        tabTips,
        staysOpenAfterFilter,
        staysOpenOnLibTab,
        hasNewLibraryCmd,
        hasSwitchToLibraryCmd,
        hasOpenVaultCmd,
        noVaultManagerDialog,
      };
    })()`),
    {
      hiddenAfterFocus: true,
      hiddenAfterBlur: true,
      noLibFilterBtn: true,
      openAfterClick: true,
      noFooter: true,
      tabTips: [
        `Libraries · ${MOD_KEY};`,
        `Search & Filters · ${MOD_KEY}/`,
        `Commands · ${MOD_KEY}>`,
      ],
      staysOpenAfterFilter: true,
      staysOpenOnLibTab: true,
      hasNewLibraryCmd: true,
      hasSwitchToLibraryCmd: false,
      hasOpenVaultCmd: false,
      noVaultManagerDialog: true,
    },
  );
  await browser.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Escape", bubbles: true, cancelable: true,
  }))`);
  await browser.waitFor('document.getElementById("suggest").hidden');
  // ⌘; opens the Libraries tab directly inside the search popup.
  await browser.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", {
    key: ";", metaKey: true, bubbles: true, cancelable: true,
  }))`);
  await browser.waitFor(
    '!document.getElementById("suggest").hidden && document.querySelector("#suggest .suggest-tab[aria-selected=\\"true\\"]")?.textContent === "Libraries"',
  );
  await browser.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Escape", bubbles: true, cancelable: true,
  }))`);
  await browser.waitFor('document.getElementById("suggest").hidden');
  await browser.evaluate('document.getElementById("clear-search").click()');

  await browser.evaluate(`(() => {
    document.querySelector(".row-menu-btn").dispatchEvent(
      new PointerEvent("pointerenter", { pointerType: "mouse" }),
    );
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(
    await browser.evaluate('document.getElementById("ctx-menu").hidden'),
    true,
  );

  await browser.evaluate(`(() => {
    const search = document.getElementById("q");
    search.focus();
    search.dispatchEvent(new KeyboardEvent("keydown", {
      key: "k", metaKey: true, bubbles: true, cancelable: true,
    }));
  })()`);
  await browser.waitFor('!document.getElementById("ctx-menu").hidden');
  assert.equal(
    await browser.evaluate(
      "document.querySelector('#ctx-menu [data-act=\"page\"]') === null",
    ),
    true,
  );
  await browser.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Escape", bubbles: true, cancelable: true,
  }))`);
  await browser.waitFor('document.getElementById("ctx-menu").hidden');

  await browser.evaluate(`(() => {
    const search = document.getElementById("q");
    search.focus();
    search.dispatchEvent(new KeyboardEvent("keydown", {
      key: "i", metaKey: true, bubbles: true, cancelable: true,
    }));
  })()`);
  await browser.waitFor('!document.getElementById("notes-backdrop").hidden');
  assert.deepEqual(
    await browser.evaluate(`({
      savedPill: document.querySelector("#notes-meta-pills .notes-saved-pill")?.textContent.startsWith("Saved "),
      tabIcons: [...document.querySelectorAll("#notes-drawer .details-tab")].map((t) => t.querySelector(".details-tab-icon") !== null),
    })`),
    {
      savedPill: true,
      tabIcons: [true, true, true, true],
    },
  );
  await browser.evaluate('document.getElementById("notes-close-btn").click()');
  await browser.waitFor('document.getElementById("notes-backdrop").hidden');
  await browser.evaluate('document.querySelector(".row .body").click()');
  await browser.waitFor('!document.getElementById("notes-backdrop").hidden');
  // Clicking outside the pane keeps it open; Esc closes it.
  await browser.evaluate('document.getElementById("notes-backdrop").click()');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(
    await browser.evaluate('document.getElementById("notes-backdrop").hidden'),
    false,
  );
  await browser.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Escape", bubbles: true, cancelable: true,
  }))`);
  await browser.waitFor('document.getElementById("notes-backdrop").hidden');
  assert.equal(
    await browser.evaluate(
      'typeof chrome?.runtime?.sendMessage === "function"',
    ),
    false,
  );
  await browser.evaluate('document.querySelector(".row a.title").click()', {
    userGesture: true,
  });
  const loginUrl = `${mockServers.httpsOrigin}/login`;
  const matchingTabs = async () =>
    (await browser.targets()).filter(
      (target) => target.type === "page" && target.url === loginUrl,
    );
  const openDeadline = Date.now() + 6000;
  while (!(await matchingTabs()).length && Date.now() < openDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  assert.equal((await matchingTabs()).length, 1);
  await browser.evaluate('document.querySelector(".note-ind").click()');
  await browser.waitFor('!document.getElementById("notes-backdrop").hidden');

  // Verify Read-first default, Outline, zero XSS execution, blocked remote image, and no secure editor inside Notes.
  const noteCheck = await browser.evaluate(`({
      editorHidden: document.getElementById("notes-editor").hidden,
      outlineChips: document.querySelectorAll(".notes-outline-chip").length,
      xssRan: Boolean(window.__xssRan),
      renderedImgs: document.querySelectorAll("#notes-preview img").length,
      secureInNotes: document.querySelector("#notes-panel-body #secure-editor") !== null,
    })`);
  assert.deepEqual(noteCheck, {
    editorHidden: true,
    outlineChips: 3,
    xssRan: false,
    renderedImgs: 0,
    secureInNotes: false,
  });

  // Icon-only controls use the app tooltip, including inside modal dialogs.
  await browser.evaluate('document.getElementById("notes-expand-btn").click()');
  assert.deepEqual(
    await browser.evaluate(`({
        copy: document.getElementById("notes-copy-md").dataset.tip,
        exportMd: document.getElementById("notes-export-md").dataset.tip,
        expand: document.getElementById("notes-expand-btn").dataset.tip,
        untipped: [...document.querySelectorAll(".app-pw-icon, .dialog-close")]
          .filter((b) => !b.dataset.tip).map((b) => b.id || b.className),
      })`),
    {
      copy: "Copy Markdown",
      exportMd: "Download as .md",
      expand: "Compact",
      untipped: [],
    },
  );
  await browser.evaluate('document.getElementById("notes-expand-btn").click()');

  // Toggle second task checkbox directly in Read view and wait for coalesced autosave.
  await browser.evaluate(`(() => {
      const cb = document.querySelectorAll('#notes-preview input[type="checkbox"]')[1];
      cb.click();
    })()`);
  await browser.waitFor(
    'document.getElementById("notes-save-state").textContent.includes("Saved") && document.getElementById("notes-snapshot-pill").textContent.includes("1 snapshot")',
    5000,
  );

  await browser.evaluate(`(() => {
      const fetch = globalThis.fetch;
      globalThis.fetch = (url, options) => {
        if (options?.method === "PATCH") {
          globalThis.fetch = fetch;
          return Promise.resolve(new Response(JSON.stringify({ error: "Synthetic note write failure" }), {
            status: 503, headers: { "Content-Type": "application/json" },
          }));
        }
        return fetch(url, options);
      };
      document.getElementById("notes-mode-edit").click();
      const editor = document.getElementById("notes-editor");
      editor.value += "\\nDraft retained.";
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("notes-close-btn").click();
    })()`);
  await browser.waitFor(
    'document.getElementById("notes-error").textContent.includes("Synthetic note write failure")',
  );
  assert.equal(
    await browser.evaluate('document.getElementById("notes-backdrop").hidden'),
    false,
  );
  assert.match(
    await browser.evaluate('document.getElementById("notes-editor").value'),
    /Draft retained/,
  );

  await browser.evaluate(`(() => {
    const fetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      if (options?.method === "PATCH") {
        globalThis.fetch = fetch;
        await new Promise((resolve) => { globalThis.releasePlainSave = resolve; });
      }
      return fetch(url, options);
    };
    document.getElementById("notes-close-btn").click();
  })()`);
  await browser.waitFor('typeof globalThis.releasePlainSave === "function"');
  assert.equal(
    await browser.evaluate('document.getElementById("notes-backdrop").hidden'),
    false,
  );
  await browser.evaluate(`(() => {
    const editor = document.getElementById("notes-editor");
    editor.value += "\\nEdited during close.";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    globalThis.releasePlainSave();
  })()`);
  await browser.waitFor('document.getElementById("notes-backdrop").hidden');

  // note: searches plaintext notes and shows a highlighted snippet that opens the Notes tab.
  await browser.evaluate(`(() => {
      const q = document.getElementById("q");
      q.value = "note:healthy";
      q.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
  await browser.waitFor(
    'document.querySelector(".note-hit mark")?.textContent === "healthy"',
  );
  assert.equal(
    await browser.evaluate('document.getElementById("topbar-vault-btn")'),
    null,
  );
  await browser.evaluate('document.querySelector(".note-hit").click()');
  await browser.waitFor(
    '!document.getElementById("notes-backdrop").hidden && document.getElementById("page-tab-notes").getAttribute("aria-selected") === "true"',
  );
  await browser.evaluate(`(() => {
      const q = document.getElementById("q");
      q.value = "";
      q.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);

  // Switch to Logins tab, open Vault & Logins settings dialog via Commands popup, toggle to Existing Manager (KeePassXC), and link an HTTPS login.
  await browser.evaluate(`(() => {
      document.getElementById("page-tab-logins").click();
      document.getElementById("vault-settings-dialog").showModal();
      document.getElementById("cred-provider-external").click();
      document.getElementById("vault-settings-dialog").close();
    })()`);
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

  const libraryUrl = `${appServer.baseUrl}/api/library`;
  const { data, version, token } = await fetch(libraryUrl).then((res) =>
    res.json()
  );
  assert.match(
    data.tabs[0].notesMarkdown,
    /Draft retained\.\nEdited during close\./,
  );
  data.tabs[0].openTarget = {
    browserId: "chrome",
    profileId: "Missing fixture profile",
  };
  const saveFixture = await fetch(libraryUrl, {
    method: "PUT",
    headers: { "X-Library-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify({ data, version, skipSnapshot: true }),
  });
  assert.equal(saveFixture.status, 200, await saveFixture.text());
  await browser.addInitScript(`(() => {
    const fetch = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      if (url === "/api/browsers") {
        return Promise.resolve(Response.json({
          browsers: [{ id: "chrome", name: "Google Chrome", profiles: [{ id: "Fixture", name: "Fixture" }] }],
        }));
      }
      return fetch(url, options);
    };
  })()`);

  // Reload dashboard and confirm BOTH the checked checkbox AND linked Login badge persisted.
  await browser.goto(`${appServer.baseUrl}/`);
  await browser.waitFor(
    'document.querySelector(".note-ind") !== null && document.querySelector(".login-ind") !== null',
  );
  assert.deepEqual(
    await browser.evaluate(`(() => {
      const login = document.querySelector(".row-chips .login-ind");
      return { tip: login.dataset.tip, text: login.textContent.trim() };
    })()`),
    { tip: "Login", text: "" },
  );
  // The Page details icon sits directly left of the row menu (not duplicated inside it).
  await browser.evaluate('document.querySelector(".row-menu-btn").click()');
  await browser.waitFor('!document.getElementById("ctx-menu").hidden');
  const paneEntry = await browser.evaluate(`({
      rowPaneButtons: document.querySelectorAll(".row-actions > .row-page-btn").length,
      menuPageAct: document.querySelectorAll('#ctx-menu [data-act="page"]').length,
      legacyActs: document.querySelectorAll('[data-act="notes"], [data-act="logins"], [data-act="edit"]').length,
      tabOrder: [...document.querySelectorAll("#notes-drawer .details-tab")].map((t) => t.id),
    })`);
  assert.deepEqual(paneEntry, {
    rowPaneButtons: 1,
    menuPageAct: 0,
    legacyActs: 0,
    tabOrder: [
      "page-tab-logins",
      "page-tab-notes",
      "page-tab-secure",
      "page-tab-edit",
    ],
  });
  await browser.evaluate('document.querySelector(".row-page-btn").click()');
  await browser.waitFor(
    '!document.getElementById("notes-backdrop").hidden && document.getElementById("page-tab-logins").getAttribute("aria-selected") === "true"',
  );
  await browser.evaluate('document.getElementById("notes-close-btn").click()');
  await browser.waitFor('document.getElementById("notes-backdrop").hidden');
  await browser.evaluate('document.querySelector(".note-ind").click()');
  await browser.waitFor('!document.getElementById("notes-backdrop").hidden');
  const persistedChecked = await browser.evaluate(
    "document.querySelectorAll('#notes-preview input[type=\"checkbox\"]')[1].checked",
  );
  assert.equal(persistedChecked, true);

  // Switch back to Built-in Local Vault and verify full in-app Vault init + Secure notes tab + Reveal + Lock.
  await browser.evaluate(`(() => {
      document.getElementById("page-tab-logins").click();
      document.getElementById("vault-settings-dialog").showModal();
      document.getElementById("cred-provider-builtin").click();
      document.getElementById("vault-settings-dialog").close();
    })()`);
  await browser.waitFor(
    '!document.getElementById("logins-builtin-view").hidden',
  );
  await browser.waitFor(
    '!document.getElementById("logins-profile-warn").hidden',
  );
  assert.deepEqual(
    await browser.evaluate(`({
      noProfileStrip: document.getElementById("logins-profile-strip") === null,
      addText: document.getElementById("logins-add-btn")?.textContent.trim(),
      expandNextToClose: document.querySelector(".notes-head-actions > #notes-expand-btn + #notes-close-btn") !== null,
      profileLabel: document.querySelector("#pane-page-open-target-wrap > span")?.textContent,
    })`),
    {
      noProfileStrip: true,
      addText: "Add login",
      expandNextToClose: true,
      profileLabel: "Browser profile",
    },
  );
  await browser.evaluate('document.getElementById("logins-add-btn").click()');
  await browser.waitFor('document.getElementById("vault-unlock-dialog").open');
  assert.equal(
    await browser.evaluate(
      'document.getElementById("vu-title").textContent',
    ),
    "Create Local Vault",
  );
  await browser.evaluate(
    'document.querySelector("#vault-unlock-dialog [data-close]").click()',
  );
  await browser.evaluate('document.getElementById("page-tab-secure").click()');
  await browser.waitFor('!document.getElementById("secure-panel-body").hidden');
  assert.equal(
    await browser.evaluate(
      'document.getElementById("secure-cover-btn").textContent',
    ),
    "Add secure note",
  );
  await browser.evaluate('document.getElementById("secure-cover-btn").click()');
  await browser.waitFor('document.getElementById("vault-unlock-dialog").open');
  // Init mode shows only the init form, and vault dialogs keep the standard panel inset.
  const unlockVis = await browser.evaluate(`(() => ({
      unlockHidden: getComputedStyle(document.getElementById("vu-unlock-form")).display === "none",
      initVisible: getComputedStyle(document.getElementById("vu-init-form")).display !== "none",
      totpHidden: getComputedStyle(document.getElementById("vu-totp-wrap")).display === "none",
      recoveryHidden: getComputedStyle(document.getElementById("vu-recovery-wrap")).display === "none",
      panelInset: getComputedStyle(document.querySelector("#vault-unlock-dialog > .dialog-panel")).paddingTop,
    }))()`);
  assert.deepEqual(unlockVis, {
    unlockHidden: true,
    initVisible: true,
    totpHidden: true,
    recoveryHidden: true,
    panelInset: "20px",
  });
  await browser.evaluate(`(() => {
      document.getElementById("vu-init-pass").value = "e2e-inapp-pass-2026";
      document.getElementById("vu-init-confirm").value = "e2e-inapp-pass-2026";
      document.querySelector('#vu-init-form button[type="submit"]').click();
    })()`);
  await browser.waitFor(
    '!document.getElementById("vu-recovery-created").hidden',
    10000,
  );
  await browser.evaluate('document.getElementById("vu-recovery-done").click()');
  // Top-right vault button reflects unlocked state with simple "Vault lock" tooltip.
  assert.deepEqual(
    await browser.evaluate(`(() => {
      const btn = document.getElementById("vault-lock-btn");
      return {
        hidden: btn.hidden,
        unlocked: btn.classList.contains("is-unlocked"),
        tip: btn.dataset.tip,
      };
    })()`),
    {
      hidden: false,
      unlocked: true,
      tip: `Vault lock · ${MOD_KEY}⇧L`,
    },
  );
  // Secure notes edit in the tab: no entry dialog, encrypted autosave, Read/Edit/Split.
  await browser.waitFor(
    '!document.getElementById("secure-workspace").hidden && !document.getElementById("secure-editor").hidden',
  );
  await browser.evaluate(`(() => {
      const fetch = globalThis.fetch;
      let holdFirstCreate = true;
      globalThis.fetch = async (url, options) => {
        if (holdFirstCreate && url === "/api/vault/entries/upsert") {
          holdFirstCreate = false;
          await new Promise((resolve) => { globalThis.releaseInitialNote = resolve; });
        }
        const response = await fetch(url, options);
        if (url === "/api/vault/entries/list" && response.ok) {
          const { entries } = await response.clone().json();
          globalThis.secureNoteCount = entries.filter((entry) => entry.kind === "sensitive-note").length;
        }
        return response;
      };
      const editor = document.getElementById("secure-editor");
      editor.value = "Initial in-flight draft";
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      editor.dispatchEvent(new Event("blur"));
    })()`);
  await browser.waitFor('typeof globalThis.releaseInitialNote === "function"');
  await browser.evaluate(`(() => {
      const editor = document.getElementById("secure-editor");
      editor.value = "## Recovery\\nE2E-RECOVERY-CODE-7741";
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      editor.dispatchEvent(new Event("blur"));
      globalThis.releaseInitialNote();
    })()`);
  await browser.waitFor(
    'document.getElementById("secure-state").textContent === "Encrypted · Saved" && !document.getElementById("secure-toggle").hidden && !document.getElementById("page-tab-secure-dot").hidden',
    10000,
  );
  assert.equal(await browser.evaluate("globalThis.secureNoteCount"), 1);
  await browser.evaluate('document.getElementById("secure-mode-read").click()');
  assert.deepEqual(
    await browser.evaluate(`({
        editorHidden: document.getElementById("secure-editor").hidden,
        heading: document.querySelector("#secure-preview h2")?.textContent,
        mdToolbarHidden: document.getElementById("secure-md-toolbar").hidden,
      })`),
    { editorHidden: true, heading: "Recovery", mdToolbarHidden: true },
  );
  await browser.evaluate(`(() => {
      document.getElementById("secure-mode-edit").click();
      const editor = document.getElementById("secure-editor");
      editor.setSelectionRange(editor.value.length, editor.value.length);
      document.querySelector('#secure-md-toolbar [data-md="task"]').click();
    })()`);
  assert.match(
    await browser.evaluate('document.getElementById("secure-editor").value'),
    /- \[ \] /,
  );
  assert.equal(
    await browser.evaluate(
      'document.getElementById("vault-entry-dialog").open',
    ),
    false,
  );
  // Add-login dialog footer matches other dialogs: Cancel/Save right, no Delete when adding.
  await browser.evaluate(`(() => {
      document.getElementById("page-tab-logins").click();
      document.getElementById("logins-add-btn").click();
    })()`);
  await browser.waitFor('document.getElementById("vault-entry-dialog").open');
  assert.deepEqual(
    await browser.evaluate(`(() => {
        const footer = document.getElementById("ve-delete-btn").parentElement;
        return {
          split: footer.classList.contains("dialog-actions-split"),
          deleteHidden: document.getElementById("ve-delete-btn").hidden,
          right: [...footer.querySelector(".dialog-actions-right").children].map((b) => b.textContent),
        };
      })()`),
    { split: true, deleteHidden: true, right: ["Cancel", "Save"] },
  );
  await browser.evaluate(`(() => {
    document.getElementById("ve-user").value = "synthetic.fixture";
    document.getElementById("ve-pass").value = "synthetic-password";
    document.querySelector('#ve-form button[type="submit"]').click();
  })()`);
  await browser.waitFor(
    '!document.getElementById("vault-entry-dialog").open && document.querySelector("#logins-builtin-view .external-link-card") !== null',
  );
  assert.deepEqual(
    await browser.evaluate(`(() => {
      const card = document.querySelector("#logins-builtin-view .external-link-card");
      return {
        hasAvatar: card.querySelector(".login-avatar") !== null,
        hasTitleButton: card.querySelector(".login-card-title-btn") !== null,
        title: card.querySelector(".login-card-title-text")?.textContent,
        pills: [...card.querySelectorAll(".notes-meta-pill")].map((p) => p.textContent),
        sub: card.querySelector(".login-card-sub")?.textContent ?? null,
        actions: [...card.querySelectorAll(".login-card-actions button")].map((b) => b.dataset.tip),
      };
    })()`),
    {
      hasAvatar: false,
      hasTitleButton: false,
      title: "synthetic.fixture",
      pills: [],
      sub: null,
      actions: [
        "Copy username",
        "Copy password",
        "Edit login",
        "Unlink from page",
      ],
    },
  );
  // A replaced password stays in the editor's history and can be used again.
  const loginCard = "#logins-builtin-view .external-link-card";
  const openLoginEditor = async () => {
    await browser.evaluate(
      `document.querySelector('${loginCard} [data-tip="Edit login"]').click()`,
    );
    await browser.waitFor('document.getElementById("vault-entry-dialog").open');
  };
  const saveLogin = async () => {
    await browser.evaluate('document.getElementById("ve-submit").click()');
    await browser.waitFor(
      '!document.getElementById("vault-entry-dialog").open',
    );
  };
  await openLoginEditor();
  assert.equal(
    await browser.evaluate('document.getElementById("ve-history").hidden'),
    true,
  );
  await browser.evaluate(
    'document.getElementById("ve-pass").value = "synthetic-replacement"',
  );
  await saveLogin();
  await openLoginEditor();
  assert.equal(
    await browser.evaluate(
      'document.getElementById("ve-history-toggle").textContent',
    ),
    "Previous passwords (1)",
  );
  await browser.evaluate(
    'document.getElementById("ve-history-toggle").click()',
  );
  await browser.waitFor('!document.getElementById("ve-history-list").hidden');
  assert.deepEqual(
    await browser.evaluate(`(() => {
      const row = document.querySelector("#ve-history-list li");
      const value = row.querySelector(".ve-history-value");
      const masked = value.textContent;
      row.querySelector('[data-tip="Show previous password"]').click();
      const shown = value.textContent;
      [...row.querySelectorAll("button")].find((b) => b.textContent === "Use").click();
      return { masked, shown, filled: document.getElementById("ve-pass").value };
    })()`),
    {
      masked: "••••••••••",
      shown: "synthetic-password",
      filled: "synthetic-password",
    },
  );
  await saveLogin();
  assert.equal(
    await browser.evaluate(
      'document.getElementById("ve-history-list").childElementCount',
    ),
    0,
  );
  // Editing a login keeps it the page's preferred one.
  assert.equal(
    await browser.evaluate(`(async () => {
      const { vaultUiState } = await import("/ui/vault-ui.js");
      return vaultUiState.entries.find((e) => e.username === "synthetic.fixture")
        .preferredPageIds.length;
    })()`),
    1,
  );
  // A deleted login comes back with its page link, from the toast or the
  // recently deleted list.
  const deleteLogin = async () => {
    await openLoginEditor();
    await browser.evaluate(`(() => {
      const button = document.getElementById("ve-delete-btn");
      button.click();
      button.click();
    })()`);
    await browser.waitFor(
      `!document.getElementById("vault-entry-dialog").open && !document.querySelector("${loginCard}")`,
    );
  };
  await deleteLogin();
  await browser.waitFor(
    'document.querySelector("#toast .toast-action")?.textContent === "Undo"',
  );
  await browser.evaluate(
    'document.querySelector("#toast .toast-action").click()',
  );
  await browser.waitFor(`!!document.querySelector("${loginCard}")`);
  await deleteLogin();
  await browser.evaluate(
    'document.getElementById("vault-deleted-open").click()',
  );
  await browser.waitFor('document.getElementById("vault-deleted-dialog").open');
  assert.match(
    await browser.evaluate('document.getElementById("vd-list").textContent'),
    /^synthetic\.fixture.*30 days left/,
  );
  await browser.evaluate(`(() => {
    [...document.querySelectorAll("#vd-list button")]
      .find((b) => b.textContent === "Restore").click();
  })()`);
  await browser.waitFor(
    `!document.getElementById("vd-empty").hidden && !!document.querySelector("${loginCard}")`,
  );
  await browser.evaluate(
    'document.getElementById("vault-deleted-dialog").close()',
  );
  await browser.evaluate('document.getElementById("vault-backup-btn").click()');
  await browser.waitFor(
    'document.getElementById("vault-status-backup").matches(".is-ok") && /^Last backed up: Today/.test(document.getElementById("vault-status-backup").textContent)',
  );
  assert.match(
    await browser.evaluate(
      'document.getElementById("vault-backup-note").textContent',
    ),
    / 1 copy in .*backups$/,
  );
  // The agent sign-in log lists who asked, for what, and how it ended.
  const startedEpoch = Math.floor(Date.now() / 1000) - 600;
  const logged = (fields) => ({
    agent: "Claude",
    pageTitle: "Acme portal",
    entryId: "entry-1",
    entryLabel: "Work",
    origin: "https://login.acme.example",
    startedEpoch,
    expiresEpoch: startedEpoch + 120,
    ...fields,
  });
  await Deno.writeTextFile(
    join(homeDir, "agent-sign-in-log.json"),
    JSON.stringify([
      logged({ id: "a1", status: "signed-in", filled: true }),
      logged({ id: "a2", status: "approved", filled: true }),
      logged({
        id: "a3",
        status: "failed",
        filled: false,
        reason: "Approval was cancelled.",
      }),
    ]),
  );
  await browser.evaluate(
    'document.getElementById("vault-agent-log-open").click()',
  );
  await browser.waitFor('document.getElementById("agent-log-dialog").open');
  assert.deepEqual(
    await browser.evaluate(`[...document.querySelectorAll("#al-list li")]
      .map((row) => row.querySelector(".notes-meta-pill").textContent)`),
    ["Not signed in", "Filled, result unknown", "Signed in"],
  );
  assert.match(
    await browser.evaluate('document.getElementById("al-list").textContent'),
    /Claude · Login: Work · login\.acme\.example.*Approval was cancelled\./,
  );
  await browser.evaluate(
    'document.getElementById("agent-log-dialog").close()',
  );
  // Selects that drop the native arrow must still show one.
  assert.equal(
    await browser.evaluate(`[...document.querySelectorAll("select")]
      .filter((select) => {
        const style = getComputedStyle(select);
        return style.appearance === "none" && style.backgroundImage === "none";
      })
      .map((select) => select.id).join()`),
    "",
  );
  // API tokens are added from the same dialog and listed with the page's logins.
  await browser.evaluate(`(() => {
      document.getElementById("logins-add-btn").click();
      document.querySelector('[data-ve-kind="api-token"]').click();
    })()`);
  await browser.waitFor('document.getElementById("vault-entry-dialog").open');
  assert.deepEqual(
    await browser.evaluate(`({
        title: document.getElementById("ve-title").textContent,
        password: document.getElementById("ve-pass-wrap").hidden,
        token: document.getElementById("ve-token-wrap").hidden,
        totp: document.getElementById("ve-totp-wrap").hidden,
        user: document.getElementById("ve-user-label").textContent,
        labelOpen: !document.getElementById("ve-adv-box").hidden,
      })`),
    {
      title: "New API token",
      password: true,
      token: false,
      totp: true,
      user: "Account (optional)",
      labelOpen: true,
    },
  );
  await browser.evaluate(`(() => {
    document.getElementById("ve-label").value = "CI token";
    document.getElementById("ve-token").value = "  synthetic-api-token  ";
    document.querySelector('#ve-form button[type="submit"]').click();
  })()`);
  await browser.waitFor(
    '!document.getElementById("vault-entry-dialog").open && document.querySelectorAll("#logins-builtin-view .external-link-card").length === 2',
  );
  assert.deepEqual(
    await browser.evaluate(`(() => {
      const card = [...document.querySelectorAll("#logins-builtin-view .external-link-card")]
        .find((c) => c.textContent.includes("CI token"));
      return {
        title: card.querySelector(".login-card-title-text")?.textContent,
        pills: [...card.querySelectorAll(".notes-meta-pill")].map((p) => p.textContent),
        actions: [...card.querySelectorAll(".login-card-actions button")].map((b) => b.dataset.tip),
        tabCount: document.getElementById("page-tab-logins-count").textContent,
      };
    })()`),
    {
      title: "CI token",
      pills: ["API token"],
      actions: [
        "Copy API token",
        "Copy run command",
        "Edit API token",
        "Unlink from page",
      ],
      tabCount: "2",
    },
  );
  // The bundled passkey list is served with the dashboard; the local mock
  // site gets no hint.
  assert.deepEqual(
    await browser.evaluate(`(async () => {
      const m = await import("/ui/passkeys.js");
      const sites = await m.loadPasskeySites();
      return {
        github: m.passkeySupportFor("https://github.com/login", sites)?.signIn,
        hint: document.getElementById("logins-passkey-hint").hidden,
      };
    })()`),
    { github: true, hint: true },
  );
  // The emergency kit is encrypted by the server and opens offline in a
  // browser with its own passphrase.
  await browser.evaluate(`(() => {
      const create = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        globalThis.lastDownload = blob;
        return create(blob);
      };
      document.getElementById("vault-settings-dialog").showModal();
      document.getElementById("vault-kit-open").click();
    })()`);
  await browser.waitFor('document.getElementById("vault-kit-dialog").open');
  assert.equal(
    await browser.evaluate(`(() => {
      document.getElementById("vk-passphrase").value = "too short";
      document.getElementById("vk-confirm").value = "too short";
      document.querySelector('#vault-kit-form button[type="submit"]').click();
      return document.getElementById("vk-error").textContent;
    })()`),
    "The kit passphrase must be at least 12 characters.",
  );
  await browser.evaluate(`(() => {
      document.getElementById("vk-passphrase").value = "trusted kit passphrase";
      document.getElementById("vk-confirm").value = "trusted kit passphrase";
      document.getElementById("vk-master").value = "e2e-inapp-pass-2026";
      document.querySelector('#vault-kit-form button[type="submit"]').click();
    })()`);
  await browser.waitFor('!document.getElementById("vk-done").hidden', 15000);
  const kitDone = await browser.evaluate(`(async () => ({
      text: document.getElementById("vk-done-text").textContent,
      print: !document.getElementById("vk-print").hidden,
      passphrase: document.getElementById("vk-passphrase").value,
      html: await globalThis.lastDownload.text(),
    }))()`);
  assert.match(
    kitDone.text,
    /^Saved tablibrary-emergency-kit-\d{4}-\d{2}-\d{2}\.html with 3 entries\.$/,
  );
  assert.equal(kitDone.print, true);
  assert.equal(kitDone.passphrase, "");
  assert.ok(!kitDone.html.includes("synthetic-api-token"));
  await browser.evaluate('document.getElementById("vault-kit-dialog").close()');
  const kitPath = join(homeDir, "emergency-kit.html");
  await Deno.writeTextFile(kitPath, kitDone.html);
  const kitTab = await browser.newTab(pathToFileURL(kitPath).href);
  await kitTab.waitFor('document.readyState === "complete"');
  await kitTab.evaluate(`(() => {
      document.getElementById("passphrase").value = "wrong kit passphrase";
      document.getElementById("open-btn").click();
    })()`);
  await kitTab.waitFor(
    'document.getElementById("error").textContent.includes("does not open")',
    10000,
  );
  await kitTab.evaluate(`(() => {
      document.getElementById("passphrase").value = "trusted kit passphrase";
      document.getElementById("open-btn").click();
    })()`);
  await kitTab.waitFor('!document.getElementById("opened").hidden', 10000);
  assert.deepEqual(
    await kitTab.evaluate(`(() => {
      const ci = [...document.querySelectorAll(".entry")]
        .find((card) => card.querySelector("h2").textContent === "CI token");
      const row = [...ci.querySelectorAll("dt")]
        .find((dt) => dt.textContent === "Token").nextElementSibling;
      const token = row.querySelector(".value");
      const masked = token.textContent;
      row.querySelector("button").click();
      return {
        count: document.getElementById("count").textContent,
        hasLogin: [...document.querySelectorAll(".entry .value")].some((v) => v.textContent === "synthetic.fixture"),
        masked,
        token: token.textContent,
      };
    })()`),
    {
      count: "3 entries",
      hasLogin: true,
      masked: "••••••••••",
      token: "synthetic-api-token",
    },
  );
  // The commands popup lists everyday vault commands in their own group, and
  // the rest once someone types.
  const vaultCommands = (query) =>
    browser.evaluate(`(async () => {
      const palette = await import("/ui/palette.js");
      const { $, state } = await import("/ui/state.js");
      palette.openCommandPalette();
      $("q").value = state.query = ${JSON.stringify(query)};
      palette.openSuggest({ mode: "commands" });
      const heading = [...document.querySelectorAll("#suggest h3")]
        .find((h3) => h3.textContent === "Vault");
      const titles = [
        ...(heading?.nextElementSibling.querySelectorAll(".cmd-title") ?? []),
      ].map((title) => title.textContent);
      palette.closeSuggest();
      return titles;
    })()`);
  assert.deepEqual(await vaultCommands(""), [
    "Lock Local Vault",
    "All logins",
    "Password health…",
    "Import logins from CSV…",
    "Vault & Logins settings…",
  ]);
  assert.deepEqual(await vaultCommands("export"), ["Export logins to CSV…"]);
  assert.deepEqual(await vaultCommands("backup"), ["Back up Local Vault now"]);
  assert.deepEqual(await vaultCommands("without a page"), ["All logins"]);
  assert.deepEqual(await vaultCommands("deleted"), [
    "Recently deleted vault items…",
  ]);
  // The breach check is off until turned on in Vault settings, and the health
  // dialog says so instead of sending anything.
  await browser.evaluate('document.getElementById("vault-breach-btn").click()');
  await browser.waitFor(
    'document.getElementById("vault-status-breach").textContent === "On"',
  );
  await browser.evaluate('document.getElementById("vault-breach-btn").click()');
  await browser.waitFor(
    'document.getElementById("vault-breach-btn").textContent === "Turn on"',
  );
  await browser.evaluate(
    '(async () => (await import("/ui/vault-health.js")).openVaultHealthDialog())()',
  );
  await browser.waitFor('document.getElementById("vault-health-dialog").open');
  assert.match(
    await browser.evaluate(`(() => {
      document.getElementById("vh-breach-check").click();
      return document.getElementById("vh-breach-note").textContent;
    })()`),
    /Turn it on in Vault settings/,
  );
  assert.ok(
    !(await browser.evaluate(
      'document.getElementById("vh-summary").textContent',
    ))
      .includes("Breached"),
  );
  await browser.evaluate(
    'document.getElementById("vault-health-dialog").close()',
  );
  // The import preview names every site a login will fill on and what the file
  // holds that stays behind. Closing it saves nothing.
  await browser.evaluate(`(async () => {
      (await import("/ui/vault-import.js")).openVaultImportDialog();
    })()`);
  await browser.waitFor('document.getElementById("vault-import-dialog").open');
  await browser.evaluate(`(() => {
      const csv = [
        "folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp",
        'Work,,login,Shop,,,,"https://shop.example.test,https://pay.example.test",ada,canary-csv,',
        ",,note,Wifi,text,,,,,,",
      ].join(String.fromCharCode(10));
      const files = new DataTransfer();
      files.items.add(new File([csv], "logins.csv", { type: "text/csv" }));
      const input = document.getElementById("vi-file");
      input.files = files.files;
      input.dispatchEvent(new Event("change"));
    })()`);
  await browser.waitFor('document.querySelector("#vi-list li") !== null');
  assert.deepEqual(
    await browser.evaluate(`({
      summary: document.getElementById("vi-summary").textContent,
      leftOut: document.getElementById("vi-left-out").textContent,
      hidden: document.getElementById("vi-left-out").hidden,
      pills: [...document.querySelectorAll("#vi-list .notes-meta-pill")]
        .map((pill) => pill.textContent),
    })`),
    {
      summary: "Bitwarden export · 1 new",
      leftOut: "Not imported: 1 secure note · column folder",
      hidden: false,
      pills: ["Also fills on pay.example.test"],
    },
  );
  await browser.evaluate(
    'document.getElementById("vault-import-dialog").close()',
  );
  // KeePass logins without a website import, and stay findable and editable
  // in the Logins view.
  await browser.evaluate(`(async () => {
      (await import("/ui/vault-import.js")).openVaultImportDialog();
    })()`);
  await browser.waitFor('document.getElementById("vault-import-dialog").open');
  await browser.evaluate(`(() => {
      const csv = [
        '"Account","Login Name","Password","Web Site","Comments"',
        '"Synthetic bank","kp.user","canary-keepass","","Ask for Ada"',
      ].join(String.fromCharCode(10));
      const files = new DataTransfer();
      files.items.add(new File([csv], "keepass.csv", { type: "text/csv" }));
      const input = document.getElementById("vi-file");
      input.files = files.files;
      input.dispatchEvent(new Event("change"));
    })()`);
  await browser.waitFor('document.querySelector("#vi-list li") !== null');
  assert.match(
    await browser.evaluate('document.getElementById("vi-list").textContent'),
    /No website address, so it won't autofill\./,
  );
  await browser.evaluate('document.getElementById("vi-commit").click()');
  await browser.waitFor(
    'document.querySelector("#toast .toast-action")?.textContent === "View 1 without a page"',
  );
  await browser.evaluate(
    'document.querySelector("#toast .toast-action").click()',
  );
  await browser.waitFor('location.pathname === "/logins/without-page"');
  await browser.evaluate(`(() => {
      const search = document.getElementById("q");
      search.value = "synthetic bank";
      search.dispatchEvent(new Event("input"));
      document.querySelector("#logins-view .title").click();
    })()`);
  await browser.waitFor('!document.getElementById("login-backdrop").hidden');
  assert.deepEqual(
    await browser.evaluate(`({
      note: document.getElementById("ve-note").value,
      noteHidden: document.getElementById("ve-note-wrap").hidden,
      urlHidden: document.getElementById("ve-adv-box").hidden,
    })`),
    {
      note: "Ask for Ada",
      noteHidden: false,
      urlHidden: false,
    },
  );
  await browser.evaluate(`(() => {
      document.getElementById("ve-url").value = "https://bank.example.test/";
      document.getElementById("ve-form").requestSubmit();
    })()`);
  await browser.waitFor(
    'document.getElementById("logins-view").textContent.includes("bank.example.test") && document.getElementById("toast").textContent.startsWith("Updated")',
  );
  assert.equal(
    await browser.evaluate(`(async () => {
      const { vaultApi, vaultUiState, refreshVaultEntriesInApp } =
        await import("/ui/vault-ui.js");
      const entry = vaultUiState.entries.find((e) => e.username === "kp.user");
      const res = await vaultApi("/api/vault/entries/" + entry.id + "/reveal", {});
      const gone = await vaultApi("/api/vault/entries/" + entry.id + "/delete", {});
      (await import("/ui/state.js")).state.credStatus = gone.status;
      await refreshVaultEntriesInApp();
      document.getElementById("screen-pages").click();
      return [res.entry.secureNote, entry.approvedOrigins[0]].join("|");
    })()`),
    "Ask for Ada|https://bank.example.test",
  );
  // A saved login for the page's site is offered on the page, and can be
  // linked, unlinked, and undone from there.
  const pageCards = "#logins-builtin-view .external-link-card";
  const linkedPages = () =>
    browser.evaluate(`(async () => {
      const { vaultUiState } = await import("/ui/vault-ui.js");
      return vaultUiState.entries.find((e) => e.id === "spare-login")
        .linkedPageIds.length;
    })()`);
  const clickToastUndo = async () => {
    // A real click lands on whatever is on top, so check nothing covers it.
    assert.equal(
      await browser.evaluate(`(() => {
        const undo = document.querySelector("#toast .toast-action");
        const box = undo.getBoundingClientRect();
        const top = document.elementFromPoint(
          box.left + box.width / 2, box.top + box.height / 2);
        undo.click();
        return undo.textContent === "Undo" && top === undo;
      })()`),
      true,
    );
  };
  await browser.evaluate(`(async () => {
      const ui = await import("/ui/vault-ui.js");
      await ui.vaultApi("/api/vault/entries/upsert", {
        entry: {
          id: "spare-login", kind: "login", label: "Spare", username: "spare.user",
          loginUrl: ${
    JSON.stringify(`${mockServers.httpsOrigin}/other`)
  }, password: "v9$Lq2!rX7@pZ4&kM1^w",
        },
      });
      await ui.refreshVaultEntriesInApp();
      ui.renderPageCredentialPanels();
    })()`);
  assert.deepEqual(
    await browser.evaluate(`({
      cards: document.querySelectorAll("${pageCards}").length,
      offered: [...document.querySelectorAll(".login-suggestion button")]
        .map((b) => b.getAttribute("aria-label")),
    })`),
    { cards: 2, offered: ["Link spare.user to this page"] },
  );
  await browser.evaluate(
    'document.querySelector(".login-suggestion button").click()',
  );
  await browser.waitFor(
    `document.querySelectorAll("${pageCards}").length === 3 && !document.querySelector(".login-suggestion") && document.getElementById("toast").textContent.startsWith("Linked spare.user to ")`,
  );
  await clickToastUndo();
  await browser.waitFor(
    `document.querySelectorAll("${pageCards}").length === 2 && document.getElementById("toast").textContent === "Link removed"`,
  );
  // The picker groups the page's own site first and works from the keyboard.
  await browser.evaluate('document.getElementById("logins-link-btn").click()');
  await browser.waitFor('document.getElementById("vault-link-dialog").open');
  assert.deepEqual(
    await browser.evaluate(`(() => {
      const filter = document.getElementById("vl-filter");
      const search = (text) => {
        filter.value = text;
        filter.dispatchEvent(new Event("input"));
      };
      const names = () => [...document.querySelectorAll("#vl-list .login-card-title-text")]
        .map((name) => name.textContent);
      const focused = document.activeElement === filter;
      const group = document.querySelector("#vl-list h3").textContent;
      search("no such login");
      const none = [names().length, document.getElementById("vl-note").textContent];
      search("spare");
      filter.dispatchEvent(new KeyboardEvent("keydown", {
        key: "ArrowDown", bubbles: true, cancelable: true,
      }));
      const option = document.activeElement.className;
      const found = names();
      document.activeElement.click();
      return { focused, group, none, option, found };
    })()`),
    {
      focused: true,
      group: "For this site",
      none: [0, "No other logins match."],
      option: "vl-option",
      found: ["spare.user"],
    },
  );
  await browser.waitFor(
    `!document.getElementById("vault-link-dialog").open && document.querySelectorAll("${pageCards}").length === 3`,
  );
  assert.equal(
    await browser.evaluate('document.getElementById("notes-backdrop").hidden'),
    false,
  );
  // Unlinking keeps the login in the vault.
  const unlinkSpare = () =>
    browser.evaluate(`(() => {
      const unlink = [...document.querySelectorAll("${pageCards}")]
        .find((card) => card.textContent.includes("spare.user"))
        .querySelector(".unlink-btn");
      unlink.click();
      unlink.click();
    })()`);
  await unlinkSpare();
  await browser.waitFor('document.querySelector(".login-suggestion") !== null');
  await clickToastUndo();
  await browser.waitFor(
    `document.querySelectorAll("${pageCards}").length === 3`,
  );
  await unlinkSpare();
  await browser.waitFor('document.querySelector(".login-suggestion") !== null');
  assert.equal(await linkedPages(), 0);
  await browser.evaluate(`(async () => {
      const { vaultApi, refreshVaultEntriesInApp, renderPageCredentialPanels } =
        await import("/ui/vault-ui.js");
      const gone = await vaultApi("/api/vault/entries/spare-login/delete", {});
      (await import("/ui/state.js")).state.credStatus = gone.status;
      await refreshVaultEntriesInApp();
      renderPageCredentialPanels();
    })()`);
  // With every login linked, there is nothing to offer.
  assert.equal(
    await browser.evaluate('document.getElementById("logins-link-btn")'),
    null,
  );
  // The pane's address opens the page as its title does; a modified click is
  // left to the browser, and an address it can't open is plain text.
  assert.deepEqual(
    await browser.evaluate(`(async () => {
      const { renderPaneUrl } = await import("/ui/page-pane.js");
      const link = document.getElementById("notes-drawer-url");
      const url = link.href;
      const opened = [];
      const open = globalThis.open;
      globalThis.open = (target) => { opened.push(target); };
      const click = (init) => {
        const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
        let handled;
        document.addEventListener("click", (e) => {
          handled = e.defaultPrevented;
          e.preventDefault();
        }, { once: true });
        link.dispatchEvent(event);
        return handled;
      };
      const plain = click({});
      const modified = click({ ctrlKey: true });
      globalThis.open = open;
      renderPaneUrl("chrome://settings");
      const blocked = [link.textContent, link.hasAttribute("href")];
      renderPaneUrl(url);
      return { url, opened, plain, modified, blocked, paneOpen: !document.getElementById("notes-backdrop").hidden };
    })()`),
    {
      url: `${mockServers.httpsOrigin}/login`,
      opened: [`${mockServers.httpsOrigin}/login`],
      plain: true,
      modified: false,
      blocked: ["chrome://settings", false],
      paneOpen: true,
    },
  );
  // A weak password offers its site's change-password page, with the sign-in
  // page for sites without one. Saving a new password clears the row on return.
  await browser.evaluate(`(async () => {
      const { vaultApi } = await import("/ui/vault-ui.js");
      globalThis.saveWeakLogin = (password) => vaultApi("/api/vault/entries/upsert", {
        entry: {
          id: "weak-login", kind: "login", label: "Weak", username: "weak.user",
          loginUrl: "https://weak.example.test/sign-in", password,
        },
      });
      await saveWeakLogin("letmein");
      (await import("/ui/vault-health.js")).openVaultHealthDialog();
    })()`);
  await browser.waitFor(
    'document.querySelector("#vh-list [data-act=change]") !== null',
  );
  assert.deepEqual(
    await browser.evaluate(`(() => {
      const opened = [];
      const open = globalThis.open;
      globalThis.open = (url) => { opened.push(url); };
      const buttons = document.querySelectorAll("#vh-list [data-act=change]");
      buttons[0].click();
      buttons[0].click();
      const signIn = document.querySelectorAll("#vh-list [data-act=sign-in]");
      signIn[0].click();
      globalThis.open = open;
      return { opened, name: buttons[0].getAttribute("aria-label"), buttons: buttons.length, signIn: signIn.length };
    })()`),
    {
      opened: [
        "https://weak.example.test/.well-known/change-password",
        "https://weak.example.test/.well-known/change-password",
        "https://weak.example.test/sign-in",
      ],
      name: "Change password for weak.user on weak.example.test",
      buttons: 1,
      signIn: 1,
    },
  );
  await browser.evaluate(`(async () => {
      await saveWeakLogin("v9$Lq2!rX7@pZ4&kM1^w");
      globalThis.dispatchEvent(new Event("focus"));
    })()`);
  await browser.waitFor(
    'document.querySelector("#vh-list [data-act=change]") === null',
  );
  await browser.evaluate(`(async () => {
      document.getElementById("vault-health-dialog").close();
      const { refreshVaultEntriesInApp, vaultApi } = await import("/ui/vault-ui.js");
      await vaultApi("/api/vault/entries/weak-login/delete", {});
      await refreshVaultEntriesInApp();
    })()`);
  // Authenticator setup shows a scannable QR code with the setup key as a fallback.
  await browser.evaluate(
    'document.getElementById("vault-totp-setup-btn").click()',
  );
  await browser.waitFor(
    '!document.getElementById("vault-totp-setup-box").hidden',
  );
  const totpSetup = await browser.evaluate(`({
      qrPath: document.querySelector("#vault-totp-qr svg path")?.getAttribute("d") || "",
      qrViewBox: document.querySelector("#vault-totp-qr svg")?.getAttribute("viewBox") || "",
      key: document.getElementById("vault-totp-secret-code").textContent,
      manualOpen: document.querySelector("#vault-totp-setup-box .totp-manual").open,
    })`);
  assert.match(totpSetup.qrPath, /^M4 4h1v1h-1z/);
  assert.match(totpSetup.qrViewBox, /^0 0 \d+ \d+$/);
  assert.match(totpSetup.key, /^[A-Z2-7]{4}( [A-Z2-7]{1,4})+$/);
  assert.equal(totpSetup.manualOpen, false);
  assert.equal(
    await browser.evaluate(
      'document.getElementById("vault-totp-setup-btn").hidden',
    ),
    true,
  );
  await browser.evaluate(
    'document.getElementById("vault-totp-cancel").click()',
  );
  assert.deepEqual(
    await browser.evaluate(`({
        qr: document.querySelector("#vault-totp-qr svg"),
        key: document.getElementById("vault-totp-secret-code").textContent,
        setupHidden: document.getElementById("vault-totp-setup-btn").hidden,
      })`),
    { qr: null, key: "", setupHidden: false },
  );
  // Touch ID unlock is opt-in; the server refuses both Touch ID routes
  // before showing any OS prompt while it is off.
  assert.deepEqual(
    await browser.evaluate(`(async () => {
        const unlock = async (body) => {
          const res = await fetch("/api/vault/unlock", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
          return [res.status, (await res.json()).error];
        };
        const status = await (await fetch("/api/credentials/status")).json();
        return {
          presence: await unlock({ passphrase: "e2e-inapp-pass-2026", userPresence: true }),
          quick: await unlock({ quickUnlock: true }),
          quickUnlockExpiresAt: status.quickUnlockExpiresAt,
          rowMatchesAvailability: document.getElementById("vault-touchid-row").hidden ===
            !status.touchIdAvailable,
        };
      })()`),
    {
      presence: [
        400,
        `${PRESENCE_NAME} approval is not turned on for this vault.`,
      ],
      quick: [400, `${PRESENCE_NAME} unlock is not turned on for this vault.`],
      quickUnlockExpiresAt: null,
      rowMatchesAvailability: true,
    },
  );
  // Undoing the deleted login above hid the note again, so show it first.
  await browser.evaluate('document.getElementById("secure-cover-btn").click()');
  await browser.waitFor(
    'document.getElementById("secure-editor").value.includes("E2E-RECOVERY-CODE-7741")',
  );
  // Hide clears plaintext from the DOM; Show decrypts it again.
  await browser.evaluate('document.getElementById("secure-toggle").click()');
  await browser.waitFor(
    '!document.getElementById("secure-cover").hidden && document.getElementById("secure-editor").value === ""',
  );
  assert.equal(
    await browser.evaluate(
      '!!document.querySelector("#secure-cover-btn svg path") && document.getElementById("secure-cover-btn").textContent',
    ),
    "Show secure note",
  );
  await browser.evaluate('document.getElementById("secure-cover-btn").click()');
  await browser.waitFor(
    'document.getElementById("secure-editor").value.includes("E2E-RECOVERY-CODE-7741")',
  );
  // Locking clears revealed secure text immediately.
  await browser.evaluate(`(() => {
      document.getElementById("vault-lock-btn").click();
    })()`);
  await browser.waitFor(
    'document.getElementById("secure-editor").value === "" && document.getElementById("secure-cover-text").textContent.includes("Unlock")',
  );
  // Authenticator code field keeps digits only and unlocks on the 6th digit.
  await browser.evaluate('document.getElementById("secure-cover-btn").click()');
  await browser.waitFor('document.getElementById("vault-unlock-dialog").open');
  await browser.evaluate(`(() => {
      document.getElementById("vu-totp-wrap").hidden = false;
      document.getElementById("vu-passphrase").value = "e2e-inapp-pass-2026";
      const code = document.getElementById("vu-totp");
      code.value = "12 34 5";
      code.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
  assert.equal(
    await browser.evaluate(`({
        value: document.getElementById("vu-totp").value,
        open: document.getElementById("vault-unlock-dialog").open,
      })`).then((r) => `${r.value}|${r.open}`),
    "12345|true",
  );
  await browser.evaluate(`(() => {
      const code = document.getElementById("vu-totp");
      code.value += "6";
      code.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
  await browser.waitFor(
    '!document.getElementById("vault-unlock-dialog").open',
    10000,
  );
  await browser.evaluate('document.getElementById("vault-lock-btn").click()');
  await browser.waitFor(
    'document.getElementById("secure-cover-text").textContent.includes("Unlock")',
  );
  // Verify unified Page Pane "Page" tab edits page title in-place.
  await browser.evaluate(`(() => {
      document.getElementById("page-tab-edit").click();
      document.getElementById("pane-page-title").value = "Acme Admin Portal Updated";
      document.getElementById("pane-page-open-target").value = "inherit";
      document.getElementById("pane-page-save").click();
    })()`);
  await browser.waitFor(
    'document.getElementById("notes-drawer-title").textContent === "Acme Admin Portal Updated"',
  );
  // The saved login keeps Logins as the default Page panel after the edit.
  await browser.evaluate('document.getElementById("notes-close-btn").click()');
  await browser.waitFor('document.getElementById("notes-backdrop").hidden');
  await browser.waitFor(
    'document.querySelector(".row-chips .secure-ind") !== null',
  );
  assert.deepEqual(
    await browser.evaluate(
      '[...document.querySelectorAll(".row-chips .row-ind")].map((b) => b.dataset.tip)',
    ),
    ["1 login, 1 developer secret", "Note", "Secure note"],
  );
  // Top-right vault lock button reflects locked state with simple tooltip.
  assert.deepEqual(
    await browser.evaluate(`(() => {
      const btn = document.getElementById("vault-lock-btn");
      return {
        hidden: btn.hidden,
        unlocked: btn.classList.contains("is-unlocked"),
        tip: btn.dataset.tip,
      };
    })()`),
    {
      hidden: false,
      unlocked: false,
      tip: `Vault unlock · ${MOD_KEY}⇧L`,
    },
  );
  await browser.evaluate('document.querySelector(".row-page-btn").click()');
  await browser.waitFor(
    '!document.getElementById("notes-backdrop").hidden && document.getElementById("page-tab-logins").getAttribute("aria-selected") === "true"',
  );

  // Pin categories, customize pin order, verify All-libraries ascending-library + pin-order sorting,
  // and verify no special "Pinned" category is forced.
  await browser.evaluate('document.getElementById("notes-close-btn").click()');
  await browser.waitFor('document.getElementById("notes-backdrop").hidden');
  const pinSeed = await fetch(libraryUrl).then((res) => res.json());
  pinSeed.data.workspaces = [
    { id: "beta", name: "Beta", archived: false },
    { id: "alpha", name: "Alpha", archived: false },
  ];
  pinSeed.data.tabs = [
    {
      libraryId: "t-b1",
      workspaceId: "beta",
      groupId: -1,
      title: "Beta Ops",
      url: "https://beta.example/ops",
      category: "Ops",
      tags: [],
    },
    {
      libraryId: "t-b2",
      workspaceId: "beta",
      groupId: -1,
      title: "Beta Archive",
      url: "https://beta.example/archive",
      category: "Archive",
      tags: [],
    },
    {
      libraryId: "t-a1",
      workspaceId: "alpha",
      groupId: -1,
      title: "Alpha Zeta",
      url: "https://alpha.example/zeta",
      category: "Zeta",
      tags: [],
    },
    {
      libraryId: "t-a2",
      workspaceId: "alpha",
      groupId: -1,
      title: "Alpha Daily",
      url: "https://alpha.example/daily",
      category: "Daily",
      tags: [],
    },
    {
      libraryId: "t-a3",
      workspaceId: "alpha",
      groupId: -1,
      title: "Alpha Docs",
      url: "https://alpha.example/docs",
      category: "Docs",
      tags: [],
    },
    {
      libraryId: "t-a4",
      workspaceId: "alpha",
      groupId: -1,
      title: "Alpha Zeta Reference",
      url: "https://alpha.example/zeta-reference",
      category: "Zeta",
      tags: [],
    },
  ];
  pinSeed.data.tabs.push(
    ...Array.from({ length: 5 }, (_, index) => ({
      libraryId: `t-a-doc-${index + 1}`,
      workspaceId: "alpha",
      groupId: -1,
      title: `Alpha Docs ${index + 2}`,
      url: `https://alpha.example/docs-${index + 2}`,
      category: "Docs",
      tags: [],
    })),
  );
  const pinSeedRes = await fetch(libraryUrl, {
    method: "PUT",
    headers: {
      "X-Library-Token": pinSeed.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      data: pinSeed.data,
      version: pinSeed.version,
      skipSnapshot: true,
    }),
  });
  assert.equal(pinSeedRes.status, 200, await pinSeedRes.text());

  // Visit Alpha and pin "Zeta", then "Daily" via category menus. A page that
  // just loaded still redraws, which closes an open menu, so each menu is
  // opened and used in one step.
  await browser.goto(`${appServer.baseUrl}/ws/alpha`);
  await browser.waitFor(
    'document.querySelectorAll("#results .card").length === 3',
  );
  assert.equal(
    await browser.evaluate(`(() => {
      const card = [...document.querySelectorAll("#results .card")].find((c) =>
        c.querySelector("h2")?.textContent === "Docs"
      );
      return card.querySelector(".card-more-btn")?.textContent;
    })()`),
    "+1 more →",
  );
  for (const catName of ["Zeta", "Daily"]) {
    await browser.evaluate(`(() => {
      const card = [...document.querySelectorAll("#results .card")].find((c) =>
        c.querySelector("h2")?.textContent === ${JSON.stringify(catName)}
      );
      card.querySelector(".card-menu-btn").click();
      document.querySelector("#ctx-menu [data-act=pin]").click();
    })()`);
    await browser.waitFor(
      `[...document.querySelectorAll("#results .card.is-pinned h2")].some((h) => h.textContent === ${
        JSON.stringify(catName)
      }) && !document.getElementById("page-order-save").disabled`,
    );
  }
  const headerBackgrounds = await browser.evaluate(`(() => {
    const pinned = [...document.querySelectorAll("#results .card.is-pinned")].find((c) =>
      c.querySelector("h2")?.textContent === "Zeta"
    );
    const unpinned = [...document.querySelectorAll("#results .card:not(.is-pinned)")].find((c) =>
      c.querySelector("h2")?.textContent === "Docs"
    );
    return [
      getComputedStyle(pinned.querySelector(".card-head")).backgroundColor,
      getComputedStyle(unpinned.querySelector(".card-head")).backgroundColor,
    ];
  })()`);
  assert.equal(headerBackgrounds[0], headerBackgrounds[1]);

  // The category title filters to the page list; the menu has no duplicate
  // filter action, and the top ordering control enables page ordering.
  await browser.evaluate(`(() => {
    const card = [...document.querySelectorAll("#results .card")].find((c) =>
      c.querySelector("h2")?.textContent === "Zeta"
    );
    card.querySelector(".card-menu-btn").click();
  })()`);
  await browser.waitFor('!document.getElementById("ctx-menu").hidden');
  assert.equal(
    await browser.evaluate(
      'document.querySelector("#ctx-menu [data-act=\\"filter\\"]") === null && document.querySelector("#ctx-menu [data-act=\\"order\\"]") === null',
    ),
    true,
  );
  await browser.evaluate(`(() => {
    const card = [...document.querySelectorAll("#results .card")].find((c) =>
      c.querySelector("h2")?.textContent === "Zeta"
    );
    card.querySelector(".card-menu-btn").click();
    card.querySelector(".card-title-btn").click();
  })()`);
  await browser.waitFor(
    'document.querySelector("#order-menu-btn").getAttribute("aria-label") === "Order pages"',
  );
  await browser.evaluate(
    'document.getElementById("order-menu-btn").click()',
  );
  await browser.waitFor(
    'document.getElementById("results").classList.contains("is-page-ordering")',
  );
  assert.equal(
    await browser.evaluate(
      'document.querySelectorAll("#results .card").length',
    ),
    1,
  );
  assert.deepEqual(
    await browser.evaluate(
      '[...document.querySelectorAll("#results .title")].map((n) => n.textContent)',
    ),
    ["Alpha Zeta", "Alpha Zeta Reference"],
  );
  await browser.evaluate(`(() => {
    document.querySelector(
      '#results button[aria-label="Move Alpha Zeta Reference up"]'
    ).click();
  })()`);
  assert.deepEqual(
    await browser.evaluate(
      '[...document.querySelectorAll("#results .title")].map((n) => n.textContent)',
    ),
    ["Alpha Zeta Reference", "Alpha Zeta"],
  );
  await browser.evaluate('document.getElementById("page-order-save").click()');
  await browser.waitFor(
    '!document.getElementById("results").classList.contains("is-page-ordering")',
  );
  assert.deepEqual(
    await browser.evaluate(`(() => {
      const card = [...document.querySelectorAll("#results .card")].find((c) =>
        c.querySelector("h2")?.textContent === "Zeta"
      );
      return [...card.querySelectorAll(".title")].map((title) => title.textContent);
    })()`),
    ["Alpha Zeta Reference", "Alpha Zeta"],
  );

  await browser.goto(`${appServer.baseUrl}/ws/alpha?cat=Zeta&cat=Daily`);
  await browser.waitFor(
    'document.querySelectorAll("#results .card").length === 2',
  );
  assert.equal(
    await browser.evaluate(
      'document.getElementById("order-menu-btn").getAttribute("aria-label")',
    ),
    "Sort pages",
  );
  await browser.evaluate(`(() => {
    document.getElementById("order-menu-btn").click();
    const option = [...document.querySelectorAll("#ctx-menu .ctx-item")].find(
      (item) => item.textContent.includes("Title (A–Z)")
    );
    option.click();
  })()`);
  await browser.waitFor(`(() => {
    const card = [...document.querySelectorAll("#results .card")].find((c) =>
      c.querySelector("h2")?.textContent === "Zeta"
    );
    return [...card.querySelectorAll(".title")].map((title) => title.textContent)
      .join("|") === "Alpha Zeta|Alpha Zeta Reference";
  })()`);

  assert.equal(
    await browser.evaluate(
      'document.querySelector("#status-actions [aria-label=\\"Clear search filters\\"]") === null && !document.getElementById("clear-search").hidden',
    ),
    true,
  );

  // The search field's clear control exits the category filter.
  await browser.evaluate('document.getElementById("clear-search").click()');
  await browser.waitFor(
    'document.getElementById("order-menu-btn").getAttribute("aria-label") === "Order categories"',
  );
  await browser.evaluate(
    'document.getElementById("status-menu-btn").click()',
  );
  await browser.waitFor('!document.getElementById("ctx-menu").hidden');
  assert.equal(
    await browser.evaluate(
      '[...document.querySelectorAll("#ctx-menu .ctx-label")].some((n) => n.textContent.startsWith("Edit “Alpha”"))',
    ),
    false,
  );
  await browser.evaluate('document.getElementById("status-menu-btn").click()');

  // Open Order categories from the library bar, move "Daily" above "Zeta",
  // inside the Pinned group, and save.
  await browser.evaluate(
    'document.getElementById("order-menu-btn").click()',
  );
  await browser.waitFor('!document.getElementById("ctx-menu").hidden');
  await browser.evaluate(`(() => {
    document.querySelector(
      '#ctx-menu [data-act="customize-category-order"]'
    ).click();
  })()`);
  await browser.waitFor(
    'document.getElementById("reorder-categories-dialog").open',
  );
  assert.deepEqual(
    await browser.evaluate(
      '[...document.querySelectorAll("#reorder-cats-list .reorder-cat-row.is-pinned .reorder-cat-name")].map((n) => n.textContent)',
    ),
    ["Zeta", "Daily"],
  );
  await browser.evaluate(`(() => {
    const dailyRow = [...document.querySelectorAll("#reorder-cats-list .reorder-cat-row")].find((r) =>
      r.querySelector(".reorder-cat-name")?.textContent === "Daily"
    );
    dailyRow.querySelector('button[aria-label="Move Daily up"]').click();
    document.getElementById("reorder-cats-save").click();
  })()`);
  await browser.waitFor(
    '!document.getElementById("reorder-categories-dialog").open',
  );

  // Visit Beta and pin "Ops".
  await browser.goto(`${appServer.baseUrl}/ws/beta`);
  await browser.waitFor(
    'document.querySelectorAll("#results .card").length === 2',
  );
  await browser.evaluate(`(() => {
    const card = [...document.querySelectorAll("#results .card")].find((c) =>
      c.querySelector("h2")?.textContent === "Ops"
    );
    card.querySelector(".card-menu-btn").click();
    document.querySelector("#ctx-menu [data-act=pin]").click();
  })()`);
  await browser.waitFor(
    'document.querySelectorAll("#results .card.is-pinned").length === 1',
  );

  // In All Libraries, pinned categories lead in ascending library-name order (Alpha then Beta),
  // then each library's custom pin order (Daily, Zeta, Ops), followed by unpinned categories.
  await browser.goto(`${appServer.baseUrl}/ws/all`);
  await browser.waitFor(
    'document.querySelectorAll("#results .card").length === 5',
  );
  assert.deepEqual(
    await browser.evaluate(`(() => {
      const cols = [...document.querySelectorAll("#results .masonry-col")];
      const orderedCards = cols.length
        ? (() => {
          const out = [];
          const maxLen = Math.max(...cols.map((c) => c.children.length));
          for (let row = 0; row < maxLen; row++) {
            for (const col of cols) {
              if (col.children[row]) out.push(col.children[row]);
            }
          }
          return out;
        })()
        : [...document.querySelectorAll("#results > .card")];
      return orderedCards.map((c) => ({
        name: c.querySelector("h2")?.textContent,
        pinned: c.classList.contains("is-pinned"),
        hasBadge: c.querySelector(".cat-pin-badge") !== null,
      }));
    })()`),
    [
      { name: "Daily", pinned: true, hasBadge: true },
      { name: "Zeta", pinned: true, hasBadge: true },
      { name: "Ops", pinned: true, hasBadge: true },
      { name: "Docs", pinned: false, hasBadge: false },
      { name: "Archive", pinned: false, hasBadge: false },
    ],
  );
  // Category picker does not force a special "Pinned" category.
  await browser.evaluate('document.getElementById("q").click()');
  await browser.waitFor('!document.getElementById("suggest").hidden');
  await browser.evaluate(`(() => {
    const cmdTab = [...document.querySelectorAll("#suggest .suggest-tab")].find((t) =>
      t.textContent === "Commands"
    );
    cmdTab.click();
    const addCmd = [...document.querySelectorAll("#suggest .cmd-item")].find((b) =>
      b.textContent.includes("Add page")
    );
    addCmd.click();
  })()`);
  await browser.waitFor('document.getElementById("editor").open');
  await browser.evaluate('document.getElementById("page-category").focus()');
  assert.equal(
    await browser.evaluate(
      '[...document.querySelectorAll("#page-category-listbox [role=\\"option\\"]")].some((o) => o.textContent.trim().startsWith("Pinned"))',
    ),
    false,
  );
  await browser.evaluate('document.getElementById("editor").close()');
  const persistedPinState = await fetch(libraryUrl).then((res) => res.json());
  assert.deepEqual(
    persistedPinState.data.workspaces.find((w) => w.id === "alpha")
      .pinnedCategories,
    ["Daily", "Zeta"],
  );
  assert.deepEqual(
    persistedPinState.data.workspaces.find((w) => w.id === "beta")
      .pinnedCategories,
    ["Ops"],
  );
});

Deno.test("E2E (Chromium): Logins view finds, links, and hides logins", async () => {
  await using stack = new AsyncDisposableStack();
  const { homeDir, profileDir, appServer, chromePath } = await fixture(
    stack,
    true,
  );
  const browser = await launchHeadlessChrome(chromePath, profileDir, {
    homeDir,
  });
  stack.defer(() => browser.close());
  const libraryUrl = `${appServer.baseUrl}/api/library`;
  const { data, version, token } = await fetch(libraryUrl).then((res) =>
    res.json()
  );
  const workspaceId = data.workspaces[0].id;
  const page = (libraryId, title, url) => ({
    libraryId,
    workspaceId,
    groupId: -1,
    title,
    url,
    category: "Work",
    tags: [],
  });
  data.tabs = [
    page("board", "Acme board", "https://app.acme.example/board"),
    page("wiki", "Team wiki", "https://wiki.example.test/"),
  ];
  const seeded = await fetch(libraryUrl, {
    method: "PUT",
    headers: { "X-Library-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify({ data, version }),
  });
  assert.equal(seeded.status, 200, await seeded.text());

  await browser.goto(`${appServer.baseUrl}/`);
  await browser.waitFor('document.querySelector("#results .row") !== null');
  // Without a vault there is nothing to switch to.
  assert.equal(
    await browser.evaluate('document.getElementById("screen-switch").hidden'),
    true,
  );
  await browser.evaluate(`(async () => {
      const ui = await import("/ui/vault-ui.js");
      const { state } = await import("/ui/state.js");
      const made = await ui.vaultApi("/api/vault/init",
        { passphrase: "e2e-logins-view-2027" }, { requireToken: false });
      ui.vaultUiState.token = made.vaultToken;
      ui.vaultUiState.unlocked = true;
      const add = (id, kind, fields, bindPageId = null) =>
        ui.vaultApi("/api/vault/entries/upsert",
          { entry: { id, kind, label: id, ...fields }, bindPageId });
      const site = (loginUrl) =>
        ({ loginUrl, approvedOrigins: [new URL(loginUrl).origin], password: "v9$Lq2!rX7@pZ4" });
      await add("Acme", "login", { username: "ada", ...site("https://app.acme.example/in") }, "board");
      await ui.vaultApi("/api/vault/bindings/bind", { entryId: "Acme", pageId: "wiki" });
      await add("Spare", "login", { username: "grace", ...site("https://app.acme.example/in") });
      await add("Wi-Fi", "login", { username: "guest", password: "v9$Lq2!rX7@pZ4" });
      await add("CI token", "api-token", { secret: "synthetic-token" });
      await add("Codes", "sensitive-note", { secureNote: "synthetic codes" }, "removed-page");
      await add("Board codes", "sensitive-note", { secureNote: "synthetic codes" }, "board");
      await ui.refreshVaultEntriesInApp();
      await (await import("/ui/page-pane.js")).loadCredentialStatus();
    })()`);
  const typeSearch = (text) =>
    browser.evaluate(`(() => {
      const search = document.getElementById("q");
      search.value = ${JSON.stringify(text)};
      search.dispatchEvent(new Event("input"));
    })()`);
  const shown = () =>
    browser.evaluate(`({
      path: location.pathname + location.search,
      filters: [...document.querySelectorAll("#login-filters .chip-btn")]
        .map((chip) => chip.textContent),
      groups: [...document.querySelectorAll("#logins-view .card")].map((card) => [
        card.querySelector("h2")?.textContent ?? "",
        ...[...card.querySelectorAll(".row")].map((row) =>
          [".title", ".page-url", ".row-chips"]
            .map((part) => row.querySelector(part).textContent).join(" | ")
        ),
      ]),
    })`);
  const filterBy = (name) =>
    browser.evaluate(
      `document.querySelector('#login-filters [data-filter="${name}"]').click()`,
    );

  // A page search is in the address. Switching to logins drops it, and a
  // login search stays out.
  await typeSearch("board");
  assert.equal(await browser.evaluate("location.search"), "?q=board");
  await browser.evaluate('document.getElementById("screen-logins").click()');
  const acme = "Acme | ada · app.acme.example | 2 pages";
  const spare = "Spare | grace · app.acme.example | Acme board";
  const wifi = "Wi-Fi | guest · No website | No page";
  const ciToken = "CI token | No website | No page";
  const filters = [
    "All4",
    "Without a page3",
    "API tokens & keys1",
    "Secure notes without a page1",
  ];
  assert.deepEqual(await shown(), {
    path: "/logins",
    filters,
    groups: [["", acme, ciToken, spare, wifi]],
  });
  await typeSearch("grace acme");
  assert.deepEqual(await shown(), {
    path: "/logins",
    filters,
    groups: [["", spare]],
  });
  // The search survives a trip through Commands, and Enter opens the login.
  await browser.evaluate(`(async () => {
      const palette = await import("/ui/palette.js");
      palette.openCommandPalette();
      palette.closeSuggest();
      document.getElementById("q").dispatchEvent(new KeyboardEvent("keydown",
        { key: "Enter", bubbles: true, cancelable: true }));
    })()`);
  const paneOpen = '!document.getElementById("login-backdrop").hidden';
  const paneClosed = 'document.getElementById("login-backdrop").hidden';
  await browser.waitFor(paneOpen);
  assert.deepEqual(
    await browser.evaluate(
      '[document.getElementById("q").value, document.getElementById("ve-user").value, document.getElementById("lp-url").href, location.search]',
    ),
    ["grace acme", "grace", "https://app.acme.example/in", ""],
  );

  // Closing with unsaved changes asks. Esc keeps editing, and Save then closes.
  const pressEscape = () =>
    browser.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown",
      { key: "Escape", bubbles: true, cancelable: true }))`);
  const unsavedHidden = () =>
    browser.evaluate('document.getElementById("lp-unsaved").hidden');
  await browser.evaluate('document.getElementById("ve-label").value = "Extra"');
  await pressEscape();
  assert.equal(await browser.evaluate(paneOpen), true);
  assert.equal(await unsavedHidden(), false);
  await pressEscape();
  assert.equal(await unsavedHidden(), true);
  await pressEscape();
  await browser.evaluate('document.getElementById("lp-save").click()');
  await browser.waitFor(paneClosed);
  assert.deepEqual((await shown()).groups, [
    ["", "Extra | grace · app.acme.example | Acme board"],
  ]);
  // Saving from the form keeps the pane open, and Esc then closes it freely.
  await browser.evaluate(
    'document.querySelector("#logins-view .title").click()',
  );
  await browser.waitFor(paneOpen);
  await browser.evaluate(`(() => {
      document.getElementById("ve-label").value = "Spare";
      document.getElementById("ve-form").requestSubmit();
    })()`);
  await browser.waitFor(
    'document.getElementById("lp-title").textContent === "Spare" && document.getElementById("toast").textContent.startsWith("Updated")',
  );
  assert.equal(await browser.evaluate(paneOpen), true);
  await browser.evaluate(
    'document.getElementById("connect-dialog").showModal()',
  );
  await pressEscape();
  assert.deepEqual(
    await browser.evaluate(
      `[document.getElementById("connect-dialog").open, ${paneOpen}]`,
    ),
    [false, true],
  );
  await pressEscape();
  assert.deepEqual(
    await browser.evaluate(`[${paneClosed},
      document.getElementById("ve-pass").value,
      document.activeElement.closest(".row")?.dataset.entry]`),
    [true, "", "Spare"],
  );

  // Logins that match a saved page lead, and link to it in one click.
  await typeSearch("");
  await filterBy("without-page");
  assert.deepEqual(await shown(), {
    path: "/logins/without-page",
    filters,
    groups: [
      ["Matches a saved page", spare],
      ["Other logins", ciToken, wifi],
    ],
  });
  await browser.evaluate('document.querySelector(".login-match").click()');
  await browser.waitFor(
    'document.querySelector(".login-match") === null && document.querySelector("#toast .toast-action") !== null',
  );
  // With nothing matching, the list needs no headings.
  assert.deepEqual((await shown()).groups, [["", ciToken, wifi]]);
  await browser.evaluate(
    'document.querySelector("#toast .toast-action").click()',
  );
  await browser.waitFor(
    'document.querySelectorAll("#logins-view .row").length === 3',
  );

  // The Pages tab unlinks after asking, and moving away cancels. It never
  // loads the login's password.
  await browser.evaluate("history.back()");
  await browser.waitFor('location.pathname === "/logins"');
  await browser.emulateFocus();
  await browser.evaluate('document.querySelector(".login-pages").click()');
  await browser.waitFor(paneOpen);
  assert.deepEqual(
    await browser.evaluate(
      '[document.getElementById("lp-pages").hidden, document.getElementById("lp-tab-pages-count").textContent, document.getElementById("ve-pass").value]',
    ),
    [false, "2", ""],
  );
  assert.deepEqual(
    await browser.evaluate(`(() => {
      const [first, second] = document.querySelectorAll("#lp-linked .unlink-btn");
      first.click();
      const asked = first.textContent;
      second.focus();
      const cancelled = first.dataset.tip;
      first.click();
      first.click();
      return { asked, cancelled };
    })()`),
    { asked: "Confirm unlink", cancelled: "Unlink from page" },
  );
  await browser.waitFor(
    'document.querySelector(".login-pages").textContent === "1 page" && document.querySelectorAll("#lp-linked li").length === 1',
  );
  await browser.evaluate(
    'document.querySelector("#toast .toast-action").click()',
  );
  await browser.waitFor(
    'document.querySelectorAll("#lp-linked li").length === 2',
  );
  // A linked page opens in its own pane, in place of this one.
  await browser.evaluate('document.querySelector(".lp-page-open").click()');
  await browser.waitFor('!document.getElementById("notes-backdrop").hidden');
  assert.deepEqual(
    await browser.evaluate(
      `[document.getElementById("notes-drawer-title").textContent, document.getElementById("page-tab-logins").getAttribute("aria-selected"), ${paneClosed}]`,
    ),
    ["Acme board", "true", true],
  );
  await browser.waitFor(
    'document.querySelector("#logins-add-btn") !== null',
  );
  await browser.evaluate(
    'document.querySelector("#logins-add-btn").click()',
  );
  await browser.waitFor('document.getElementById("vault-entry-dialog").open');
  await pressEscape();
  assert.deepEqual(
    await browser.evaluate(
      '[document.getElementById("vault-entry-dialog").open, document.getElementById("notes-backdrop").hidden]',
    ),
    [false, false],
  );
  await pressEscape();
  await browser.waitFor('document.getElementById("notes-backdrop").hidden');

  // A secure note left behind by a removed page can be put on another, but not
  // on one that already has a note.
  await filterBy("notes");
  assert.deepEqual((await shown()).groups, [
    ["", "Codes | Secure note | No page"],
  ]);
  await browser.evaluate(
    `document.querySelector('#logins-view [aria-label="Link to page…"]').click()`,
  );
  await browser.waitFor(paneOpen);
  assert.deepEqual(
    await browser.evaluate(
      '[document.activeElement.id, ...[...document.querySelectorAll("#lp-list .login-card-title-text")].map((name) => name.textContent)]',
    ),
    ["lp-filter", "Team wiki"],
  );
  await browser.evaluate(
    'document.querySelector("#lp-list .vl-option").click()',
  );
  await browser.waitFor(
    'document.querySelectorAll("#lp-linked li").length === 1 && document.querySelector("#toast .toast-action") !== null',
  );
  await browser.evaluate(
    'document.querySelector("#toast .toast-action").click()',
  );
  await browser.waitFor(
    'document.querySelectorAll("#lp-linked li").length === 0',
  );
  await pressEscape();

  // A login can be added without a page.
  await filterBy("all");
  await browser.evaluate(`(() => {
      document.getElementById("logins-new").click();
      document.getElementById("ve-label").value = "New one";
      document.getElementById("ve-user").value = "new.user";
      document.getElementById("ve-pass").value = "v9$Lq2!rX7@pZ4";
      document.getElementById("ve-form").requestSubmit();
    })()`);
  await browser.waitFor(
    '!document.getElementById("vault-entry-dialog").open && document.querySelectorAll("#logins-view .row").length === 5',
  );

  // Locking leaves nothing about logins on the screen, here or after a reload.
  await typeSearch("ci token");
  await browser.evaluate(
    'document.querySelector("#logins-view .title").click()',
  );
  await browser.waitFor(
    `${paneOpen} && document.getElementById("ve-token").value !== ""`,
  );
  const nothingShown = `(() => {
      const text = document.getElementById("main").innerHTML +
        document.getElementById("login-pane").innerHTML +
        document.getElementById("q").value + document.title + location.href +
        [...document.getElementById("ve-form").elements]
          .map((field) => field.value).join(" ");
      return ["Acme |", "ada", "grace", "CI token", "ci token", "synthetic",
        "Spare", "Wi-Fi", "Codes"].filter((name) => text.includes(name));
    })()`;
  await browser.evaluate('document.getElementById("vault-lock-btn").click()');
  await browser.waitFor(
    `document.querySelector("#logins-view .secure-cover") !== null && ${paneClosed}`,
  );
  assert.deepEqual(await browser.evaluate(nothingShown), []);
  assert.deepEqual(await shown(), { path: "/logins", filters: [], groups: [] });
  await browser.goto(`${appServer.baseUrl}/logins`);
  await browser.waitFor(
    'document.querySelector("#logins-view .secure-cover") !== null',
  );
  assert.deepEqual(await browser.evaluate(nothingShown), []);

  await browser.evaluate('document.getElementById("screen-pages").click()');
  assert.deepEqual(
    await browser.evaluate(
      '[location.pathname, document.querySelectorAll("#results .row").length, document.getElementById("logins-view").hidden]',
    ),
    ["/ws/all", 2, true],
  );
});

Deno.test("E2E (Chromium): shared categories across libraries", async () => {
  await using stack = new AsyncDisposableStack();
  const { homeDir, profileDir, appServer, chromePath } = await fixture(
    stack,
    true,
  );
  const libraryUrl = `${appServer.baseUrl}/api/library`;
  const read = () => fetch(libraryUrl).then((res) => res.json());
  const put = async (data) => {
    const { version, token } = await read();
    const res = await fetch(libraryUrl, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Library-Token": token,
      },
      body: JSON.stringify({ data, version, skipSnapshot: true }),
    });
    assert.equal(res.status, 200, await res.text());
  };
  const page = (libraryId, workspaceId, category) => ({
    libraryId,
    workspaceId,
    groupId: -1,
    category,
    title: `Page ${libraryId}`,
    url: `https://example.com/${libraryId}`,
    tags: [],
  });
  const alpha = { id: "alpha", name: "Alpha", archived: false };
  const tabs = [page("1", "alpha", "Docs"), page("2", "alpha", "Email")];
  await put({ schemaVersion: 1, workspaces: [alpha], groups: [], tabs });

  const browser = await launchHeadlessChrome(chromePath, profileDir, {
    homeDir,
  });
  stack.defer(() => browser.close());
  const openMenu = (name) =>
    `document.body.click();
      [...document.querySelectorAll(".card")].find((c) =>
        c.querySelector("h2").textContent === ${JSON.stringify(name)}
      ).querySelector(".card-menu-btn").click();`;
  const cardMenu = (name) =>
    browser.evaluate(`(() => {
      ${openMenu(name)}
      const share = document.querySelector('#ctx-menu [data-act="share"]');
      return share && share.dataset.tip;
    })()`);
  // A page that just loaded still redraws, which closes an open menu, so the
  // menu is opened and used in one step.
  const clickShare = (name) =>
    browser.evaluate(`${openMenu(name)}
      document.querySelector('#ctx-menu [data-act="share"]').click();`);
  const categoriesOf = async () => {
    const { data } = await read();
    return data.tabs.map((tab) => tab.category);
  };

  // One library shows nothing about sharing.
  await browser.goto(`${appServer.baseUrl}/ws/all`);
  await browser.waitFor('document.querySelector(".card-menu-btn") !== null');
  assert.equal(await cardMenu("Docs"), null);

  await put({
    schemaVersion: 1,
    workspaces: [
      { ...alpha, pinnedCategories: ["Docs"] },
      { id: "beta", name: "Beta", archived: false },
    ],
    groups: [],
    tabs: [
      ...tabs,
      page("3", "beta", "Docs"),
      page("4", "beta", "Handbook"),
    ],
  });
  await browser.goto(`${appServer.baseUrl}/ws/all?x=1`);
  await browser.waitFor('document.querySelector(".card-menu-btn") !== null');

  // Share from the category menu, and undo it from the toast.
  assert.equal(await cardMenu("Docs"), "Share across libraries");
  await clickShare("Docs");
  await browser.waitFor(
    'document.querySelector("[aria-label=\\"Shared category\\"]") !== null',
  );
  assert.deepEqual((await read()).data.sharedCategories, [{ name: "Docs" }]);
  await browser.evaluate('document.querySelector(".toast-action").click()');
  await browser.waitFor(
    'document.querySelector("[aria-label=\\"Shared category\\"]") === null',
  );
  assert.equal((await read()).data.sharedCategories, undefined);
  await clickShare("Docs");
  await browser.waitFor(
    'document.querySelector("[aria-label=\\"Shared category\\"]") !== null',
  );

  // A second name for it, added in the list, offers the shared name.
  assert.equal(await cardMenu("Docs"), "Edit shared category");
  await clickShare("Docs");
  await browser.waitFor('document.getElementById("shared-cat-dialog").open');
  await browser.evaluate(`(() => {
    document.getElementById("shared-cat-others").value = "Handbook";
    document.getElementById("shared-cat-save").click();
  })()`);
  await browser.waitFor('!document.getElementById("shared-cat-dialog").open');
  assert.equal(await cardMenu("Handbook"), "Use shared name “Docs”");
  await clickShare("Handbook");
  await browser.waitFor(
    '![...document.querySelectorAll(".card h2")].some((h) => h.textContent === "Handbook")',
  );
  assert.deepEqual(await categoriesOf(), ["Docs", "Email", "Docs", "Docs"]);

  // The category dialog renames everywhere, or only in its own library.
  await browser.goto(`${appServer.baseUrl}/ws/alpha`);
  await browser.waitFor('document.querySelector(".card-menu-btn") !== null');
  const openRename = async (name) => {
    await cardMenu("Docs");
    await browser.evaluate(
      "document.querySelector('#ctx-menu [data-act=\"edit\"]').click()",
    );
    await browser.waitFor('document.getElementById("rename-dialog").open');
    return await browser.evaluate(`(() => {
      const hiddenAtFirst = document.getElementById("rename-scope").hidden;
      const input = document.getElementById("category-name");
      input.value = ${JSON.stringify(name)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return {
        hiddenAtFirst,
        hidden: document.getElementById("rename-scope").hidden,
        save: document.getElementById("rename-save").textContent,
        note: document.getElementById("rename-note").textContent,
      };
    })()`);
  };
  assert.deepEqual(await openRename("Guides"), {
    hiddenAtFirst: true,
    hidden: false,
    save: "Rename everywhere",
    note: "Renames 3 pages in 2 libraries.",
  });
  await browser.evaluate('document.getElementById("rename-save").click()');
  await browser.waitFor('!document.getElementById("rename-dialog").open');
  assert.deepEqual(await categoriesOf(), [
    "Guides",
    "Email",
    "Guides",
    "Guides",
  ]);
  const renamed = (await read()).data;
  assert.deepEqual(renamed.sharedCategories, [
    { name: "Guides", otherNames: ["Handbook", "Docs"] },
  ]);
  assert.deepEqual(renamed.workspaces[0].pinnedCategories, ["Guides"]);
  // One Undo brings back the names, the list, and the pin.
  await browser.evaluate('document.querySelector(".toast-action").click()');
  await browser.waitFor(
    '[...document.querySelectorAll(".card h2")].some((h) => h.textContent === "Docs")',
  );
  const undone = (await read()).data;
  assert.deepEqual(undone.sharedCategories, [
    { name: "Docs", otherNames: ["Handbook"] },
  ]);
  assert.deepEqual(undone.workspaces[0].pinnedCategories, ["Docs"]);

  await openRename("Papers");
  await browser.evaluate(`(() => {
    document.querySelector('[name="rename-scope"][value="library"]').click();
    document.getElementById("rename-save").click();
  })()`);
  await browser.waitFor('!document.getElementById("rename-dialog").open');
  assert.deepEqual(await categoriesOf(), ["Papers", "Email", "Docs", "Docs"]);
  assert.equal((await read()).data.sharedCategories[0].name, "Docs");

  // Adding a page suggests the shared name, and keeps what was typed.
  const editor = await browser.evaluate(`(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", {
      key: ">", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true,
    }));
    [...document.querySelectorAll("#suggest .cmd-item")].find((c) =>
      c.textContent.includes("Add page")
    ).click();
    const input = document.getElementById("page-category");
    input.focus();
    input.value = "handbook";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return {
      hint: document.getElementById("page-category-hint").textContent,
      options: [...document.querySelectorAll("#page-category-listbox .cat-option-label")]
        .map((o) => o.textContent),
    };
  })()`);
  assert.deepEqual(editor, {
    hint: "Shared as “Docs”",
    options: ["Docs", 'Create "handbook" in Alpha'],
  });
  await browser.evaluate('document.getElementById("editor").close()');

  // The list adds, reports errors in place, and undoes without closing.
  await browser.evaluate(`(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", {
      key: ";", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true,
    }));
    [...document.querySelectorAll("#suggest .suggest-cmd")].find((c) =>
      c.textContent.includes("Shared categories")
    ).click();
    document.getElementById("shared-cats-add").click();
    document.getElementById("shared-cat-name").value = "handbook";
    document.getElementById("shared-cat-save").click();
  })()`);
  await browser.waitFor(
    'document.getElementById("shared-cat-error").textContent.includes("already another name")',
  );
  await browser.evaluate(`(() => {
    document.getElementById("shared-cat-name").value = "Email";
    document.getElementById("shared-cat-save").click();
  })()`);
  await browser.waitFor(
    'document.querySelectorAll("#shared-cats-list li").length === 2',
  );
  assert.equal(
    await browser.evaluate(
      'document.querySelector("#shared-cats-list li .login-card-sub").textContent',
    ),
    "2 pages in 1 library · Also Handbook",
  );
  await browser.evaluate(
    'document.querySelector("#shared-cats-status .link-btn").click()',
  );
  await browser.waitFor(
    'document.querySelectorAll("#shared-cats-list li").length === 1',
  );
  await browser.evaluate(
    'document.querySelector("#shared-cats-list li .button").click()',
  );
  await browser.waitFor('!document.getElementById("shared-cats-empty").hidden');
  const stopped = (await read()).data;
  assert.equal(stopped.sharedCategories, undefined);
  assert.deepEqual(
    stopped.tabs.map((tab) => tab.category),
    ["Papers", "Email", "Docs", "Docs"],
  );
});

Deno.test("E2E (Chromium): similar names merge, share, and stay declined", async () => {
  await using stack = new AsyncDisposableStack();
  const { homeDir, profileDir, appServer, chromePath } = await fixture(
    stack,
    true,
  );
  const libraryUrl = `${appServer.baseUrl}/api/library`;
  const read = () => fetch(libraryUrl).then((res) => res.json());
  const names = [
    ["alpha", "Docs"],
    ["beta", "Documentation"],
    ["beta", "Documentation"],
    ["alpha", "Email"],
    ["beta", "Mail"],
  ];
  const { version, token } = await read();
  const seeded = await fetch(libraryUrl, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-Library-Token": token },
    body: JSON.stringify({
      version,
      data: {
        schemaVersion: 1,
        workspaces: [
          { id: "alpha", name: "Alpha", archived: false },
          { id: "beta", name: "Beta", archived: false },
        ],
        groups: [],
        tabs: names.map(([workspaceId, category], n) => ({
          libraryId: String(n),
          workspaceId,
          category,
          groupId: -1,
          title: `Page ${n}`,
          url: `https://example.com/${n}`,
          tags: [],
        })),
      },
    }),
  });
  assert.equal(seeded.status, 200, await seeded.text());
  const browser = await launchHeadlessChrome(chromePath, profileDir, {
    homeDir,
  });
  stack.defer(() => browser.close());
  await browser.goto(`${appServer.baseUrl}/ws/all`);
  await browser.waitFor('document.querySelector(".card-menu-btn") !== null');
  const open = () =>
    browser.evaluate(`(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", {
        key: ">", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true,
      }));
      [...document.querySelectorAll("#suggest .cmd-item")].find((c) =>
        c.textContent.includes("Similar names")
      ).click();
    })()`);
  await open();
  await browser.waitFor(
    'document.querySelectorAll("#similar-names-list .name-row").length === 2',
  );
  // Merge Docs into Documentation, and keep Email and Mail apart.
  await browser.evaluate(`(() => {
    for (const row of document.querySelectorAll("#similar-names-list .name-row")) {
      if (row.textContent.includes("Mail")) row.querySelector("input").click();
    }
    document.getElementById("similar-names-apply").click();
  })()`);
  await browser.waitFor(
    '!document.getElementById("similar-names-dialog").open',
  );
  const merged = (await read()).data;
  assert.deepEqual(merged.tabs.map((tab) => tab.category), [
    "Documentation",
    "Documentation",
    "Documentation",
    "Email",
    "Mail",
  ]);
  assert.deepEqual(merged.sharedCategories, [
    { name: "Documentation", otherNames: ["Docs"] },
  ]);
  await open();
  await browser.waitFor(
    '!document.getElementById("similar-names-empty").hidden && document.getElementById("similar-names-dialog").open',
  );
  await browser.evaluate(
    'document.getElementById("similar-names-dialog").close()',
  );
  await browser.evaluate('document.querySelector(".toast-action").click()');
  await browser.waitFor(
    '[...document.querySelectorAll(".card h2")].some((h) => h.textContent === "Docs")',
  );
  assert.equal((await read()).data.sharedCategories, undefined);
});

Deno.test("E2E (Chromium): HTTPS and HTTP login forms in a real DOM", async () => {
  await using stack = new AsyncDisposableStack();
  const { homeDir, profileDir, mockServers, chromePath } = await fixture(stack);
  const browser = await launchHeadlessChrome(chromePath, profileDir, {
    homeDir,
  });
  stack.defer(() => browser.close());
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
});

Deno.test({
  name:
    "E2E (Chrome for Testing): staged extension saves a page, unlocks the native host, and fills on request",
  // Windows browsers find native hosts only through HKCU, and the test must
  // not replace the user's real registration.
  ignore: IS_WINDOWS,
}, async () => {
  await using stack = new AsyncDisposableStack();
  const { homeDir, profileDir, mockServers, appServer, chromePath } =
    await fixture(stack, true);
  const extensionId = "ppmheabhkegcboehdbhmcdcjbinklkfo";
  const passphrase = "synthetic extension master passphrase";
  const init = await runTablibrary(["vault", "init"], {
    homeDir,
    stdinText: `${passphrase}\n`,
  });
  assert(init.success, init.stderr);
  const stage = await runTablibrary([
    "extension",
    "update",
    "--port",
    String(appServer.port),
  ], { homeDir });
  assert(stage.success, stage.stderr);
  const host = await runTablibrary(["vault", "install-host"], { homeDir });
  assert(host.success, host.stderr);
  const hostFile = "com.nuewlabs.tablibrary.vault.json";
  const hostDir = join(profileDir, "NativeMessagingHosts");
  await Deno.mkdir(hostDir);
  await Deno.copyFile(
    join(
      homeDir,
      "Library",
      "Application Support",
      "Google",
      "Chrome",
      "NativeMessagingHosts",
      hostFile,
    ),
    join(hostDir, hostFile),
  );

  const extension = join(homeDir, "extension");
  const manifestPath = join(extension, "manifest.json");
  const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
  // Headless Chromium has no toolbar permission prompt. Grant only the fixture's
  // host in the disposable copy; the installed code and native host are real.
  manifest.permissions.push(...manifest.optional_permissions);
  delete manifest.optional_permissions;
  manifest.host_permissions = ["https://127.0.0.1/*"];
  await Deno.writeTextFile(manifestPath, JSON.stringify(manifest));

  const browser = await launchHeadlessChrome(chromePath, profileDir, {
    homeDir,
    extension,
  });
  stack.defer(() => browser.close());
  const loginUrl = `${mockServers.httpsOrigin}/login`;
  await browser.goto(loginUrl);
  const popupUrl = `chrome-extension://${extensionId}/popup.html`;
  const popup = await browser.newTab("about:blank");
  await browser.activate(loginUrl);
  await popup.goto(popupUrl);
  await popup.waitFor('!document.getElementById("pair-form").hidden');
  await popup.evaluate('document.getElementById("pair-form").requestSubmit()');
  await popup.waitFor('!document.getElementById("unlock-form").hidden');
  await popup.evaluate(`(() => {
        document.getElementById("unlock-pass").value = ${
    JSON.stringify(passphrase)
  };
        document.getElementById("unlock-form").requestSubmit();
      })()`);
  await popup.waitFor('!document.getElementById("logins-empty").hidden', 10000);
  await popup.evaluate('document.getElementById("logins-empty").click()');
  await popup.evaluate(`(() => {
        document.getElementById("login-user").value = "extension@example.test";
        document.getElementById("login-pass").value = "Synthetic-installed-extension-passphrase!";
        document.getElementById("login-form").requestSubmit();
      })()`);

  let app;
  for (let i = 0; i < 60; i++) {
    const tab = (await browser.targets()).find((target) =>
      target.type === "page" &&
      [appServer.baseUrl, `http://localhost:${appServer.port}`].includes(
        new URL(target.url).origin,
      )
    );
    if (tab) {
      app = await browser.connect(tab);
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert(app, "Saving a login for an unsaved page did not open TabLibrary.");
  await app.waitFor('document.getElementById("editor")?.open');
  assert.equal(
    await app.evaluate('document.getElementById("page-url").value'),
    loginUrl,
  );
  await app.evaluate('document.getElementById("editor-save").click()');
  await app.waitFor('!document.getElementById("editor").open');
  const fillPopup = await browser.newTab("about:blank");
  await fillPopup.addInitScript(`(() => {
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        let fail = true;
        chrome.runtime.sendMessage = (message, ...args) => {
          if (fail && message.type === "VAULT_BIND_PAGE") {
            fail = false;
            return Promise.resolve({ ok: false, error: "Synthetic bind failure" });
          }
          return send(message, ...args);
        };
      })()`);
  await browser.activate(loginUrl);
  await fillPopup.goto(popupUrl);
  await fillPopup.waitFor('!document.getElementById("link-retry").hidden');
  await fillPopup.evaluate('document.getElementById("link-retry").click()');
  await fillPopup.waitFor(
    'document.getElementById("status").textContent === "Page links are up to date."',
  );
  assert.deepEqual(
    await fillPopup.evaluate(
      `chrome.runtime.sendMessage({ type: "VAULT_LIST_ALL" })
        .then(({ entries }) => entries.map((entry) => entry.linkedPageIds.length))`,
    ),
    [1],
  );
  await fillPopup.waitFor(
    '[...document.querySelectorAll("#logins-list button")].some((b) => b.textContent === "Fill")',
  );
  assert.deepEqual(
    await fillPopup.evaluate(`(() => {
      const row = document.querySelector("#logins-list .row");
      return {
        hasAvatar: row.querySelector(".av") !== null,
        title: row.querySelector(".row-title")?.textContent,
        pills: [...row.querySelectorAll(".pill")].map((p) => p.textContent),
        sub: row.querySelector(".row-sub")?.textContent ?? null,
        iconLabels: [...row.querySelectorAll(".row-acts .icon-btn")].map((b) => b.getAttribute("aria-label")),
        iconNames: [...row.querySelectorAll(".row-acts .icon-btn svg")].map((s) => s.dataset.name),
      };
    })()`),
    {
      hasAvatar: false,
      title: "extension@example.test",
      pills: [],
      sub: null,
      iconLabels: ["Copy username", "Copy password", "Edit login"],
      iconNames: ["copy", "key", "edit"],
    },
  );
  await fillPopup.evaluate(
    '[...document.querySelectorAll("#logins-list button")].find((b) => b.textContent === "Fill").click()',
  );
  await browser.waitFor(
    'document.getElementById("password").value === "Synthetic-installed-extension-passphrase!"',
  );
  assert.equal(
    await browser.evaluate('document.getElementById("email").value'),
    "extension@example.test",
  );
  assert.equal(
    await browser.evaluate("globalThis.__loginState.submitted"),
    false,
  );
  await fillPopup.waitFor('!document.getElementById("notes-empty").hidden');
  await fillPopup.evaluate('document.getElementById("notes-empty").click()');
  await fillPopup.waitFor('!document.getElementById("notes-form").hidden');
  const noteText = "\n## Extension note\n- [ ] Review this page.\n";
  await fillPopup.evaluate(`(() => {
    document.getElementById("notes-editor").value = ${JSON.stringify(noteText)};
    document.getElementById("notes-form").requestSubmit();
  })()`);
  await fillPopup.waitFor(
    'document.getElementById("status").textContent === "Note saved."',
  );
  assert.equal(
    await fillPopup.evaluate(
      'document.getElementById("notes-text").textContent',
    ),
    noteText.trim(),
  );

  await fillPopup.evaluate(`(() => {
    document.getElementById("notes-edit").click();
    document.getElementById("notes-editor").value = "Cancelled draft";
    document.getElementById("notes-cancel").click();
  })()`);
  assert.equal(
    await fillPopup.evaluate(
      'document.getElementById("notes-text").textContent',
    ),
    noteText.trim(),
  );
  assert.equal(
    await fillPopup.evaluate('document.getElementById("lock-btn").title'),
    "Lock vault",
  );
  await fillPopup.evaluate('document.getElementById("lock-btn").click()');
  await fillPopup.waitFor('!document.getElementById("locked-sec").hidden');
  assert.equal(
    await fillPopup.evaluate('document.getElementById("lock-btn").title'),
    "Unlock vault",
  );
  await fillPopup.evaluate(`(() => {
    document.getElementById("notes-edit").click();
    document.getElementById("notes-editor").value = "Saved while the vault is locked.";
    document.getElementById("notes-form").requestSubmit();
  })()`);
  await fillPopup.waitFor(
    'document.getElementById("status").textContent === "Note saved."',
  );
  const libraryUrl = `${appServer.baseUrl}/api/library`;
  const { data, version, token } = await fetch(libraryUrl).then((res) =>
    res.json()
  );
  assert.equal(data.tabs[0].notesMarkdown, "Saved while the vault is locked.");
  await fillPopup.evaluate(`(() => {
    document.getElementById("notes-edit").click();
    document.getElementById("notes-editor").value = "Keep this unsaved draft.";
  })()`);
  data.tabs[0].notesMarkdown = "Edited in the app.";
  const changed = await fetch(libraryUrl, {
    method: "PUT",
    headers: { "X-Library-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify({ data, version }),
  });
  assert.equal(changed.status, 200, await changed.text());
  await fillPopup.evaluate(
    'document.getElementById("notes-form").requestSubmit()',
  );
  await fillPopup.waitFor(
    'document.getElementById("status").textContent.includes("changed elsewhere")',
  );
  assert.deepEqual(
    await fillPopup.evaluate(`({
      editing: !document.getElementById("notes-form").hidden,
      draft: document.getElementById("notes-editor").value,
      saveDisabled: document.getElementById("notes-save").disabled,
    })`),
    { editing: true, draft: "Keep this unsaved draft.", saveDisabled: false },
  );
  const current = await fetch(libraryUrl).then((res) => res.json());
  assert.equal(current.data.tabs[0].notesMarkdown, "Edited in the app.");
});

Deno.test("E2E (Chromium): controlled, multi-step, shadow DOM, and HTTP login forms", async () => {
  await using stack = new AsyncDisposableStack();
  const { homeDir, profileDir, mockServers, chromePath } = await fixture(stack);
  const browser = await launchHeadlessChrome(chromePath, profileDir, {
    homeDir,
  });
  stack.defer(() => browser.close());
  const fillFnSrc = fillCredentialsInDocument.toString();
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

  // 4. Ambiguous 2-password change-password page -> Fill must refuse, while Detect captures new_password
  const detectFnSrc = detectLoginFormInDocument.toString();
  await browser.goto(`${mockServers.httpsOrigin}/change-password`);
  const ambig = await browser.evaluate(`(() => {
      const fill = ${fillFnSrc};
      const detect = ${detectFnSrc};
      const outcome = fill(${
    JSON.stringify(mockServers.httpsOrigin)
  }, "ops@acme.example", "Synthetic-Pass-144bit!");
      const curBefore = document.getElementById("cur-pass").value;
      const nextBefore = document.getElementById("new-pass").value;
      document.getElementById("cur-pass").value = "Old-Pass-111!";
      document.getElementById("new-pass").value = "Rotated-New-Pass-222!";
      const detectedChange = detect(${JSON.stringify(mockServers.httpsOrigin)});
      return { outcome, cur: curBefore, next: nextBefore, detectedChange };
    })()`);
  assert.equal(ambig.outcome.ok, false);
  assert.equal(ambig.cur, "");
  assert.equal(ambig.next, "");
  assert.equal(ambig.detectedChange.isPasswordChange, true);
  assert.equal(ambig.detectedChange.typedPassword, "Rotated-New-Pass-222!");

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

  // 6. Non-<form> SPA + Shadow DOM login page -> fills AND detects typed credentials (Option A)
  await browser.goto(`${mockServers.httpsOrigin}/login-spa-shadow`);
  const spaShadow = await browser.evaluate(`(() => {
      const fill = ${fillFnSrc};
      const detect = ${detectFnSrc};
      const before = detect(${JSON.stringify(mockServers.httpsOrigin)});
      const outcome = fill(${
    JSON.stringify(mockServers.httpsOrigin)
  }, "shadow-user", "Shadow-Secret-77!");
      const after = detect(${JSON.stringify(mockServers.httpsOrigin)});
      return { before, outcome, after, values: window.__readShadowValues() };
    })()`);
  assert.equal(spaShadow.before.hasLoginForm, true);
  assert.deepEqual(spaShadow.outcome, {
    ok: true,
    filledUsername: true,
    filledPassword: true,
  });
  assert.deepEqual(spaShadow.values, {
    id: "shadow-user",
    secret: "Shadow-Secret-77!",
  });
  assert.equal(spaShadow.after.typedUsername, "shadow-user");
  assert.equal(spaShadow.after.typedPassword, "Shadow-Secret-77!");
});

Deno.test("E2E (Chromium): organize with copy and paste, review, and undo", async () => {
  await using stack = new AsyncDisposableStack();
  const { homeDir, profileDir, appServer, chromePath } = await fixture(
    stack,
    true,
  );
  const libraryUrl = `${appServer.baseUrl}/api/library`;
  const read = () => fetch(libraryUrl).then((res) => res.json());
  const page = (id, workspaceId, category = "Inbox", url = null) => ({
    libraryId: id,
    workspaceId,
    category,
    groupId: -1,
    title: `Page ${id}`,
    url: url || `https://${id}.example/?token=private`,
    tags: [],
  });
  const { version, token } = await read();
  const seeded = await fetch(libraryUrl, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-Library-Token": token },
    body: JSON.stringify({
      version,
      data: {
        schemaVersion: 1,
        workspaces: [
          { id: "alpha", name: "Alpha", archived: false },
          { id: "beta", name: "Beta", archived: false },
          { id: "quiet", name: "Quiet", archived: false, keepOutOfAi: true },
        ],
        sharedCategories: [{ name: "Email" }],
        groups: [],
        tabs: [
          ...["a1", "a2", "a3"].map((id) => page(id, "alpha")),
          ...["b1", "b2", "b3"].map((id) => page(id, "beta")),
          page(
            "a1-again",
            "alpha",
            "Inbox",
            "https://a1.example/?token=private",
          ),
          page("q1", "quiet"),
        ],
      },
    }),
  });
  assert.equal(seeded.status, 200, await seeded.text());
  const browser = await launchHeadlessChrome(chromePath, profileDir, {
    homeDir,
  });
  stack.defer(() => browser.close());
  const click = (id) =>
    browser.evaluate(`document.getElementById("${id}").click()`);
  const text = (id) =>
    browser.evaluate(`document.getElementById("${id}").textContent`);

  await browser.goto(`${appServer.baseUrl}/organize`);
  // Continue is enabled in the page itself, so wait for the counts instead.
  await browser.waitFor(
    'document.getElementById("org-found").textContent.includes("found")',
  );
  assert.match(await text("org-found"), /1 exact duplicate found without AI/);
  // The library kept out of AI has a new page, but none is counted.
  assert.match(await text("org-pages-note"), /^6 pages/);
  assert.doesNotMatch(await text("org-sample"), /private|q1/);

  await click("org-continue");
  await browser.waitFor('!document.getElementById("org-run").hidden');
  assert.match(
    await browser.evaluate("location.pathname"),
    /^\/organize\/[0-9a-f-]+$/,
  );
  // The setup to paste reaches this library, and the connection shows up.
  assert.match(await text("org-client"), /No AI app has connected yet/);
  await click("org-connect");
  await browser.waitFor('document.getElementById("connect-ai-dialog").open');
  const { command, args } =
    JSON.parse(await text("connect-ai-setup")).mcpServers.tablibrary;
  const mcp = programCommand(command, args, {
    stdin: "piped",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const input = mcp.stdin.getWriter();
  for (
    const message of [
      { method: "initialize", params: { clientInfo: { name: "Test App" } } },
      { method: "tools/call", params: { name: "next_organize_batch" } },
    ].map((item, n) => ({ jsonrpc: "2.0", id: n, ...item }))
  ) {
    await input.write(new TextEncoder().encode(JSON.stringify(message) + "\n"));
  }
  await input.close();
  const { stdout } = await mcp.output();
  assert.match(new TextDecoder().decode(stdout), /Page a1/);
  await browser.waitFor(
    'document.getElementById("connect-ai-status").textContent.includes("Test App last connected today")',
  );
  await browser.evaluate(
    'document.getElementById("connect-ai-dialog").close()',
  );
  await click("org-use-paste");
  await browser.waitFor('!document.getElementById("org-paste").hidden');
  assert.match(await text("org-batch-title"), /^Alpha · next 3 pages/);
  const reply = async (pages) => {
    await browser.evaluate(
      `document.getElementById("org-reply").value = ${
        JSON.stringify("Here:\n```json\n" + JSON.stringify({ pages }) + "\n```")
      }`,
    );
    await click("org-check-reply");
  };
  await reply([
    { id: "p1", category: "email" },
    { id: "p2", category: "Launch", tags: ["Plan"] },
    { id: "p3", category: 7 },
  ]);
  await browser.waitFor(
    'document.getElementById("org-reply-result").textContent.includes("could not be used")',
  );
  assert.match(await text("org-batch-title"), /^Alpha · next 1 page/);
  await reply([{ id: "p3", category: "Launch" }]);
  await browser.waitFor(
    'document.getElementById("org-batch-title").textContent.startsWith("Beta")',
  );

  // The run is still there after a reload.
  await browser.goto(`${appServer.baseUrl}/ws/all`);
  await browser.goto(`${appServer.baseUrl}/organize`);
  await browser.waitFor('!document.getElementById("org-open-run").hidden');
  assert.match(await text("org-open-run-text"), /3 of 6 pages/);
  await click("org-resume");
  await browser.waitFor('!document.getElementById("org-run").hidden');
  await click("org-use-paste");
  await browser.waitFor('!document.getElementById("org-paste").hidden');
  await reply([
    { id: "p4", category: "Launch" },
    { id: "p5", category: null },
    { id: "p6", remove: true, reason: "Blank page" },
  ]);
  await browser.waitFor('!document.getElementById("org-review").hidden');
  const groups = await browser.evaluate(
    `[...document.querySelectorAll("#org-review-groups .org-group summary")].map((s) => ({
      title: s.querySelector(".org-group-title").textContent,
      checked: s.querySelector("input")?.checked ?? null,
      choice: s.querySelector("select")?.value ?? null,
    }))`,
  );
  assert.deepEqual(groups, [
    { title: "Launch", checked: true, choice: "shared" },
    { title: "Email", checked: true, choice: null },
    { title: "Remove exact duplicates", checked: true, choice: null },
    { title: "Remove pages the AI suggests", checked: false, choice: null },
    { title: "No clear fit", checked: null, choice: null },
  ]);
  // Leave one page of the new category where it is.
  await browser.evaluate(
    `document.querySelector("#org-review-groups .org-group").open = true`,
  );
  await browser.waitFor(
    'document.querySelectorAll("#org-review-groups .org-group-pages input").length === 3',
  );
  await browser.evaluate(
    `document.querySelector("#org-review-groups .org-group-pages input").click()`,
  );
  assert.equal(await text("org-apply"), "Apply 4 changes");
  await click("org-apply");
  await browser.waitFor('!document.getElementById("organize-dialog").open');

  const categories = async () =>
    Object.fromEntries(
      (await read()).data.tabs.map((tab) => [tab.libraryId, tab.category]),
    );
  const applied = await read();
  assert.deepEqual(applied.data.sharedCategories.map((c) => c.name), [
    "Email",
    "Launch",
  ]);
  const after = await categories();
  assert.equal(Object.keys(after).length, 7);
  assert.equal(
    Object.values(after).filter((name) => name === "Launch").length,
    2,
  );
  assert.equal(after.b2, "Inbox");
  assert.equal(after.b3, "Inbox");
  await browser.waitFor(
    '[...document.querySelectorAll("#toast button, .toast button")].some((b) => b.textContent === "Undo")',
  );
  await browser.evaluate(
    `[...document.querySelectorAll("#toast button, .toast button")].find((b) => b.textContent === "Undo").click()`,
  );
  await browser.waitFor(
    `fetch("/api/library").then((r) => r.json()).then((r) => r.data.tabs.length === 8 && r.data.tabs.every((t) => t.category === "Inbox"))`,
  );
});
