// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DEMO_LIBRARY = join(ROOT, "ops/store/demo-library.json");
const DEFAULT_BINARY = join(ROOT, "apps/tablibrary/target/release/tablibrary");
const DEFAULT_OUTPUT = join(ROOT, "ops/store/assets");

function option(name, fallback) {
  const index = Deno.args.indexOf(name);
  return index < 0 ? fallback : Deno.args[index + 1];
}

async function waitFor(read, description, attempts = 80) {
  for (let index = 0; index < attempts; index++) {
    try {
      const value = await read();
      if (value) return value;
    } catch {
      // The service and browser create their readiness files after startup.
    }
    await new Promise((resolve) => setTimeout(resolve, 125));
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

function connectDevTools(url) {
  const socket = new WebSocket(url);
  let nextId = 0;
  const pending = new Map();
  const opened = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("DevTools connection timed out.")),
      5000,
    );
    socket.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    socket.onerror = () => {
      clearTimeout(timer);
      reject(new Error("Could not connect to Chrome DevTools."));
    };
  });
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    if (!pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  };
  return {
    socket,
    async send(method, params = {}) {
      await opened;
      const id = ++nextId;
      const result = new Promise((resolve, reject) =>
        pending.set(id, { resolve, reject })
      );
      socket.send(JSON.stringify({ id, method, params }));
      return await result;
    },
    close() {
      for (const { reject } of pending.values()) {
        reject(new Error("DevTools closed."));
      }
      pending.clear();
      socket.close();
    },
  };
}

async function run(command, args) {
  const result = await new Deno.Command(command, {
    args,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) {
    throw new Error(
      `${command} failed: ${
        new TextDecoder().decode(result.stderr) ||
        new TextDecoder().decode(result.stdout)
      }`,
    );
  }
}

async function stopChild(child) {
  if (!child) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // The process may have exited after the last readiness check.
  }
  await child.status.catch(() => {});
}

async function findChrome() {
  const candidates = [
    Deno.env.get("TABLIBRARY_CHROMIUM"),
    "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if ((await Deno.stat(candidate)).isFile) return candidate;
    } catch {
      // Try the next installed Chromium browser.
    }
  }
  throw new Error(
    "Chrome is required. Set TABLIBRARY_CHROMIUM to its executable path.",
  );
}

async function stageOrganizationPlan(binary, homeDir, port) {
  const child = new Deno.Command(binary, {
    args: [
      "mcp",
      "--db",
      join(homeDir, "tablibrary.db"),
      "--port",
      String(port),
    ],
    env: { ...Deno.env.toObject(), HOME: homeDir, TABLIBRARY_HOME: homeDir },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const messages = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "stage_organization_plan",
        arguments: {
          workspaceId: "platform-engineering",
          summary:
            "Group the launch references and keep the Rust API guidance easy to find.",
          includeExactDuplicates: false,
          updates: [
            {
              libraryId: "demo-platform-02",
              category: "Rust",
              tags: ["rust", "api", "design"],
            },
            {
              libraryId: "demo-platform-11",
              category: "Rust",
              tags: ["rust", "errors", "reviewed"],
            },
          ],
          removals: [
            {
              libraryId: "demo-platform-12",
              duplicateOf: "demo-platform-11",
              reason:
                "Same Rust error handling guide; tracking parameters differ.",
            },
          ],
        },
      },
    },
  ];
  const writer = child.stdin.getWriter();
  await writer.write(
    new TextEncoder().encode(
      messages.map((message) => JSON.stringify(message)).join("\n") + "\n",
    ),
  );
  await writer.close();
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.status,
  ]);
  if (!status.success) {
    throw new Error(`Could not stage the demo review plan: ${stderr}`);
  }
  const reply = stdout.split("\n").filter(Boolean).map((line) =>
    JSON.parse(line)
  ).find((message) => message.id === 2);
  if (reply?.error) {
    throw new Error(
      `Could not stage the demo review plan: ${reply.error.message}`,
    );
  }
  const text = reply?.result?.content?.find((item) => item.type === "text")
    ?.text;
  if (!text) throw new Error("The demo review plan returned no result.");
  const result = JSON.parse(text);
  if (!result.reviewUrl) {
    throw new Error("The demo review plan returned no review URL.");
  }
  return result;
}

async function imageDimensions(path) {
  const result = await new Deno.Command("sips", {
    args: ["-g", "pixelWidth", "-g", "pixelHeight", path],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) {
    throw new Error(`Could not inspect image dimensions: ${path}`);
  }
  const text = new TextDecoder().decode(result.stdout);
  const width = Number(text.match(/pixelWidth:\s*(\d+)/)?.[1]);
  const height = Number(text.match(/pixelHeight:\s*(\d+)/)?.[1]);
  return { width, height };
}

async function writeCapture(
  browser,
  baseName,
  outputDir,
  { width = 1280, height = 800 } = {},
) {
  const captured = await browser.send("Page.captureScreenshot", {
    format: "png",
    fromSurface: true,
    captureBeyondViewport: false,
  });
  const rawPath = join(outputDir, `${baseName}-source.png`);
  const raw = Uint8Array.from(
    atob(captured.data),
    (char) => char.charCodeAt(0),
  );
  await Deno.writeFile(rawPath, raw);

  const retinaPath = join(outputDir, `${baseName}-retina.jpg`);
  const storePath = join(outputDir, `${baseName}.jpg`);
  await run("sips", [
    "-s",
    "format",
    "jpeg",
    "-s",
    "formatOptions",
    "90",
    rawPath,
    "--out",
    retinaPath,
  ]);
  await run("sips", [
    "-s",
    "format",
    "jpeg",
    "-s",
    "formatOptions",
    "88",
    "-z",
    String(height),
    String(width),
    rawPath,
    "--out",
    storePath,
  ]);
  const retinaSize = await imageDimensions(retinaPath);
  const storeSize = await imageDimensions(storePath);
  if (retinaSize.width !== width * 2 || retinaSize.height !== height * 2) {
    throw new Error(
      `${retinaPath} must be ${width * 2}×${
        height * 2
      }, got ${retinaSize.width}×${retinaSize.height}.`,
    );
  }
  if (storeSize.width !== width || storeSize.height !== height) {
    throw new Error(
      `${storePath} must be ${width}×${height}, got ${storeSize.width}×${storeSize.height}.`,
    );
  }
  await Deno.remove(rawPath);
  console.log(`Captured ${baseName} (${width}×${height} and 2×).`);
}

const binary = resolve(option("--binary", DEFAULT_BINARY));
const outputDir = resolve(option("--output", DEFAULT_OUTPUT));
const chromePath = await findChrome();
if (!(await Deno.stat(binary)).isFile) {
  throw new Error(
    `TabLibrary binary not found at ${binary}. Build it with cargo first.`,
  );
}

const tempDir = await Deno.makeTempDir({ prefix: "tablibrary-demo-capture-" });
const homeDir = join(tempDir, "home");
const profileDir = join(tempDir, "chrome-profile");
await Deno.mkdir(homeDir, { recursive: true });
await Deno.mkdir(profileDir, { recursive: true });
await Deno.mkdir(outputDir, { recursive: true });

let server;
let chrome;
let browser;
try {
  server = new Deno.Command(binary, {
    args: ["serve", "--port", "0", "--seed", DEMO_LIBRARY],
    env: { ...Deno.env.toObject(), HOME: homeDir, TABLIBRARY_HOME: homeDir },
    stdout: "null",
    stderr: "piped",
  }).spawn();

  const runtime = await waitFor(async () => {
    const state = JSON.parse(
      await Deno.readTextFile(join(homeDir, "runtime.json")),
    );
    const response = await fetch(`http://127.0.0.1:${state.port}/api/health`);
    if (!response.ok) return null;
    await response.body?.cancel();
    return state;
  }, "the seeded TabLibrary server");
  const baseUrl = `http://127.0.0.1:${runtime.port}`;

  chrome = new Deno.Command(chromePath, {
    args: [
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--disable-background-networking",
      "--disable-sync",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    env: { ...Deno.env.toObject(), HOME: homeDir },
    stdout: "null",
    stderr: "null",
  }).spawn();

  const devToolsUrl = await waitFor(async () => {
    const activePortPath = join(profileDir, "DevToolsActivePort");
    const activePort = (await Deno.readTextFile(activePortPath)).split("\n")[0];
    return activePort ? `http://127.0.0.1:${activePort}` : null;
  }, "Chrome DevTools");
  const target = await waitFor(async () => {
    const response = await fetch(`${devToolsUrl}/json/list`);
    const targets = await response.json();
    return targets.find((item) =>
      item.type === "page" && item.webSocketDebuggerUrl
    );
  }, "a Chrome page");
  browser = connectDevTools(target.webSocketDebuggerUrl);
  await browser.send("Page.enable");
  await browser.send("Runtime.enable");
  await browser.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 800,
    deviceScaleFactor: 2,
    mobile: false,
  });

  const notesUrl = new URL(`${baseUrl}/ws/personal-learning`);
  notesUrl.searchParams.set("add", "1");
  notesUrl.searchParams.set(
    "url",
    "https://web.stanford.edu/~ouster/cgi-bin/book.php",
  );
  notesUrl.searchParams.set("title", "A Philosophy of Software Design");
  notesUrl.searchParams.set("pane", "notes");
  const captures = [
    {
      name: "01-dashboard-platform-engineering",
      url: `${baseUrl}/ws/platform-engineering`,
    },
    {
      name: "02-search-github-docs",
      url: `${baseUrl}/ws/platform-engineering?q=${
        encodeURIComponent("site:github.com #docs")
      }`,
    },
    {
      name: "03-dashboard-product-launch",
      url: `${baseUrl}/ws/product-launch`,
    },
    {
      name: "04-dashboard-personal-learning",
      url: `${baseUrl}/ws/personal-learning`,
    },
    {
      name: "05-running-markdown-notes",
      url: notesUrl.toString(),
      readyExpression: "!document.querySelector('#notes-backdrop')?.hidden",
    },
  ];

  for (
    const capture of [
      ...captures,
      { ...captures[0], name: "11-dashboard-wide", width: 1440, height: 900 },
      { ...captures[0], name: "12-dashboard-dark", scheme: "dark" },
      {
        ...captures[0],
        name: "13-dashboard-wide-dark",
        width: 1440,
        height: 900,
        scheme: "dark",
      },
    ]
  ) {
    await browser.send("Emulation.setDeviceMetricsOverride", {
      width: capture.width ?? 1280,
      height: capture.height ?? 800,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await browser.send("Emulation.setEmulatedMedia", {
      features: [{
        name: "prefers-color-scheme",
        value: capture.scheme ?? "light",
      }],
    });
    await browser.send("Page.navigate", { url: capture.url });
    await waitFor(async () => {
      const result = await browser.send("Runtime.evaluate", {
        expression: capture.readyExpression ??
          "document.querySelector('#q') && document.querySelector('#status')?.textContent !== 'Loading…'",
        returnByValue: true,
      });
      return result.result?.value === true;
    }, `dashboard ${capture.name}`);
    await new Promise((resolve) => setTimeout(resolve, 900));
    await writeCapture(browser, capture.name, outputDir, capture);
  }
  await browser.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "light" }],
  });

  const cardCaptures = [
    {
      name: "06-open-graph-card",
      file: "social-card.html",
      width: 1280,
      height: 640,
    },
    {
      name: "07-store-promo-tile",
      file: "promo-tile.html",
      width: 440,
      height: 280,
    },
  ];
  for (const card of cardCaptures) {
    await browser.send("Emulation.setDeviceMetricsOverride", {
      width: card.width,
      height: card.height,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await browser.send("Page.navigate", {
      url: pathToFileURL(join(ROOT, "ops/store", card.file)).href,
    });
    await waitFor(async () => {
      const result = await browser.send("Runtime.evaluate", {
        expression:
          "document.readyState === 'complete' && [...document.images].every((image) => image.complete && image.naturalWidth > 0)",
        returnByValue: true,
      });
      return result.result?.value === true;
    }, `${card.file} render`);
    await writeCapture(browser, card.name, outputDir, card);
  }

  const review = await stageOrganizationPlan(binary, homeDir, runtime.port);
  await browser.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 800,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await browser.send("Page.navigate", { url: review.reviewUrl });
  await waitFor(async () => {
    const result = await browser.send("Runtime.evaluate", {
      expression: "document.querySelector('#organize-dialog')?.open === true",
      returnByValue: true,
    });
    return result.result?.value === true;
  }, "the staged organization review");
  await new Promise((resolve) => setTimeout(resolve, 900));
  await writeCapture(browser, "08-ai-review-diff", outputDir);
} finally {
  await browser?.close();
  await stopChild(chrome);
  await stopChild(server);
  await Deno.remove(tempDir, { recursive: true });
}
