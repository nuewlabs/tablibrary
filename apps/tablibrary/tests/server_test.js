// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  ConflictError,
  createServer,
  discoverBrowsersWithRoots,
  Library,
  loadSeedLibrary,
  mergeConfiguredProfiles,
  normalizeLibrary,
  parseOpenTarget,
  readJsonLibrary,
  resolveOpenPlan,
  ValidationError,
} from "../server.js";
import { EXE_SUFFIX, IS_WINDOWS, programCommand } from "./platform.js";

function fixture() {
  return {
    schemaVersion: 1,
    exportedAt: "2026-11-21T00:00:00Z",
    groups: [{ id: 7, title: "Research", color: "blue", windowId: 10 }],
    tabs: [
      {
        id: 1,
        windowId: 10,
        index: 0,
        title: "Alpha reference",
        url: "https://example.test/alpha",
        groupId: 7,
        incognito: false,
        category: "Research",
        tags: ["reference"],
      },
      {
        id: 2,
        windowId: 11,
        index: 0,
        title: "Beta operations",
        url: "https://example.test/beta",
        groupId: -1,
        incognito: false,
        category: "Pinned",
        tags: ["runbook"],
      },
    ],
  };
}

async function withLibrary(test) {
  const directory = await Deno.makeTempDir({ prefix: "tablibrary-test-" });
  const json = join(directory, "library.json");
  const path = join(directory, "library.db");
  let library;
  try {
    await writeFile(json, JSON.stringify(fixture()));
    const seed = await readJsonLibrary(json);
    library = await Library.open(path, { seed: () => seed });
    await test({ library, path, seed, json });
  } finally {
    try {
      library?.close();
    } catch {
      // Already closed by the test.
    }
    await rm(directory, { recursive: true });
  }
}

Deno.test("a JSON export round-trips through normalized tables and edits persist privately", async () => {
  await withLibrary(async ({ library, path, seed }) => {
    const state = library.read();
    assert.deepEqual(state.data, seed);
    if (!IS_WINDOWS) assert.equal((await stat(path)).mode & 0o777, 0o600);
    const sql = new DatabaseSync(path, { readOnly: true });
    assert.deepEqual(
      sql.prepare("SELECT tag FROM page_tags ORDER BY tag").all()
        .map((row) => row.tag),
      ["reference", "runbook"],
    );
    assert.equal(
      sql.prepare("SELECT group_id FROM pages WHERE position = 1").get()
        .group_id,
      null,
    );
    sql.close();
    state.data.tabs[0].category = "New category";
    state.data.tabs[0].tags = ["edited", "reference"];
    library.save(state.data, state.version);
    library.close();
    const reopened = await Library.open(path, {
      seed: () => assert.fail("an initialized database must not be reseeded"),
    });
    const restarted = reopened.read();
    assert.equal(restarted.data.tabs[0].category, "New category");
    assert.deepEqual(restarted.data.tabs[0].tags, ["edited", "reference"]);
    assert.deepEqual(restarted.data.tabs[1], seed.tabs[1]);
    assert.deepEqual(restarted.data.groups, fixture().groups);
    assert.equal(reopened.history().length, 1);
    reopened.close();
  });
});

Deno.test("stale saves and external database edits conflict instead of overwriting", async () => {
  await withLibrary(({ library, path }) => {
    const state = library.read();
    library.save(state.data, state.version);
    assert.throws(() => library.save(state.data, state.version), ConflictError);
    const current = library.read();
    const sql = new DatabaseSync(path);
    sql.exec("UPDATE pages SET title = 'Changed elsewhere' WHERE position = 0");
    sql.close();
    assert.throws(
      () => library.save(current.data, current.version),
      ConflictError,
    );
    assert.equal(library.read().data.tabs[0].title, "Changed elsewhere");
  });
});

Deno.test("unsafe URLs, duplicate IDs and unresolved groups are rejected without writes", async () => {
  await withLibrary(({ library, seed }) => {
    const state = library.read();
    for (
      const mutate of [
        (data) => data.tabs[0].url = "javascript:alert(1)",
        (data) => data.tabs[1].libraryId = data.tabs[0].libraryId,
        (data) => data.tabs[0].groupId = 999,
        (data) => data.tabs[0].workspaceId = "missing-workspace",
      ]
    ) {
      const data = structuredClone(state.data);
      mutate(data);
      assert.throws(() => library.save(data, state.version), ValidationError);
      assert.deepEqual(library.read(), state);
    }
    assert.deepEqual(library.read().data, seed);
    assert.equal(library.history().length, 0);
  });
});

Deno.test("history keeps prior versions that can be restored, and imports replace contents", async () => {
  await withLibrary(async ({ library, seed }) => {
    const state = library.read();
    state.data.tabs.pop();
    library.save(state.data, state.version);
    assert.equal(library.read().data.tabs.length, 1);
    const [entry] = library.history();
    assert.equal(entry.pages, 2);
    assert.deepEqual(library.restore(entry.id).data, seed);
    library.close();
    const replacement = structuredClone(seed);
    replacement.tabs = [replacement.tabs[1]];
    const reopened = await Library.open(library.path, {
      replaceWith: replacement,
    });
    assert.deepEqual(reopened.read().data, replacement);
    assert.equal(reopened.history()[0].pages, 2);
    reopened.close();
  });
});

Deno.test("API requires a local origin and token and persists added and removed pages", async () => {
  await withLibrary(async ({ library, path }) => {
    const server = createServer(library, { port: 0 });
    const origin = `http://127.0.0.1:${server.addr.port}`;
    try {
      const initial = await fetch(origin + "/api/library");
      assert.equal(initial.headers.get("Cache-Control"), "no-store");
      const state = await initial.json();
      state.data.tabs.push({
        libraryId: "manual-page",
        workspaceId: state.data.workspaces[0].id,
        title: "Added page",
        url: "https://example.test/new",
        category: "Inbox",
        tags: [],
        groupId: -1,
      });
      const body = JSON.stringify({ data: state.data, version: state.version });
      for (
        const headers of [
          { Origin: origin },
          { Origin: "https://other.test", "X-Library-Token": state.token },
        ]
      ) {
        const denied = await fetch(origin + "/api/library", {
          method: "PUT",
          headers,
          body,
        });
        assert.equal(denied.status, 403);
        await denied.text();
      }
      const headers = { Origin: origin, "X-Library-Token": state.token };
      const accepted = await fetch(origin + "/api/library", {
        method: "PUT",
        headers,
        body,
      });
      assert.equal(accepted.status, 200);
      const saved = await accepted.json();
      assert.equal(saved.data.tabs.length, 3);
      saved.data.tabs = saved.data.tabs.filter((tab) =>
        tab.libraryId !== "manual-page"
      );
      const removed = await fetch(origin + "/api/library", {
        method: "PUT",
        headers,
        body: JSON.stringify({ data: saved.data, version: saved.version }),
      });
      assert.equal(removed.status, 200);
      await removed.text();
      library.close();
      const reopened = await Library.open(path);
      assert.equal(reopened.read().data.tabs.length, 2);
      reopened.close();
    } finally {
      await server.shutdown();
      await server.finished;
    }
  });
});

Deno.test({
  name: "the macOS launcher accepts no arguments under strict Bash",
  ignore: IS_WINDOWS,
}, async () => {
  const directory = await Deno.makeTempDir({
    prefix: "tablibrary-launch-test-",
  });
  const executable = join(directory, "deno");
  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
  const seedFile = join(directory, "seed.json");
  try {
    await writeFile(executable, '#!/bin/sh\nprintf "%s\\n" "$@"\n', {
      mode: 0o755,
    });
    await writeFile(seedFile, "{}");
    const result = await new Deno.Command("/bin/bash", {
      args: [fileURLToPath(new URL("../start.sh", import.meta.url))],
      env: { PATH: `${directory}:/usr/bin:/bin` },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert.equal(result.code, 0, new TextDecoder().decode(result.stderr));
    const stdout = new TextDecoder().decode(result.stdout);
    assert.match(stdout, /server\.js/);
    assert.ok(stdout.includes(join(repoRoot, "tablibrary.db")));

    const seeded = await new Deno.Command("/bin/bash", {
      args: [
        fileURLToPath(new URL("../start.sh", import.meta.url)),
        "--seed",
        seedFile,
      ],
      env: { PATH: `${directory}:/usr/bin:/bin` },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert.equal(seeded.code, 0, new TextDecoder().decode(seeded.stderr));
    const seededOut = new TextDecoder().decode(seeded.stdout);
    assert.ok(seededOut.includes("--seed"));
    assert.ok(seededOut.includes(await Deno.realPath(seedFile)));
  } finally {
    await rm(directory, { recursive: true });
  }
});

Deno.test("loadSeedLibrary prefers categorized seeds, normalizes raw exports, and falls back to empty", async () => {
  const directory = await Deno.makeTempDir({
    prefix: "tablibrary-seed-test-",
  });
  const categorizedPath = join(directory, "chrome-tabs-categorized.json");
  const rawPath = join(directory, "chrome-tabs.json");
  const dbPath = join(directory, "empty.db");
  try {
    const raw = fixture();
    raw.tabs[0].category = null;
    raw.tabs[1].category = "";
    await writeFile(rawPath, JSON.stringify(raw));

    const fromRaw = await loadSeedLibrary([categorizedPath, rawPath]);
    assert.equal(fromRaw.path, rawPath);
    assert.equal(fromRaw.data.tabs[0].category, "Needs Review");
    assert.equal(fromRaw.data.tabs[1].category, "Needs Review");

    await writeFile(categorizedPath, JSON.stringify(fixture()));
    const fromCategorized = await loadSeedLibrary([categorizedPath, rawPath]);
    assert.equal(fromCategorized.path, categorizedPath);
    assert.equal(fromCategorized.data.tabs[0].category, "Research");

    const missing = await loadSeedLibrary([
      join(directory, "missing-1.json"),
      join(directory, "missing-2.json"),
    ]);
    assert.equal(missing, undefined);

    const empty = await Library.open(dbPath, {
      seed: async () =>
        (await loadSeedLibrary([join(directory, "missing.json")]))?.data,
    });
    assert.deepEqual(empty.read().data.tabs, []);
    assert.deepEqual(empty.read().data.groups, []);
    assert.equal(empty.read().data.workspaces.length, 1);
    assert.equal(empty.read().data.workspaces[0].id, "default");
    empty.close();
  } finally {
    await rm(directory, { recursive: true });
  }
});

Deno.test("legacy SQLite databases migrate into Default workspace and restore pre-workspace history", async () => {
  const directory = await Deno.makeTempDir({
    prefix: "tablibrary-migrate-test-",
  });
  const dbPath = join(directory, "legacy.db");
  try {
    const sql = new DatabaseSync(dbPath);
    sql.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE tab_groups (
        id INTEGER PRIMARY KEY,
        position INTEGER NOT NULL,
        title TEXT,
        color TEXT,
        extra TEXT NOT NULL CHECK (json_valid(extra))
      );
      CREATE TABLE pages (
        library_id TEXT PRIMARY KEY,
        position INTEGER NOT NULL,
        title TEXT,
        url TEXT,
        category TEXT NOT NULL,
        group_id INTEGER REFERENCES tab_groups(id),
        pinned INTEGER,
        extra TEXT NOT NULL CHECK (json_valid(extra))
      );
      CREATE TABLE page_tags (
        library_id TEXT NOT NULL REFERENCES pages(library_id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        tag TEXT NOT NULL,
        PRIMARY KEY (library_id, position)
      );
      CREATE TABLE history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        revision INTEGER NOT NULL,
        saved_at TEXT NOT NULL,
        document TEXT NOT NULL
      );
      INSERT INTO meta (key, value) VALUES ('revision', '3'), ('document', '{"schemaVersion":1}');
      INSERT INTO pages (library_id, position, title, url, category, group_id, pinned, extra)
      VALUES ('legacy-1', 0, 'Legacy Page', 'https://example.test/legacy', 'Reference', NULL, 1, '{}');
      INSERT INTO page_tags (library_id, position, tag) VALUES ('legacy-1', 0, 'ops');
    `);
    sql.prepare(
      "INSERT INTO history (revision, saved_at, document) VALUES (1, '2026-11-21T00:00:00Z', ?)",
    ).run(JSON.stringify(fixture()));
    sql.close();

    const library = await Library.open(dbPath);
    const state = library.read();
    assert.deepEqual(state.data.workspaces, [
      { id: "default", name: "Default", archived: false },
    ]);
    assert.equal(state.data.tabs.length, 1);
    assert.equal(state.data.tabs[0].libraryId, "legacy-1");
    assert.equal(state.data.tabs[0].workspaceId, "default");
    assert.equal(state.data.tabs[0].category, "Pinned");
    assert.equal(Object.hasOwn(state.data.tabs[0], "pinned"), false);

    const restored = library.restore(1);
    assert.equal(restored.data.tabs.length, 2);
    assert.equal(restored.data.tabs[0].workspaceId, "default");
    library.close();

    const migrated = new DatabaseSync(dbPath);
    const pageColumns = migrated.prepare("PRAGMA table_info(pages)").all();
    migrated.close();
    assert.equal(pageColumns.some((col) => col.name === "pinned"), false);
  } finally {
    await rm(directory, { recursive: true });
  }
});

Deno.test("multiple workspaces persist with colors, archived state, and validation", async () => {
  await withLibrary(async ({ library, path }) => {
    const state = library.read();
    const next = structuredClone(state.data);
    next.workspaces = [
      { id: "personal", name: "Personal", color: 158, archived: false },
      { id: "client-a", name: "Client A", color: 210, archived: false },
      { id: "old-client", name: "Old Client", archived: true },
    ];
    next.tabs[0].workspaceId = "personal";
    next.tabs[1].workspaceId = "client-a";

    const saved = library.save(next, state.version);
    assert.deepEqual(saved.data.workspaces, [
      { id: "personal", name: "Personal", color: 158, archived: false },
      { id: "client-a", name: "Client A", color: 210, archived: false },
      ({
          id: "old-client",
          name: "Old Client",
          color: undefined,
          archived: true,
        }).color === undefined
        ? { id: "old-client", name: "Old Client", archived: true }
        : {},
    ]);

    for (
      const invalid of [
        (d) => d.workspaces = [],
        (d) => d.workspaces.push({ id: "all", name: "All", archived: false }),
        (d) =>
          d.workspaces.push({ id: "bad/id", name: "Bad", archived: false }),
        (d) =>
          d.workspaces.push({ id: "dup", name: "personal", archived: false }),
        (d) => d.workspaces.forEach((ws) => ws.archived = true),
        (d) => d.workspaces[0].color = 400,
      ]
    ) {
      const candidate = structuredClone(saved.data);
      invalid(candidate);
      assert.throws(() => normalizeLibrary(candidate), ValidationError);
    }

    library.close();
    const reopened = await Library.open(path);
    const reloaded = reopened.read();
    assert.equal(reloaded.data.workspaces.length, 3);
    assert.equal(reloaded.data.tabs[0].workspaceId, "personal");
    assert.equal(reloaded.data.tabs[1].workspaceId, "client-a");
    reopened.close();
  });
});

async function findRustBinary() {
  for (
    const rel of [
      `../target/release/tablibrary${EXE_SUFFIX}`,
      `../target/debug/tablibrary${EXE_SUFFIX}`,
    ]
  ) {
    const candidate = fileURLToPath(new URL(rel, import.meta.url));
    try {
      await stat(candidate);
      return candidate;
    } catch {
      // Try next build profile.
    }
  }
  assert.fail(
    "Rust binary not built; run `cargo build --release --manifest-path apps/tablibrary/Cargo.toml` first.",
  );
}

async function runRustCli(bin, args, homeDir) {
  const result = await programCommand(bin, args, {
    // HOME also points at the temp dir so a binary that ignores
    // TABLIBRARY_HOME still cannot reach the real data folder.
    env: { TABLIBRARY_HOME: homeDir, HOME: homeDir },
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: result.code,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

Deno.test("TABLIBRARY_HOME holds tablibrary.db and tablibrary- backups", async () => {
  const rustBin = await findRustBinary();
  const homeDir = await Deno.makeTempDir({ prefix: "tablibrary-home-test-" });
  try {
    const result = await runRustCli(rustBin, ["backup"], homeDir);
    assert.equal(result.code, 0, result.stderr);
    await stat(join(homeDir, "tablibrary.db"));
    const backups = await readdir(join(homeDir, "backups"));
    assert.equal(backups.length, 1);
    assert.match(backups[0], /^tablibrary-.*\.db$/);
    assert.ok(result.stdout.includes(join(homeDir, "backups", backups[0])));
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

Deno.test("Deno and Rust binaries interoperate cleanly on the same SQLite database", async () => {
  const rustBin = await findRustBinary();
  const directory = await Deno.makeTempDir({
    prefix: "tablibrary-interop-test-",
  });
  const dbPath = join(directory, "shared.db");
  const migratedPath = join(directory, "migrated.db");
  try {
    const seed = normalizeLibrary({
      ...fixture(),
      workspaces: [
        { id: "personal", name: "Personal", color: 158, archived: false },
        { id: "client-a", name: "Client A", color: 210, archived: false },
      ],
      tabs: fixture().tabs.map((tab, i) => ({
        ...tab,
        workspaceId: i === 0 ? "personal" : "client-a",
      })),
    });
    const denoLib = await Library.open(dbPath, { seed: () => seed });
    const initial = denoLib.read();
    const mutated = structuredClone(initial.data);
    mutated.tabs[0].category = "Deno Edit";
    mutated.tabs[0].tags = ["deno", "interop"];
    denoLib.save(mutated, initial.version);
    denoLib.close();

    // Rust reads history & creates rotated backup on the Deno-created DB
    const histRes = await runRustCli(
      rustBin,
      ["history", "--db", dbPath],
      directory,
    );
    assert.equal(histRes.code, 0, histRes.stderr);
    assert.match(histRes.stdout, /id=1\b/);

    const backupRes = await runRustCli(
      rustBin,
      ["backup", "--db", dbPath],
      directory,
    );
    assert.equal(backupRes.code, 0, backupRes.stderr);
    const backups = await readdir(join(directory, "backups"));
    assert.equal(backups.length, 1);

    // Rust restores history entry 1
    const restoreRes = await runRustCli(
      rustBin,
      ["restore", "1", "--db", dbPath],
      directory,
    );
    assert.equal(restoreRes.code, 0, restoreRes.stderr);

    // Rust migrates the DB to a new path
    const migrateRes = await runRustCli(
      rustBin,
      ["migrate-db", "--from", dbPath, "--to", migratedPath],
      directory,
    );
    assert.equal(migrateRes.code, 0, migrateRes.stderr);

    // Deno reopens both and verifies exact round-trip parity
    const reopened = await Library.open(migratedPath);
    const state = reopened.read();
    assert.deepEqual(state.data, seed);
    reopened.close();
  } finally {
    await rm(directory, { recursive: true });
  }
});

Deno.test("site icons API saves validated icons without changing the library revision", async () => {
  await withLibrary(async ({ library }) => {
    const server = createServer(library, { port: 0 });
    const origin = `http://127.0.0.1:${server.addr.port}`;
    const icon = "data:image/png;base64,iVBORw0KGgo=";
    try {
      const initial = await (await fetch(origin + "/api/library")).json();
      const put = (body, headers = {}) =>
        fetch(origin + "/api/icons", {
          method: "PUT",
          headers: {
            Origin: origin,
            "Content-Type": "application/json",
            ...headers,
          },
          body: JSON.stringify(body),
        });
      const auth = { "X-Library-Token": initial.token };

      const denied = await put({ icons: { "github.com": icon } });
      assert.equal(denied.status, 403);
      await denied.text();

      for (
        const bad of [
          { icons: { "GitHub.com": icon } },
          { icons: { "github.com": "https://github.com/favicon.ico" } },
          { icons: { "github.com": "data:text/html;base64,PGI+" } },
          { icons: [] },
          {},
        ]
      ) {
        const rejected = await put(bad, auth);
        assert.equal(rejected.status, 400, JSON.stringify(bad));
        await rejected.text();
      }

      const saved = await put(
        { icons: { "github.com": icon, "docs.google.com": icon } },
        auth,
      );
      assert.equal(saved.status, 200);
      assert.equal((await saved.json()).saved, 2);

      const { icons } = await (await fetch(origin + "/api/icons")).json();
      assert.deepEqual(icons, { "docs.google.com": icon, "github.com": icon });

      const after = await (await fetch(origin + "/api/library")).json();
      assert.equal(after.version, initial.version);

      const signals = await fetch(origin + "/page-signals.js");
      assert.equal(signals.status, 200);
      assert.match(await signals.text(), /export function cleanTitle/);

      const openTargets = await fetch(origin + "/open-targets.js");
      assert.equal(openTargets.status, 200);
      assert.match(
        await openTargets.text(),
        /export function resolvePageOpenTarget/,
      );
    } finally {
      await server.shutdown();
      await server.finished;
    }
  });
});

Deno.test("history API supports labeled snapshots, export, restore, delete, and /organizer.js", async () => {
  await withLibrary(async ({ library }) => {
    const server = createServer(library, { port: 0 });
    const origin = `http://127.0.0.1:${server.addr.port}`;
    try {
      const orgResp = await fetch(origin + "/organizer.js");
      assert.equal(orgResp.status, 200);
      assert.match(await orgResp.text(), /detectExactDuplicates/);

      for (
        const wsPath of [
          "/ws/test-ws-1",
          "/ws/all",
          "/ws/test-ws-1/pinned",
          "/ws/test-ws-1/category/Research",
          "/history",
        ]
      ) {
        const wsResp = await fetch(origin + wsPath);
        assert.equal(wsResp.status, 200);
        assert.match(await wsResp.text(), /<title>TabLibrary<\/title>/);
      }

      const wsList = await (await fetch(origin + "/api/ws")).json();
      assert.equal(wsList.workspaces[0].url, "/ws/default");
      const wsDetail = await (await fetch(origin + "/api/ws/default")).json();
      assert.equal(wsDetail.tabs.length, 2);
      const wsPages = await (await fetch(
        origin + "/api/ws/default/pages?category=Research",
      )).json();
      assert.equal(wsPages.total, 1);
      const wsExport = await fetch(origin + "/api/ws/default/export");
      assert.equal(wsExport.status, 200);
      assert.match(
        wsExport.headers.get("Content-Disposition") ?? "",
        /default-tabs\.json/,
      );
      await wsExport.text();

      const initial = await (await fetch(origin + "/api/library")).json();
      const auth = { Origin: origin, "X-Library-Token": initial.token };

      const edited = structuredClone(initial.data);
      edited.tabs[0].category = "Updated";
      const putResp = await fetch(origin + "/api/library", {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({
          data: edited,
          version: initial.version,
          snapshotLabel: "Before AI organize",
        }),
      });
      assert.equal(putResp.status, 200);
      const putState = await putResp.json();
      assert.equal(typeof putState.snapshotId, "number");

      const postNoToken = await fetch(origin + "/api/history", {
        method: "POST",
        headers: { Origin: origin },
        body: JSON.stringify({ label: "Nope" }),
      });
      assert.equal(postNoToken.status, 403);
      await postNoToken.text();

      const postOk = await fetch(origin + "/api/history", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ label: "Manual checkpoint" }),
      });
      assert.equal(postOk.status, 201);
      const created = await postOk.json();
      assert.equal(created.entry.label, "Manual checkpoint");
      assert.equal(created.entries.length, 2);

      const expResp = await fetch(
        `${origin}/api/history/${putState.snapshotId}/export`,
      );
      assert.equal(expResp.status, 200);
      assert.match(
        expResp.headers.get("Content-Disposition") ?? "",
        new RegExp(`tablibrary-snapshot-${putState.snapshotId}\\.json`),
      );
      const expDoc = await expResp.json();
      assert.equal(expDoc.tabs[0].category, "Research");

      const restoreResp = await fetch(
        `${origin}/api/history/${putState.snapshotId}/restore`,
        { method: "POST", headers: auth },
      );
      assert.equal(restoreResp.status, 200);
      const restored = await restoreResp.json();
      assert.equal(restored.data.tabs[0].category, "Research");
      assert.equal(typeof restored.snapshotId, "number");

      const delResp = await fetch(
        `${origin}/api/history/${created.entry.id}`,
        { method: "DELETE", headers: auth },
      );
      assert.equal(delResp.status, 200);
      await delResp.text();

      const delMissing = await fetch(
        `${origin}/api/history/${created.entry.id}`,
        { method: "DELETE", headers: auth },
      );
      assert.equal(delMissing.status, 404);
      await delMissing.text();

      const staged = library.stagePlan("default", "Group Email", {
        schemaVersion: 1,
        summary: "Group Email",
        updates: [],
        removals: [],
        unchangedCount: 1,
      });
      const listStaged = await (await fetch(
        `${origin}/api/ws/default/plans`,
      )).json();
      assert.equal(listStaged.plans.length, 1);
      assert.equal(listStaged.plans[0].id, staged.id);

      const getStaged = await fetch(
        `${origin}/api/ws/default/plans/${staged.id}`,
      );
      assert.equal(getStaged.status, 200);
      assert.equal((await getStaged.json()).plan.summary, "Group Email");

      const delStagedNoTok = await fetch(
        `${origin}/api/ws/default/plans/${staged.id}`,
        { method: "DELETE", headers: { Origin: origin } },
      );
      assert.equal(delStagedNoTok.status, 403);
      await delStagedNoTok.text();

      const delStagedOk = await fetch(
        `${origin}/api/ws/default/plans/${staged.id}`,
        { method: "DELETE", headers: auth },
      );
      assert.equal(delStagedOk.status, 200);
      await delStagedOk.text();

      const queryResp = await fetch(origin + "/query.js");
      assert.equal(queryResp.status, 200);
      assert.match(await queryResp.text(), /parseStructuredQuery/);

      const qSite = await (await fetch(
        origin +
          `/api/ws/default/pages?q=${encodeURIComponent("site:example.test")}`,
      )).json();
      assert.equal(qSite.total, 2);

      const qNeg = await (await fetch(
        origin +
          `/api/ws/default/pages?q=${
            encodeURIComponent("-cat:Research -is:pinned")
          }`,
      )).json();
      assert.equal(qNeg.total, 0);

      // Granular single-page CRUD: POST -> GET -> PATCH -> DELETE
      const addNoTok = await fetch(`${origin}/api/ws/default/pages`, {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Denied",
          url: "https://example.org/denied",
        }),
      });
      assert.equal(addNoTok.status, 403);
      await addNoTok.text();

      const addOk = await fetch(`${origin}/api/ws/default/pages`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "GitHub Runbook",
          url: "https://docs.github.com/runbook",
          category: "Documentation",
          tags: ["#ops", "docs"],
          pinned: true,
        }),
      });
      assert.equal(addOk.status, 201);
      const added = await addOk.json();
      const pageId = added.page.libraryId;
      assert.ok(pageId);
      assert.equal(added.page.category, "Documentation");
      assert.ok(!Number.isNaN(Date.parse(added.page.savedAt)));
      assert.deepEqual(added.page.tags, ["ops", "docs"]);

      const getOne = await fetch(
        `${origin}/api/ws/default/pages/${pageId}`,
      );
      assert.equal(getOne.status, 200);
      assert.equal((await getOne.json()).page.title, "GitHub Runbook");

      const patchConflict = await fetch(
        `${origin}/api/ws/default/pages/${pageId}`,
        {
          method: "PATCH",
          headers: {
            ...auth,
            "Content-Type": "application/json",
            "If-Match": '"stale-version"',
          },
          body: JSON.stringify({ category: "Work" }),
        },
      );
      assert.equal(patchConflict.status, 409);
      await patchConflict.text();

      const patchOk = await fetch(
        `${origin}/api/ws/default/pages/${pageId}`,
        {
          method: "PATCH",
          headers: {
            ...auth,
            "Content-Type": "application/json",
            "If-Match": added.version,
          },
          body: JSON.stringify({
            addTags: ["stale", "#k8s"],
            removeTags: ["docs"],
          }),
        },
      );
      assert.equal(patchOk.status, 200);
      const patched = await patchOk.json();
      assert.deepEqual(patched.page.tags, ["ops", "stale", "k8s"]);
      assert.equal(patched.page.category, "Documentation");
      assert.equal(Object.hasOwn(patched.page, "pinned"), false);

      const searchStructured = await (await fetch(
        `${origin}/api/ws/default/pages?q=${
          encodeURIComponent(
            "site:github.com is:stale cat:Documentation -is:pinned",
          )
        }`,
      )).json();
      assert.equal(searchStructured.total, 1);
      assert.equal(searchStructured.pages[0].libraryId, pageId);

      const delOk = await fetch(
        `${origin}/api/ws/default/pages/${pageId}?version=${
          encodeURIComponent(patched.version)
        }`,
        { method: "DELETE", headers: auth },
      );
      assert.equal(delOk.status, 200);
      assert.equal((await delOk.json()).deleted, true);

      const getMissing = await fetch(
        `${origin}/api/ws/default/pages/${pageId}`,
      );
      assert.equal(getMissing.status, 404);
      await getMissing.text();
    } finally {
      await server.shutdown();
      await server.finished;
    }
  });
});

Deno.test("library archive snapshots preserve across history limit and support conflict-safe restore", async () => {
  const dir = await Deno.makeTempDir({ prefix: "tablibrary-arch-test-" });
  try {
    const dbPath = join(dir, "archive-snap.db");
    const seed = {
      schemaVersion: 1,
      workspaces: [
        { id: "default", name: "Default", archived: false },
        { id: "empty", name: "Empty", archived: false },
        { id: "client", name: "Client", color: 210, archived: false },
      ],
      groups: [
        { id: 10, title: "Core", color: "blue" },
        { id: 20, title: "Deck", color: "purple" },
      ],
      tabs: [
        {
          libraryId: "p-default",
          workspaceId: "default",
          title: "Home",
          url: "https://example.test/home",
          category: "Core",
          groupId: 10,
          tags: [],
        },
        {
          libraryId: "p-client",
          workspaceId: "client",
          title: "Pitch Deck",
          url: "https://client.test/deck",
          category: "Work",
          groupId: 20,
          tags: ["q4"],
        },
      ],
    };
    const library = await Library.open(dbPath, { seed: () => seed });
    let port = 0;
    const server = createServer(library, {
      port: 0,
      onListen(address) {
        port = address.port;
      },
    });
    const origin = `http://127.0.0.1:${port}`;
    const auth = {
      "Content-Type": "application/json",
      "X-Library-Token": library.token,
      Origin: origin,
    };

    try {
      const emptyArch = await fetch(`${origin}/api/ws/empty/archive`, {
        method: "POST",
        headers: auth,
        body: "{}",
      });
      assert.equal(emptyArch.status, 400);
      assert.match(
        await emptyArch.text(),
        /Empty libraries cannot be archived/,
      );

      const archResp = await fetch(`${origin}/api/ws/client/archive`, {
        method: "POST",
        headers: auth,
        body: "{}",
      });
      assert.equal(archResp.status, 200);
      const archState = await archResp.json();
      const archiveId = archState.snapshotId;
      assert.equal(archState.archivedWorkspace.id, "client");
      assert.equal(archState.data.workspaces.length, 2);

      // Remove empty library so "default" is the last active library
      const curState = library.read();
      library.save(
        {
          ...curState.data,
          workspaces: curState.data.workspaces.filter((w) => w.id !== "empty"),
        },
        curState.version,
      );

      const lastArch = await fetch(`${origin}/api/ws/default/archive`, {
        method: "POST",
        headers: auth,
        body: "{}",
      });
      assert.equal(lastArch.status, 400);
      await lastArch.text();

      for (let i = 0; i < 105; i++) {
        library.createSnapshot(`Checkpoint ${i}`);
      }

      const histJson = await (await fetch(`${origin}/api/history?limit=10`))
        .json();
      const preserved = histJson.entries.find((e) => e.id === archiveId);
      assert(preserved, "library archive must survive full snapshot pruning");
      assert.equal(preserved.kind, "library-archive");

      const expResp = await fetch(
        `${origin}/api/history/${archiveId}/export`,
      );
      assert.equal(expResp.status, 200);
      assert.match(
        expResp.headers.get("Content-Disposition") ?? "",
        new RegExp(`tablibrary-archive-client-${archiveId}\\.json`),
      );
      await expResp.text();

      const rest1 = await fetch(`${origin}/api/history/${archiveId}/restore`, {
        method: "POST",
        headers: auth,
        body: "{}",
      });
      assert.equal(rest1.status, 200);
      const rest1State = await rest1.json();
      assert.equal(rest1State.restoredWorkspace.id, "client");
      assert.equal(rest1State.data.workspaces.length, 2);
      assert.equal(rest1State.data.tabs.length, 2);

      const conflictResp = await fetch(
        `${origin}/api/history/${archiveId}/restore`,
        { method: "POST", headers: auth, body: "{}" },
      );
      assert.equal(conflictResp.status, 409);
      const conflictBody = await conflictResp.json();
      assert.equal(conflictBody.code, "LIBRARY_NAME_CONFLICT");
      assert.equal(conflictBody.conflict.suggestedName, "Client (restored)");

      const rest2 = await fetch(`${origin}/api/history/${archiveId}/restore`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ name: "Client Copy", handle: "client-copy" }),
      });
      assert.equal(rest2.status, 200);
      const rest2State = await rest2.json();
      assert.equal(rest2State.restoredWorkspace.id, "client-copy");
      assert.equal(rest2State.data.workspaces.length, 3);
      assert.equal(rest2State.data.tabs.length, 3);
      const restoredTab = rest2State.data.tabs.find((t) =>
        t.workspaceId === "client-copy"
      );
      assert.notEqual(restoredTab.libraryId, "p-client");
      assert.notEqual(restoredTab.groupId, 20);

      // Verify skipSnapshot: true saves changes without adding a history snapshot
      const beforeHist = await (await fetch(`${origin}/api/history?limit=100`))
        .json();
      const skipData = structuredClone(rest2State.data);
      skipData.tabs[0].title = "Updated without snapshot";
      const skipResp = await fetch(`${origin}/api/library`, {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({
          data: skipData,
          version: rest2State.version,
          skipSnapshot: true,
        }),
      });
      assert.equal(skipResp.status, 200);
      const skipState = await skipResp.json();
      assert.equal(skipState.snapshotId, undefined);
      assert.equal(skipState.data.tabs[0].title, "Updated without snapshot");
      const afterHist = await (await fetch(`${origin}/api/history?limit=100`))
        .json();
      assert.equal(afterHist.entries.length, beforeHist.entries.length);
    } finally {
      await server.shutdown();
      await server.finished;
      library.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

Deno.test("moving a category to a new library and merging libraries persist atomically with snapshot restore", async () => {
  const dir = await Deno.makeTempDir({ prefix: "tablibrary-merge-cat-" });
  try {
    const seed = {
      schemaVersion: 1,
      workspaces: [
        { id: "work", name: "Work", color: 210, archived: false },
        { id: "personal", name: "Personal", color: 158, archived: false },
      ],
      tabs: [
        {
          libraryId: "p-1",
          id: null,
          windowId: null,
          index: 0,
          groupId: -1,
          incognito: false,
          workspaceId: "work",
          title: "SQLite Docs",
          url: "https://sqlite.org/docs.html",
          category: "Databases",
          tags: ["sql"],
        },
        {
          libraryId: "p-2",
          id: null,
          windowId: null,
          index: 1,
          groupId: -1,
          incognito: false,
          workspaceId: "work",
          title: "Runbook",
          url: "https://example.com/runbook",
          category: "Ops",
          tags: ["ops"],
        },
        {
          libraryId: "p-3",
          id: null,
          windowId: null,
          index: 2,
          groupId: -1,
          incognito: false,
          workspaceId: "personal",
          title: "Home Lab",
          url: "https://example.com/homelab",
          category: "Infra",
          tags: ["lab"],
        },
      ],
      groups: [],
    };
    const dbPath = join(dir, "library.db");
    const library = await Library.open(dbPath, { seed: () => seed });
    let port = 0;
    const server = createServer(library, {
      port: 0,
      onListen(address) {
        port = address.port;
      },
    });
    const origin = `http://127.0.0.1:${port}`;
    const auth = {
      "Content-Type": "application/json",
      "X-Library-Token": library.token,
      Origin: origin,
    };

    try {
      const initial = await (await fetch(`${origin}/api/library`)).json();

      // 1. Move category "Databases" out of "work" into a brand-new library "research"
      const moveData = structuredClone(initial.data);
      moveData.workspaces.push({
        id: "research",
        name: "Research",
        archived: false,
      });
      moveData.tabs.find((t) => t.libraryId === "p-1").workspaceId = "research";

      const moveResp = await fetch(`${origin}/api/library`, {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({
          data: moveData,
          version: initial.version,
          snapshotLabel: "Before moving “Databases” → Research",
        }),
      });
      assert.equal(moveResp.status, 200);
      const movedState = await moveResp.json();
      assert.equal(movedState.data.workspaces.length, 3);
      assert.equal(
        movedState.data.tabs.find((t) => t.libraryId === "p-1").workspaceId,
        "research",
      );

      // 2. Merge "work" + "personal" into a new library "combined" with custom categoryOrder
      const mergeData = structuredClone(movedState.data);
      const mergedIds = new Set(["work", "personal"]);
      mergeData.tabs.forEach((t) => {
        if (mergedIds.has(t.workspaceId)) t.workspaceId = "combined";
      });
      mergeData.workspaces = [
        {
          id: "combined",
          name: "Combined",
          color: 252,
          archived: false,
          categoryOrder: ["Infra", "Ops"],
        },
        ...mergeData.workspaces.filter((ws) => !mergedIds.has(ws.id)),
      ];

      const mergeResp = await fetch(`${origin}/api/library`, {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({
          data: mergeData,
          version: movedState.version,
          snapshotLabel: "Before merging “Work” + “Personal” → “Combined”",
        }),
      });
      assert.equal(mergeResp.status, 200);
      const mergedState = await mergeResp.json();
      assert.deepEqual(
        mergedState.data.workspaces.map((ws) => ws.id).sort(),
        ["combined", "research"],
      );
      assert.deepEqual(
        mergedState.data.workspaces.find((ws) => ws.id === "combined")
          .categoryOrder,
        ["Infra", "Ops"],
      );
      assert.equal(
        mergedState.data.tabs.filter((t) => t.workspaceId === "combined")
          .length,
        2,
      );

      // 3. Verify labeled snapshot exists and restores cleanly
      const hist = await (await fetch(`${origin}/api/history`)).json();
      const mergeSnap = hist.entries.find((e) =>
        e.label?.includes("Before merging")
      );
      assert.ok(mergeSnap);

      const restoreResp = await fetch(
        `${origin}/api/history/${encodeURIComponent(mergeSnap.id)}/restore`,
        {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ version: mergedState.version }),
        },
      );
      assert.equal(restoreResp.status, 200);
      const restored = await restoreResp.json();
      assert.deepEqual(
        restored.data.workspaces.map((ws) => ws.id).sort(),
        ["personal", "research", "work"],
      );
      assert.equal(
        restored.data.tabs.find((t) => t.libraryId === "p-1").workspaceId,
        "research",
      );

      // 4. Verify workspace categoryOrder persists across SQLite reopen
      const orderData = structuredClone(restored.data);
      orderData.workspaces.find((ws) => ws.id === "work").categoryOrder = [
        "Ops",
        "Databases",
      ];
      const orderResp = await fetch(`${origin}/api/library`, {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({
          data: orderData,
          version: restored.version,
          skipSnapshot: true,
        }),
      });
      assert.equal(orderResp.status, 200);

      await server.shutdown();
      await server.finished;
      library.close();
      const reopened = await Library.open(dbPath, {
        seed: () => assert.fail("must not reseed"),
      });
      const reopenedState = reopened.read();
      assert.deepEqual(
        reopenedState.data.workspaces.find((ws) => ws.id === "work")
          .categoryOrder,
        ["Ops", "Databases"],
      );
      reopened.close();
    } finally {
      try {
        await server.shutdown();
        await server.finished;
      } catch {
        // Already shut down above.
      }
      try {
        library.close();
      } catch {
        // Already closed above.
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

Deno.test("browser discovery, target validation, /api/browsers, and workspace.openTarget persist cleanly", async () => {
  const dir = await Deno.makeTempDir({ prefix: "tablibrary-browsers-" });
  try {
    const appsDir = join(dir, "Applications");
    const supportDir = join(dir, "ApplicationSupport");
    await mkdir(join(appsDir, "Google Chrome.app"), { recursive: true });
    await mkdir(join(appsDir, "Microsoft Edge.app"), { recursive: true });
    await mkdir(join(appsDir, "Safari.app"), { recursive: true });
    await mkdir(join(supportDir, "Google", "Chrome"), { recursive: true });
    await mkdir(join(supportDir, "Microsoft Edge", "Default", "Workspaces"), {
      recursive: true,
    });

    await writeFile(
      join(supportDir, "Google", "Chrome", "Local State"),
      JSON.stringify({
        profile: {
          info_cache: {
            "Profile 1": { name: "Work", user_name: "work@example.test" },
            Default: { name: "Personal", user_name: "me@example.test" },
            "Guest Profile": { name: "Guest" },
          },
        },
      }),
    );
    await writeFile(
      join(supportDir, "Microsoft Edge", "Local State"),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: "Default", user_name: "edge@example.test" },
          },
        },
      }),
    );
    await writeFile(
      join(
        supportDir,
        "Microsoft Edge",
        "Default",
        "Workspaces",
        "WorkspacesCache",
      ),
      JSON.stringify({
        workspaces: [
          { id: "ws-guid-2", name: "Ops", count: 4 },
          { id: "ws-guid-1", name: "Architecture", count: 7 },
          { id: "../bad", name: "Traversal" },
        ],
      }),
    );

    const browsers = await discoverBrowsersWithRoots([appsDir], supportDir);
    assert.equal(browsers.length, 3);
    assert.equal(browsers[0].id, "chrome");
    assert.equal(Boolean(browsers[0].permissionDenied), false);
    assert.deepEqual(
      browsers[0].profiles.map((p) => p.id),
      ["Default", "Profile 1"],
    );
    assert.equal(browsers[1].id, "edge");
    assert.equal(Boolean(browsers[1].permissionDenied), false);
    assert.deepEqual(
      browsers[1].profiles[0].workspaces.map((w) => w.name),
      ["Architecture", "Ops"],
    );
    assert.equal(browsers[2].id, "safari");
    assert.equal(Boolean(browsers[2].permissionDenied), false);

    if (Deno.build.os !== "windows") {
      const chromeLocalState = join(
        supportDir,
        "Google",
        "Chrome",
        "Local State",
      );
      await Deno.chmod(chromeLocalState, 0o000);
      try {
        let blocked = false;
        try {
          await Deno.readTextFile(chromeLocalState);
        } catch {
          blocked = true;
        }
        if (blocked) {
          const deniedBrowsers = await discoverBrowsersWithRoots(
            [appsDir],
            supportDir,
          );
          assert.equal(deniedBrowsers[0].id, "chrome");
          assert.deepEqual(deniedBrowsers[0].profiles, []);
          assert.equal(deniedBrowsers[0].permissionDenied, true);

          mergeConfiguredProfiles(deniedBrowsers, {
            chrome: [{
              id: "Profile 2",
              name: "Work",
              email: "w@example.test",
            }],
          });
          assert.equal(Boolean(deniedBrowsers[0].permissionDenied), false);
          assert.equal(deniedBrowsers[0].profiles[0].id, "Profile 2");
          const mergedPlan = resolveOpenPlan(
            parseOpenTarget({ browserId: "chrome", profileId: "Profile 2" }),
            deniedBrowsers,
          );
          assert.equal(mergedPlan.profileId, "Profile 2");
        }
      } finally {
        await Deno.chmod(chromeLocalState, 0o644);
      }
    }

    const parsedEdge = parseOpenTarget({
      browserId: "edge",
      profileId: "Default",
      workspaceId: "ws-guid-1",
    });
    const plan = resolveOpenPlan(parsedEdge, browsers);
    assert.equal(plan.kind, "edgeWorkspace");
    assert.equal(plan.workspaceId, "ws-guid-1");

    assert.throws(
      () => parseOpenTarget({ browserId: "chrome", profileId: "../escape" }),
      ValidationError,
    );
    assert.throws(
      () => parseOpenTarget({ browserId: "safari", profileId: "Default" }),
      ValidationError,
    );
    assert.throws(
      () => parseOpenTarget({ browserId: "chrome", workspaceId: "ws-guid-1" }),
      ValidationError,
    );

    const dbPath = join(dir, "library.db");
    const seed = {
      schemaVersion: 1,
      workspaces: [
        {
          id: "default",
          name: "Default",
          archived: false,
          openTarget: { browserId: "chrome", profileId: "Profile 1" },
        },
      ],
      groups: [],
      tabs: [],
    };
    const library = await Library.open(dbPath, { seed: () => seed });
    let port = 0;
    const server = createServer(library, {
      port: 0,
      onListen(address) {
        port = address.port;
      },
    });
    const origin = `http://127.0.0.1:${port}`;
    const auth = {
      "Content-Type": "application/json",
      "X-Library-Token": library.token,
      Origin: origin,
    };

    try {
      const browsersResp = await fetch(`${origin}/api/browsers`);
      assert.equal(browsersResp.status, 200);
      const browsersJson = await browsersResp.json();
      assert.ok(Array.isArray(browsersJson.browsers));

      const configPath = join(dir, "config.json");
      await writeFile(configPath, JSON.stringify({ port: 9123 }));

      const unauthBp = await fetch(`${origin}/api/browser-profiles`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ browserId: "chrome", profiles: [] }),
      });
      assert.equal(unauthBp.status, 403);

      const badBp = await fetch(`${origin}/api/browser-profiles`, {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({
          browserId: "chrome",
          profiles: [{ id: "../escape", name: "Bad" }],
        }),
      });
      assert.equal(badBp.status, 400);

      const saveBp = await fetch(`${origin}/api/browser-profiles`, {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({
          browserId: "chrome",
          profiles: [
            { id: "Profile 2", name: "Work", email: "work@example.test" },
            { id: "Default", name: "Personal" },
          ],
        }),
      });
      assert.equal(saveBp.status, 200);
      const savedBpJson = await saveBp.json();
      assert.deepEqual(
        savedBpJson.configuredProfiles.chrome.map((p) => p.id),
        ["Default", "Profile 2"],
      );

      const persistedConfig = JSON.parse(await Deno.readTextFile(configPath));
      assert.equal(persistedConfig.port, 9123);
      assert.equal(persistedConfig.browserProfiles.chrome.length, 2);

      const browsersAfterSave = await (await fetch(`${origin}/api/browsers`))
        .json();
      assert.deepEqual(
        browsersAfterSave.configuredProfiles.chrome.map((p) => p.id),
        ["Default", "Profile 2"],
      );

      const badOpen = await fetch(`${origin}/api/open`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          urls: ["https://example.test"],
          target: { browserId: "unknown-browser" },
        }),
      });
      assert.equal(badOpen.status, 400);

      const libState = await (await fetch(`${origin}/api/library`)).json();
      assert.deepEqual(libState.data.workspaces[0].openTarget, {
        browserId: "chrome",
        profileId: "Profile 1",
      });
    } finally {
      await server.shutdown();
      await server.finished;
      library.close();
    }

    const reopened = await Library.open(dbPath, {
      seed: () => assert.fail("must not reseed"),
    });
    assert.deepEqual(reopened.read().data.workspaces[0].openTarget, {
      browserId: "chrome",
      profileId: "Profile 1",
    });
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
