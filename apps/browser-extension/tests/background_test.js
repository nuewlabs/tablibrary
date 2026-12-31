// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import {
  MAX_OPEN_TABS,
  startBackground,
} from "../extension/background-service.js";

let state;
let onExternalMessage;
let onInternalMessage;
let onCommand;

/** An in-memory stand-in for the extension APIs, backed by `state`. */
function createFakeChrome() {
  return {
    runtime: {
      id: "ppmheabhkegcboehdbhmcdcjbinklkfo",
      getURL(path) {
        return `chrome-extension://ppmheabhkegcboehdbhmcdcjbinklkfo${path}`;
      },
      onMessageExternal: {
        addListener(listener) {
          onExternalMessage = listener;
        },
      },
      onMessage: {
        addListener(listener) {
          onInternalMessage = listener;
        },
      },
    },
    storage: {
      local: {
        get(key) {
          if (typeof key === "string") {
            return Promise.resolve(
              key in state.storage ? { [key]: state.storage[key] } : {},
            );
          }
          return Promise.resolve({ ...state.storage });
        },
        set(items) {
          Object.assign(state.storage, items);
          return Promise.resolve();
        },
        remove(key) {
          delete state.storage[key];
          return Promise.resolve();
        },
      },
    },
    commands: {
      onCommand: {
        addListener(listener) {
          onCommand = listener;
        },
      },
    },
    action: {
      setBadgeText({ text }) {
        state.badges.push(text);
        return Promise.resolve();
      },
      setTitle({ title }) {
        state.titles.push(title);
        return Promise.resolve();
      },
    },
    windows: {
      getLastFocused() {
        return Promise.resolve({ id: 10 });
      },
      update(id, props) {
        state.windowUpdates.push({ id, props });
        return Promise.resolve({ id, ...props });
      },
      create({ url, focused }) {
        const urls = Array.isArray(url) ? url : [url];
        const winId = state.nextWinId++;
        const createdTabs = urls.map((u, idx) => {
          const tab = {
            id: state.nextTabId++,
            windowId: winId,
            index: idx,
            url: u,
          };
          state.createdTabs.push(tab);
          return tab;
        });
        const win = { id: winId, focused, tabs: createdTabs };
        state.createdWindows.push(win);
        return Promise.resolve(win);
      },
    },
    tabs: {
      query(query) {
        state.tabQueries.push(query);
        if (state.tabError) return Promise.reject(state.tabError);
        if (query?.active && query?.currentWindow) {
          return Promise.resolve(state.tabs.filter((t) => t.active));
        }
        return Promise.resolve(state.tabs);
      },
      create(opts) {
        const tab = { id: state.nextTabId++, ...opts };
        state.createdTabs.push(tab);
        return Promise.resolve(tab);
      },
      update(id, props) {
        const entry = { id, props };
        state.updatedTabs.push(entry);
        return Promise.resolve({ id, ...props });
      },
      group(opts) {
        if (state.groupError) return Promise.reject(state.groupError);
        const gid = state.nextGroupId++;
        state.grouped.push({ groupId: gid, ...opts });
        return Promise.resolve(gid);
      },
    },
    tabGroups: {
      query(query) {
        state.groupQueries.push(query);
        return Promise.resolve(state.groups);
      },
      update(id, props) {
        state.updatedGroups.push({ id, props });
        return Promise.resolve({ id, ...props });
      },
    },
    downloads: {
      download(options) {
        state.downloads.push(options);
        if (state.downloadError) return Promise.reject(state.downloadError);
        return Promise.resolve(1);
      },
    },
  };
}

// Stands in for the browser's favicon cache behind the extension's _favicon URL.
const fakeFetch = (input) => {
  const url = new URL(String(input));
  assert.equal(url.protocol, "chrome-extension:");
  assert.equal(url.pathname, "/_favicon/");
  state.faviconRequests.push(url.searchParams.get("pageUrl"));
  const icon = state.favicons[url.searchParams.get("pageUrl")] ??
    { type: "image/png", bytes: [9, 9, 9] };
  return Promise.resolve(
    new Response(new Uint8Array(icon.bytes), {
      headers: { "content-type": icon.type },
    }),
  );
};

function resetState() {
  state = {
    storage: {},
    tabs: [],
    groups: [],
    tabQueries: [],
    groupQueries: [],
    badges: [],
    titles: [],
    downloads: [],
    createdTabs: [],
    updatedTabs: [],
    createdWindows: [],
    windowUpdates: [],
    grouped: [],
    updatedGroups: [],
    nextTabId: 100,
    nextWinId: 50,
    nextGroupId: 200,
    tabError: null,
    groupError: null,
    downloadError: null,
    favicons: {},
    faviconRequests: [],
  };
  startBackground({ chrome: createFakeChrome(), fetch: fakeFetch });
}

function sendExternal(message, sender) {
  return new Promise((resolve) => {
    assert.equal(onExternalMessage(message, sender, resolve), true);
  });
}

function sendInternal(message) {
  return new Promise((resolve) => {
    assert.equal(onInternalMessage(message, {}, resolve), true);
  });
}

Deno.test("shares live tabs with the local dashboard on default and custom ports", async () => {
  resetState();
  const resDefault = await sendExternal(
    { type: "TAB_LIBRARY_SNAPSHOT" },
    { url: "http://localhost:8765/" },
  );
  assert.equal(resDefault.ok, true);
  assert.deepEqual(resDefault.snapshot.tabs, []);
  assert.equal(state.downloads.length, 0);

  const setRes = await sendInternal({ type: "POPUP_SET_PORT", port: 8799 });
  assert.equal(setRes.ok, true);
  assert.equal(setRes.port, 8799);

  const rejectedOld = await sendExternal(
    { type: "TAB_LIBRARY_SNAPSHOT" },
    { url: "http://localhost:8765/" },
  );
  assert.equal(rejectedOld.ok, false);

  const acceptedCustom = await sendExternal(
    { type: "TAB_LIBRARY_SNAPSHOT" },
    { url: "http://127.0.0.1:8799/index.html" },
  );
  assert.equal(acceptedCustom.ok, true);

  for (
    const validPath of [
      "/ws/test-ws-1",
      "/ws/test-ws-1/category/Research",
      "/ws/test-ws-1/organize",
      "/ws/test-ws-1/plans/p1",
      "/organize",
      "/organize/run-1",
      "/history",
    ]
  ) {
    const res = await sendExternal(
      { type: "TAB_LIBRARY_SNAPSHOT" },
      { url: `http://127.0.0.1:8799${validPath}` },
    );
    assert.equal(res.ok, true, `failed ${validPath}`);
  }
});

Deno.test("rejects snapshot and open requests from unauthorized sites and paths", async () => {
  resetState();
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (
      const url of [
        "https://example.test/",
        "http://localhost:9999/",
        "http://localhost:8765/other",
        "http://localhost:8765/api/library",
        "http://localhost:8765/ws/a/b",
        undefined,
      ]
    ) {
      const response = await sendExternal(
        { type: "TAB_LIBRARY_SNAPSHOT" },
        { url },
      );
      assert.equal(response.ok, false);
    }
    assert.equal(state.tabQueries.length, 0);
  } finally {
    console.warn = warn;
  }
});

Deno.test("opens validated HTTP(S) tab sets in a grouped window and enforces limits", async () => {
  resetState();
  const res = await sendExternal(
    {
      type: "TAB_LIBRARY_OPEN_SET",
      title: "Research",
      urls: [
        "https://example.test/one",
        "javascript:alert(1)",
        "chrome://settings",
        "http://example.test/two",
      ],
      newWindow: true,
      group: true,
    },
    { url: "http://localhost:8765/" },
  );
  assert.equal(res.ok, true);
  assert.equal(res.opened, 2);
  assert.equal(res.grouped, true);
  assert.equal(state.createdWindows.length, 1);
  assert.deepEqual(
    state.createdTabs.map((t) => t.url),
    ["https://example.test/one", "http://example.test/two"],
  );
  assert.equal(state.grouped.length, 1);
  assert.deepEqual(state.grouped[0].createProperties, {
    windowId: state.createdWindows[0].id,
  });
  assert.deepEqual(state.updatedGroups, [
    { id: 200, props: { title: "Research" } },
  ]);

  resetState();
  const backgroundTab = await sendExternal(
    {
      type: "TAB_LIBRARY_OPEN_SET",
      urls: ["https://example.test/background"],
      newWindow: false,
      group: false,
      active: false,
    },
    { url: "http://localhost:8765/" },
  );
  assert.equal(backgroundTab.ok, true);
  assert.equal(state.createdTabs.length, 1);
  assert.equal(state.createdTabs[0].active, false);

  const invalidActive = await sendExternal(
    {
      type: "TAB_LIBRARY_OPEN_SET",
      urls: ["https://example.test/invalid"],
      active: "false",
    },
    { url: "http://localhost:8765/" },
  );
  assert.equal(invalidActive.ok, false);
  assert.match(invalidActive.error, /active must be a boolean/);

  // If chrome.tabs.group rejects after opening tabs, return ok: true with grouped: false
  resetState();
  state.groupError = new Error("Tab groups not supported");
  const warn = console.warn;
  console.warn = () => {};
  let ungroupedRes;
  try {
    ungroupedRes = await sendExternal(
      {
        type: "TAB_LIBRARY_OPEN_SET",
        title: "Research",
        urls: ["https://example.test/one", "https://example.test/two"],
        newWindow: true,
        group: true,
      },
      { url: "http://localhost:8765/" },
    );
  } finally {
    console.warn = warn;
  }
  assert.equal(ungroupedRes.ok, true);
  assert.equal(ungroupedRes.opened, 2);
  assert.equal(ungroupedRes.grouped, false);
  assert.equal(ungroupedRes.groupId, null);
  assert.match(ungroupedRes.warning, /Tab groups not supported/);

  const tooMany = await sendExternal(
    {
      type: "TAB_LIBRARY_OPEN_SET",
      urls: Array.from(
        { length: MAX_OPEN_TABS + 1 },
        (_, i) => `https://example.test/${i}`,
      ),
    },
    { url: "http://localhost:8765/" },
  );
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.error, /more than 50/);

  const noValid = await sendExternal(
    { type: "TAB_LIBRARY_OPEN_SET", urls: ["chrome://flags"] },
    { url: "http://localhost:8765/" },
  );
  assert.equal(noValid.ok, false);
});

Deno.test("popup actions and keyboard commands focus TabLibrary, import, save active tab, and export JSON", async () => {
  resetState();
  state.tabs = [
    {
      id: 1,
      windowId: 10,
      index: 0,
      active: true,
      title: "Active Docs",
      url: "https://docs.example.test/guide",
      groupId: -1,
      pinned: false,
      incognito: false,
    },
    {
      id: 2,
      windowId: 10,
      index: 1,
      title: "Company · TabLibrary",
      url: "http://localhost:8765/ws/company/category/Engineering",
      groupId: -1,
      pinned: true,
      incognito: false,
    },
  ];

  // Import reuses existing TabLibrary tab and preserves its REST /ws/<handle> path
  const imp = await sendInternal({ type: "POPUP_IMPORT_OPEN" });
  assert.equal(imp.ok, true);
  assert.equal(state.updatedTabs.length, 1);
  assert.equal(state.updatedTabs[0].id, 2);
  const importUrl = new URL(state.updatedTabs[0].props.url);
  assert.equal(importUrl.pathname, "/ws/company");
  assert.equal(importUrl.searchParams.get("import"), "chrome");
  assert.equal(
    importUrl.searchParams.get("ext"),
    "ppmheabhkegcboehdbhmcdcjbinklkfo",
  );
  assert.deepEqual(state.windowUpdates, [{ id: 10, props: { focused: true } }]);

  // Save this page command opens pre-filled ?add=1 on legacy ?workspace= URL too
  state.tabs[1].url = "http://localhost:8765/?workspace=company";
  await onCommand("save-current-tab");
  assert.equal(state.updatedTabs.length, 2);
  const addUrl = new URL(state.updatedTabs[1].props.url);
  assert.equal(addUrl.pathname, "/ws/company");
  assert.equal(addUrl.searchParams.get("add"), "1");
  assert.equal(
    addUrl.searchParams.get("url"),
    "https://docs.example.test/guide",
  );
  assert.equal(addUrl.searchParams.get("title"), "Active Docs");

  // A saved page opens in its own workspace
  await sendInternal({ type: "POPUP_SAVE_CURRENT", workspace: "research" });
  const savedUrl = new URL(state.updatedTabs[2].props.url);
  assert.equal(savedUrl.pathname, "/ws/research");
  assert.equal(savedUrl.searchParams.get("add"), "1");
  assert.equal(savedUrl.searchParams.has("pane"), false);

  // Editing notes asks TabLibrary for the page pane's Notes tab
  await sendInternal({
    type: "POPUP_SAVE_CURRENT",
    workspace: "research",
    pane: "notes",
  });
  assert.equal(
    new URL(state.updatedTabs[3].props.url).searchParams.get("pane"),
    "notes",
  );
  await sendInternal({ type: "POPUP_SAVE_CURRENT", pane: "<script>" });
  assert.equal(
    new URL(state.updatedTabs[4].props.url).searchParams.has("pane"),
    false,
  );

  // Open library command when no existing tab opens a fresh tab
  state.tabs = [];
  await onCommand("open-library");
  assert.equal(state.createdTabs.length, 1);
  assert.equal(state.createdTabs[0].url, "http://localhost:8765/");
});

Deno.test("reports a live snapshot failure to the dashboard", async () => {
  resetState();
  state.tabError = new Error("Unable to read tabs");
  const original = console.error;
  const messages = [];
  console.error = (...args) => messages.push(args);
  try {
    const response = await sendExternal(
      { type: "TAB_LIBRARY_SNAPSHOT" },
      { url: "http://127.0.0.1:8765/" },
    );
    assert.equal(response.ok, false);
    assert.match(response.error, /Unable to read Chrome tabs/);
    assert.equal(messages.length, 1);
    assert.equal(state.downloads.length, 0);
  } finally {
    console.error = original;
  }
});

Deno.test("exports tabs across windows, including groups and duplicates", async () => {
  resetState();
  const url = "https://example.test/path?query=a%26b&name=caf%C3%A9";
  state.tabs = [
    {
      id: 1,
      windowId: 10,
      index: 0,
      title: "Café & notes",
      url,
      groupId: 7,
      pinned: false,
      incognito: false,
    },
    {
      id: 2,
      windowId: 11,
      index: 0,
      title: "Duplicate",
      url,
      groupId: -1,
      pinned: true,
      incognito: false,
    },
    {
      id: 3,
      windowId: 11,
      index: 1,
      pendingUrl: "https://pending.test/",
      groupId: -1,
      pinned: false,
      incognito: true,
    },
    {
      id: 4,
      windowId: 11,
      index: 2,
      groupId: -1,
      pinned: false,
      incognito: false,
    },
  ];
  state.groups = [
    { id: 7, windowId: 10, title: "Research", color: "blue", collapsed: false },
  ];

  const res = await sendInternal({ type: "POPUP_EXPORT_JSON" });
  assert.equal(res.ok, true);

  assert.deepEqual(state.tabQueries, [{}]);
  assert.deepEqual(state.groupQueries, [{}]);
  assert.equal(state.downloads.length, 1);
  const download = state.downloads[0];
  assert.equal(download.filename, "chrome-tabs.json");
  assert.equal(download.saveAs, true);
  const prefix = "data:application/json;charset=utf-8,";
  assert.ok(download.url.startsWith(prefix));
  const output = JSON.parse(
    decodeURIComponent(download.url.slice(prefix.length)),
  );
  assert.equal(output.schemaVersion, 1);
  assert.ok(Number.isFinite(Date.parse(output.exportedAt)));
  assert.deepEqual(output.groups, state.groups);
  assert.equal(output.tabs.length, 4);
  assert.equal(output.tabs[2].url, "https://pending.test/");
  assert.equal(output.tabs[3].url, null);
});

Deno.test("live snapshots carry one cached site icon per host and skip the generic globe", async () => {
  resetState();
  state.tabs = [
    { id: 1, url: "https://www.github.com/acme/a/pull/1" },
    { id: 2, url: "https://github.com/acme/a/issues/2" },
    { id: 3, url: "https://unknown.test/" },
    { id: 4, url: "chrome://settings/" },
    { id: 5, pendingUrl: "https://docs.google.com/document/d/1" },
    { id: 6, url: "https://weird.test/" },
  ];
  state.favicons = {
    "https://www.github.com/acme/a/pull/1": {
      type: "image/png",
      bytes: [1, 2, 3],
    },
    "https://docs.google.com/document/d/1": {
      type: "image/x-icon",
      bytes: [4, 5],
    },
    "https://weird.test/": { type: "text/html", bytes: [60, 98] },
  };

  const res = await sendExternal(
    { type: "TAB_LIBRARY_SNAPSHOT" },
    { url: "http://localhost:8765/" },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.snapshot.siteIcons, {
    "github.com": "data:image/png;base64,AQID",
    "docs.google.com": "data:image/x-icon;base64,BAU=",
  });
  assert.ok(!state.faviconRequests.includes("chrome://settings/"));
  assert.equal(
    state.faviconRequests.filter((u) => u.includes("github.com")).length,
    1,
  );

  const exported = await sendInternal({ type: "POPUP_EXPORT_JSON" });
  assert.equal(exported.ok, true);
  const prefix = "data:application/json;charset=utf-8,";
  const output = JSON.parse(
    decodeURIComponent(state.downloads[0].url.slice(prefix.length)),
  );
  assert.equal("siteIcons" in output, false);
});

Deno.test("reads cached icons for saved pages the dashboard asks about", async () => {
  resetState();
  state.favicons = {
    "https://github.com/acme/a/pull/1": { type: "image/png", bytes: [1, 2, 3] },
  };
  const res = await sendExternal(
    {
      type: "TAB_LIBRARY_SITE_ICONS",
      pageUrls: [
        "https://github.com/acme/a/pull/1",
        "https://unknown.test/",
        "chrome://settings/",
        42,
      ],
    },
    { url: "http://localhost:8765/" },
  );
  assert.deepEqual(res, {
    ok: true,
    siteIcons: { "github.com": "data:image/png;base64,AQID" },
  });
  assert.ok(!state.faviconRequests.includes("chrome://settings/"));
  assert.deepEqual(state.tabQueries, []);
});

Deno.test("lists open http(s) tab URLs for the dashboard's open-now dots", async () => {
  resetState();
  state.tabs = [
    { id: 1, url: "https://github.com/acme/a/pull/1" },
    { id: 2, url: "https://github.com/acme/a/pull/1" },
    { id: 3, url: "chrome://settings/" },
    { id: 4, pendingUrl: "http://localhost:3000/" },
  ];
  const res = await sendExternal(
    { type: "TAB_LIBRARY_OPEN_URLS" },
    { url: "http://localhost:8765/ws/work" },
  );
  assert.deepEqual(res, {
    ok: true,
    urls: ["https://github.com/acme/a/pull/1", "http://localhost:3000/"],
  });

  const warn = console.warn;
  console.warn = () => {};
  try {
    const rejected = await sendExternal(
      { type: "TAB_LIBRARY_OPEN_URLS" },
      { url: "https://example.test/" },
    );
    assert.equal(rejected.ok, false);
  } finally {
    console.warn = warn;
  }
});

Deno.test("switches to an already open tab instead of opening another", async () => {
  resetState();
  state.tabs = [
    { id: 1, windowId: 3, url: "https://login.acme.com/sign-in" },
    { id: 2, windowId: 4, url: "https://login.acme.com/sign-in?step=2" },
  ];
  const from = { url: "http://localhost:8765/ws/work" };
  const res = await sendExternal(
    {
      type: "TAB_LIBRARY_FOCUS_URL",
      url: "https://login.acme.com/sign-in?step=2",
    },
    from,
  );
  assert.deepEqual(res, { ok: true, focused: true });
  assert.deepEqual(state.updatedTabs, [{ id: 2, props: { active: true } }]);
  assert.deepEqual(state.windowUpdates, [{ id: 4, props: { focused: true } }]);
  assert.equal(state.createdTabs.length, 0);

  const missing = await sendExternal(
    { type: "TAB_LIBRARY_FOCUS_URL", url: "https://login.acme.com/other" },
    from,
  );
  assert.deepEqual(missing, { ok: true, focused: false });

  // Same path with stripped query/fragment focuses the redirected sign-in tab.
  state.tabs = [
    { id: 2, windowId: 4, url: "https://login.acme.com/sign-in?step=2" },
  ];
  state.updatedTabs = [];
  state.windowUpdates = [];
  const samePath = await sendExternal(
    { type: "TAB_LIBRARY_FOCUS_URL", url: "https://login.acme.com/sign-in" },
    from,
  );
  assert.deepEqual(samePath, { ok: true, focused: true });
  assert.deepEqual(state.updatedTabs, [{ id: 2, props: { active: true } }]);

  // matchOrigin focuses a redirected tab on the same origin (e.g. login -> dashboard).
  state.updatedTabs = [];
  const sameOrigin = await sendExternal(
    {
      type: "TAB_LIBRARY_FOCUS_URL",
      url: "https://login.acme.com/other",
      matchOrigin: true,
    },
    from,
  );
  assert.deepEqual(sameOrigin, { ok: true, focused: true });
  assert.deepEqual(state.updatedTabs, [{ id: 2, props: { active: true } }]);

  // fallbackUrls focuses the linked page tab when login URL redirected there.
  state.updatedTabs = [];
  const fallback = await sendExternal(
    {
      type: "TAB_LIBRARY_FOCUS_URL",
      url: "https://sso.other.example/login",
      fallbackUrls: ["https://login.acme.com/sign-in"],
    },
    from,
  );
  assert.deepEqual(fallback, { ok: true, focused: true });
  assert.deepEqual(state.updatedTabs, [{ id: 2, props: { active: true } }]);

  const invalid = await sendExternal(
    { type: "TAB_LIBRARY_FOCUS_URL", url: "chrome://settings/" },
    from,
  );
  assert.equal(invalid.ok, false);
});

for (const stage of ["tabError", "downloadError"]) {
  Deno.test(`reports ${stage} rather than silently failing`, async () => {
    resetState();
    const failure = new Error("test failure");
    state[stage] = failure;
    const messages = [];
    const originalConsoleError = console.error;
    console.error = (...args) => messages.push(args);
    try {
      const res = await sendInternal({ type: "POPUP_EXPORT_JSON" });
      assert.equal(res.ok, false);
    } finally {
      console.error = originalConsoleError;
    }

    assert.deepEqual(state.badges, ["", "ERR"]);
    assert.match(state.titles.at(-1), /export failed/i);
    assert.equal(messages.length, 1);
    assert.equal(messages[0][1], failure);
    if (stage === "tabError") assert.equal(state.downloads.length, 0);
  });
}

Deno.test("the fill shortcut opens the popup only when it could not fill", async () => {
  resetState();
  const chrome = createFakeChrome();
  let filled = true;
  let popups = 0;
  let popupError = null;
  chrome.action.openPopup = () => {
    popups++;
    return popupError ? Promise.reject(popupError) : Promise.resolve();
  };
  startBackground({
    chrome,
    fetch: () => Promise.reject(new Error("offline")),
    vault: {
      ensureAutoMonitorSynced: () => Promise.resolve(),
      fillOnlyMatch: () => Promise.resolve(filled),
    },
  });

  await onCommand("fill-login");
  assert.equal(popups, 0);

  filled = false;
  await onCommand("fill-login");
  assert.equal(popups, 1);
  assert.deepEqual(state.badges, []);

  // A browser that cannot open the popup points at the toolbar icon instead.
  popupError = new Error("not supported");
  await onCommand("fill-login");
  delete chrome.action.openPopup;
  await onCommand("fill-login");
  assert.deepEqual(state.badges, ["!", "!"]);
  assert.match(state.titles[0], /fill a login/);
});

Deno.test("the manifest binds the fill shortcut to a key the popup does not use", async () => {
  const manifest = JSON.parse(
    await Deno.readTextFile(
      new URL("../extension/manifest.json", import.meta.url),
    ),
  );
  const keys = Object.values(manifest.commands)
    .map((command) => command.suggested_key?.default).filter(Boolean);
  assert.equal(
    manifest.commands["fill-login"].suggested_key.default,
    "Alt+Shift+F",
  );
  assert.equal(new Set(keys).size, keys.length);
});
