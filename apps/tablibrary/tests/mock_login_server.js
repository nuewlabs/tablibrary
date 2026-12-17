// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Reusable local HTTPS + HTTP mock login server for E2E and manual autofill testing.
 *
 * Run standalone for manual Chrome extension testing:
 *   deno run --allow-read --allow-write --allow-net=127.0.0.1 --allow-run=/bin/bash \
 *     apps/tablibrary/tests/mock_login_server.js
 * On Windows, use `--allow-run` (needs `openssl` on PATH or Git for Windows).
 */

import { join } from "node:path";
import { opensslProgram, programCommand } from "./platform.js";

function htmlPage(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  body { font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f3f4f8; color: #1a1f36; margin: 0; padding: 32px; display: grid; place-items: center; min-height: 100vh; box-sizing: border-box; }
  .card { width: min(380px, 100%); background: #fff; border: 1px solid #e7e9f1; border-radius: 14px; padding: 24px; box-shadow: 0 4px 16px #1a1f3612; }
  h1 { margin: 0 0 6px; font-size: 18px; }
  p.sub { margin: 0 0 16px; color: #5f6680; font-size: 13px; }
  label { display: block; font-size: 12.5px; font-weight: 600; color: #5f6680; margin-bottom: 12px; }
  input { display: block; width: 100%; height: 36px; margin-top: 4px; padding: 0 10px; border: 1px solid #d7dbe7; border-radius: 8px; box-sizing: border-box; font: inherit; }
  button { width: 100%; height: 38px; border: 0; border-radius: 9px; background: #5b4fe0; color: #fff; font: 600 14px inherit; cursor: pointer; }
  .log { margin-top: 14px; padding: 8px 10px; border-radius: 8px; background: #f6f7fb; border: 1px solid #e7e9f1; font: 12px/1.4 ui-monospace, Menlo, monospace; color: #5f6680; }
  .nav { margin-top: 14px; display: flex; flex-wrap: wrap; gap: 10px; font-size: 12px; }
  .nav a { color: #5b4fe0; text-decoration: none; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<div class="card">
${body}
<nav class="nav">
  <a href="/login">Standard</a>
  <a href="/login-two-step">Two-Step</a>
  <a href="/login-controlled">Controlled</a>
  <a href="/change-password">Ambiguous (2 pw)</a>
</nav>
</div>
</body>
</html>`;
}

const STANDARD_LOGIN_HTML = htmlPage(
  "Acme Portal — Sign In",
  `<h1>Acme Portal Sign In</h1>
<p class="sub">Synthetic local test login page (includes hidden honeypot and disabled fields).</p>
<form id="login-form" method="post" action="/login">
  <input id="honeypot-user" type="text" name="username" hidden>
  <input id="disabled-pass" type="password" name="disabled_password" disabled>
  <label>Work email
    <input id="email" name="email" type="email" autocomplete="username" placeholder="ops@acme.example">
  </label>
  <label>Password
    <input id="password" name="password" type="password" autocomplete="current-password" placeholder="Password">
  </label>
  <button id="submit-btn" type="submit">Sign in</button>
</form>
<div id="event-log" class="log">Ready (not submitted)</div>
<script>
  window.__loginState = { inputEvents: 0, changeEvents: 0, submitted: false };
  for (const id of ["email", "password"]) {
    const el = document.getElementById(id);
    el.addEventListener("input", () => {
      window.__loginState.inputEvents++;
      document.getElementById("event-log").textContent =
        "Filled events: input=" + window.__loginState.inputEvents + " change=" + window.__loginState.changeEvents + " submitted=" + window.__loginState.submitted;
    });
    el.addEventListener("change", () => {
      window.__loginState.changeEvents++;
      document.getElementById("event-log").textContent =
        "Filled events: input=" + window.__loginState.inputEvents + " change=" + window.__loginState.changeEvents + " submitted=" + window.__loginState.submitted;
    });
  }
  document.getElementById("login-form").addEventListener("submit", (e) => {
    e.preventDefault();
    window.__loginState.submitted = true;
    document.getElementById("event-log").textContent = "Submitted manually";
  });
</script>`,
);

const TWO_STEP_LOGIN_HTML = htmlPage(
  "Acme Portal — Two-Step Sign In",
  `<h1>Two-Step Sign In</h1>
<p class="sub">Step 1 asks for email; Step 2 reveals the password field on the same origin.</p>
<form id="step-form">
  <label id="step1-wrap">Work email
    <input id="step-email" name="username" type="email" autocomplete="username">
  </label>
  <label id="step2-wrap" hidden>Password
    <input id="step-password" name="password" type="password" autocomplete="current-password">
  </label>
  <button id="continue-btn" type="button">Continue</button>
</form>
<script>
  window.__twoStep = { step: 1, submitted: false };
  document.getElementById("continue-btn").addEventListener("click", () => {
    window.__twoStep.step = 2;
    document.getElementById("step1-wrap").hidden = true;
    document.getElementById("step2-wrap").hidden = false;
    document.getElementById("continue-btn").textContent = "Sign in";
  });
  document.getElementById("step-form").addEventListener("submit", (e) => {
    e.preventDefault();
    window.__twoStep.submitted = true;
  });
</script>`,
);

const CONTROLLED_LOGIN_HTML = htmlPage(
  "Acme Portal — Controlled Inputs",
  `<h1>Framework-Style Controlled Login</h1>
<p class="sub">Tracks values only through native input/change events (like React/Vue).</p>
<form id="ctrl-form">
  <label>Account
    <input id="ctrl-user" name="login" type="text" autocomplete="username">
  </label>
  <label>Password
    <input id="ctrl-pass" name="password" type="password" autocomplete="current-password">
  </label>
  <button type="submit">Sign in</button>
</form>
<div id="ctrl-state" class="log">user="" passLen=0</div>
<script>
  window.__controlled = { user: "", pass: "", submitted: false };
  function sync() {
    document.getElementById("ctrl-state").textContent =
      'user="' + window.__controlled.user + '" passLen=' + window.__controlled.pass.length;
  }
  document.getElementById("ctrl-user").addEventListener("input", (e) => {
    window.__controlled.user = e.target.value;
    sync();
  });
  document.getElementById("ctrl-pass").addEventListener("input", (e) => {
    window.__controlled.pass = e.target.value;
    sync();
  });
  document.getElementById("ctrl-form").addEventListener("submit", (e) => {
    e.preventDefault();
    window.__controlled.submitted = true;
  });
</script>`,
);

const CHANGE_PASSWORD_HTML = htmlPage(
  "Acme Portal — Change Password",
  `<h1>Change Password (Ambiguous Form)</h1>
<p class="sub">Two visible password inputs; autofill must refuse to guess.</p>
<form id="chg-form">
  <label>Current password
    <input id="cur-pass" name="current_password" type="password">
  </label>
  <label>New password
    <input id="new-pass" name="new_password" type="password">
  </label>
  <button type="submit">Update password</button>
</form>`,
);

const SPA_SHADOW_HTML = htmlPage(
  "Acme Portal — SPA Shadow DOM Login",
  `<h1>SPA Shadow DOM Login (No &lt;form&gt; Tag)</h1>
<p class="sub">Inputs live inside an open ShadowRoot with generic attributes and no wrapping &lt;form&gt;.</p>
<div id="shadow-host"></div>
<script>
  const host = document.getElementById("shadow-host");
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = \`
    <div style="display:flex;flex-direction:column;gap:10px">
      <input id="spa-id" type="text" placeholder="Enter ID">
      <input id="spa-secret" type="password" placeholder="Secret">
      <button id="spa-go" type="button">Continue</button>
    </div>
  \`;
  window.__readShadowValues = () => ({
    id: shadow.getElementById("spa-id").value,
    secret: shadow.getElementById("spa-secret").value,
  });
</script>`,
);

function handleRequest(req) {
  const path = new URL(req.url).pathname;
  const headers = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  };
  if (path === "/" || path === "/login") {
    return new Response(STANDARD_LOGIN_HTML, { status: 200, headers });
  }
  if (path === "/login-two-step") {
    return new Response(TWO_STEP_LOGIN_HTML, { status: 200, headers });
  }
  if (path === "/login-controlled") {
    return new Response(CONTROLLED_LOGIN_HTML, { status: 200, headers });
  }
  if (path === "/change-password") {
    return new Response(CHANGE_PASSWORD_HTML, { status: 200, headers });
  }
  if (path === "/login-spa-shadow") {
    return new Response(SPA_SHADOW_HTML, { status: 200, headers });
  }
  return new Response("Not found", { status: 404 });
}

async function generateSelfSignedCert(dir) {
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  const cmd = programCommand(await opensslProgram(), [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-subj",
    "/CN=127.0.0.1",
    "-addext",
    "subjectAltName=IP:127.0.0.1,DNS:localhost",
  ], {
    stdout: "null",
    stderr: "piped",
  });
  const res = await cmd.output();
  if (!res.success) {
    throw new Error(
      `Failed to generate self-signed TLS cert: ${
        new TextDecoder().decode(res.stderr)
      }`,
    );
  }
  return {
    key: await Deno.readTextFile(keyPath),
    cert: await Deno.readTextFile(certPath),
  };
}

export async function startMockLoginServers({
  httpsPort = 0,
  httpPort = 0,
} = {}) {
  const certDir = await Deno.makeTempDir({ prefix: "tablibrary-mock-tls-" });
  const { key, cert } = await generateSelfSignedCert(certDir);

  let resolvedHttpsPort = httpsPort;
  let resolvedHttpPort = httpPort;

  const httpsServer = Deno.serve(
    {
      hostname: "127.0.0.1",
      port: httpsPort,
      cert,
      key,
      onListen({ port }) {
        resolvedHttpsPort = port;
      },
    },
    handleRequest,
  );

  const httpServer = Deno.serve(
    {
      hostname: "127.0.0.1",
      port: httpPort,
      onListen({ port }) {
        resolvedHttpPort = port;
      },
    },
    handleRequest,
  );

  return {
    httpsPort: resolvedHttpsPort,
    httpPort: resolvedHttpPort,
    httpsOrigin: `https://127.0.0.1:${resolvedHttpsPort}`,
    httpOrigin: `http://127.0.0.1:${resolvedHttpPort}`,
    async close() {
      await Promise.all([httpsServer.shutdown(), httpServer.shutdown()]);
      await Deno.remove(certDir, { recursive: true }).catch(() => {});
    },
  };
}

if (import.meta.main) {
  const servers = await startMockLoginServers({
    httpsPort: 9443,
    httpPort: 9080,
  });
  console.log(`Mock HTTPS login server: ${servers.httpsOrigin}/login`);
  console.log(`  Two-step:   ${servers.httpsOrigin}/login-two-step`);
  console.log(`  Controlled: ${servers.httpsOrigin}/login-controlled`);
  console.log(`  Ambiguous:  ${servers.httpsOrigin}/change-password`);
  console.log(`Mock HTTP downgrade:     ${servers.httpOrigin}/login`);
  console.log("Press Ctrl+C to stop.");
}
