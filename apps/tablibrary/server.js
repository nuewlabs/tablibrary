// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, open, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  filterAndRankTabs,
  isPinnedTab,
  PINNED_CATEGORY,
  storedCategory,
} from "./query.js";

const ROOT = dirname(fileURLToPath(import.meta.url));
const MAX_BODY = 8 * 1024 * 1024;
const MAX_NOTE_BYTES = 256 * 1024;
const STARTED_AT = Date.now();
const encoder = new TextEncoder();

function validateNoteMarkdown(raw) {
  if (typeof raw !== "string") {
    throw new ValidationError("Page notes must be text.");
  }
  if (encoder.encode(raw).length > MAX_NOTE_BYTES) {
    throw new ValidationError(
      `Page note exceeds the ${MAX_NOTE_BYTES / 1024} KiB limit.`,
    );
  }
  return raw.trim() ? raw : null;
}

export class ValidationError extends Error {}
export class ConflictError extends Error {
  constructor(message, details = null) {
    super(message);
    this.details = details;
  }
}
class NotFoundError extends Error {}
class ForbiddenError extends Error {}
class PayloadTooLargeError extends Error {}

const MAX_SNAPSHOT_LABEL = 120;
const WORKSPACE_HANDLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

function isValidWorkspaceHandle(handle) {
  return WORKSPACE_HANDLE_RE.test(handle) && handle.toLowerCase() !== "all";
}

function slugifyWorkspaceId(input, existingIds = new Set()) {
  let base = String(input || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  if (!base || base === "all") base = "library";
  const existingLower = new Set([...existingIds].map((id) => id.toLowerCase()));
  if (!existingLower.has(base)) return base;
  let n = 2;
  while (true) {
    const suffix = `-${n}`;
    const prefix = base.slice(0, 64 - suffix.length).replace(/-+$/g, "") ||
      "lib";
    const candidate = `${prefix}${suffix}`;
    if (candidate !== "all" && !existingLower.has(candidate)) return candidate;
    n += 1;
  }
}

function suggestRestoredName(baseName, existingNamesLower) {
  const base = (baseName || "").trim() || "Library";
  let n = 1;
  while (true) {
    const suffix = n === 1 ? " (restored)" : ` (restored ${n})`;
    const maxPrefix = Math.max(0, 80 - suffix.length);
    const candidate = `${base.slice(0, maxPrefix).trimEnd()}${suffix}`;
    if (!existingNamesLower.has(candidate.toLowerCase())) return candidate;
    n += 1;
  }
}

function normalizeSnapshotLabel(label) {
  if (label === undefined || label === null) return null;
  if (typeof label !== "string") {
    throw new ValidationError("Snapshot label must be text.");
  }
  const trimmed = label.trim();
  if (!trimmed) return null;
  if ([...trimmed].length > MAX_SNAPSHOT_LABEL) {
    throw new ValidationError(
      `Snapshot label must be at most ${MAX_SNAPSHOT_LABEL} characters.`,
    );
  }
  return trimmed;
}

function headerIfMatch(request) {
  const raw = request.headers.get("If-Match");
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^W\//, "").trim().replace(/^"+|"+$/g, "")
    .trim();
  return trimmed || null;
}

function parseOptionalVersion(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new ValidationError("version must be text.");
  }
  return value;
}

function verifyExpectedVersion(current, bodyVer, headerVer) {
  if (headerVer && headerVer !== current) {
    throw new ConflictError(
      "Changes from another window or process arrived first. Reload and retry.",
    );
  }
  if (bodyVer && bodyVer !== current) {
    throw new ConflictError(
      "Changes from another window or process arrived first. Reload and retry.",
    );
  }
}

function decodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ValidationError("Invalid URL path encoding.");
  }
}

function requireToken(request, library) {
  if (!tokenMatches(request.headers.get("X-Library-Token"), library.token)) {
    throw new ForbiddenError("Invalid local request.");
  }
}

async function readJsonObject(
  request,
  emptyError,
  {
    allowEmpty = false,
    maxBytes = MAX_BODY,
    tooLargeError = "The request exceeds 8 MB.",
  } = {},
) {
  const length = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(length) && length > maxBytes) {
    throw new PayloadTooLargeError(tooLargeError);
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > maxBytes) {
    throw new PayloadTooLargeError(tooLargeError);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ValidationError("The request must contain valid JSON.");
  }
  if (!text.trim()) {
    if (allowEmpty) return {};
    throw new ValidationError(emptyError);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ValidationError("The request must contain valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ValidationError("The request body must be a JSON object.");
  }
  return parsed;
}

function normalizeTagsArray(rawTags) {
  const out = [];
  const seen = new Set();
  for (const item of rawTags) {
    if (typeof item !== "string") {
      throw new ValidationError("Tags must be a list of strings.");
    }
    const cleaned = item.trim().replace(/^#+/, "").trim();
    if (!cleaned || [...cleaned].length > 128) {
      throw new ValidationError(
        "Tags must be nonempty strings of at most 128 characters.",
      );
    }
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(cleaned);
    }
  }
  if (out.length > 64) {
    throw new ValidationError("A page can have at most 64 tags.");
  }
  return out;
}

function validate(data) {
  if (!data || typeof data !== "object" || data.schemaVersion !== 1) {
    throw new ValidationError("Expected a schemaVersion 1 tab export.");
  }
  if (
    !Array.isArray(data.workspaces) || data.workspaces.length < 1 ||
    data.workspaces.length > 100
  ) {
    throw new ValidationError("The library must contain 1 to 100 workspaces.");
  }
  const workspaceIds = new Set();
  const workspaceNames = new Set();
  let activeWorkspaces = 0;
  for (const workspace of data.workspaces) {
    if (
      !workspace || typeof workspace !== "object" || Array.isArray(workspace)
    ) {
      throw new ValidationError("Every workspace must be an object.");
    }
    if (
      typeof workspace.id !== "string" || !workspace.id.trim() ||
      workspace.id.length > 64 || workspaceIds.has(workspace.id)
    ) {
      throw new ValidationError("Every workspace must have a unique ID.");
    }
    if (workspace.id.toLowerCase() === "all" || workspace.id.includes("/")) {
      throw new ValidationError(
        "Workspace handle cannot be 'all' or contain '/'.",
      );
    }
    workspaceIds.add(workspace.id);
    if (
      typeof workspace.name !== "string" || !workspace.name.trim() ||
      workspace.name.length > 80
    ) {
      throw new ValidationError(
        "Every workspace needs a name of at most 80 characters.",
      );
    }
    const nameKey = workspace.name.trim().toLowerCase();
    if (workspaceNames.has(nameKey)) {
      throw new ValidationError("Workspace names must be unique.");
    }
    workspaceNames.add(nameKey);
    if (
      workspace.color !== undefined && workspace.color !== null &&
      (!Number.isInteger(workspace.color) || workspace.color < 0 ||
        workspace.color > 359)
    ) {
      throw new ValidationError(
        "Workspace color must be an integer between 0 and 359.",
      );
    }
    if (
      workspace.archived !== undefined &&
      typeof workspace.archived !== "boolean"
    ) {
      throw new ValidationError("Workspace archived flag must be a boolean.");
    }
    if (!workspace.archived) activeWorkspaces++;
  }
  if (activeWorkspaces < 1) {
    throw new ValidationError("At least one active workspace is required.");
  }
  if (!Array.isArray(data.groups) || !Array.isArray(data.tabs)) {
    throw new ValidationError(
      "The library must contain tabs and groups arrays.",
    );
  }
  const groupIds = new Set();
  for (const group of data.groups) {
    if (!group || !Number.isInteger(group.id) || groupIds.has(group.id)) {
      throw new ValidationError("Every group must have a unique integer ID.");
    }
    groupIds.add(group.id);
  }
  const seen = new Set();
  for (const tab of data.tabs) {
    if (!tab || typeof tab !== "object" || Array.isArray(tab)) {
      throw new ValidationError("Every page must be an object.");
    }
    if (
      typeof tab.libraryId !== "string" || !tab.libraryId ||
      tab.libraryId.length > 128 || seen.has(tab.libraryId)
    ) {
      throw new ValidationError("Every page must have a unique libraryId.");
    }
    seen.add(tab.libraryId);
    if (
      typeof tab.workspaceId !== "string" || !workspaceIds.has(tab.workspaceId)
    ) {
      throw new ValidationError(
        "Every page must belong to an existing workspace.",
      );
    }
    if (
      !Number.isInteger(tab.groupId) ||
      (tab.groupId !== -1 && !groupIds.has(tab.groupId))
    ) {
      throw new ValidationError(
        "Page group IDs must refer to an existing group or be -1.",
      );
    }
    if (
      typeof tab.category !== "string" || !tab.category.trim() ||
      tab.category.length > 160
    ) {
      throw new ValidationError(
        "Every page needs a category of at most 160 characters.",
      );
    }
    if (
      tab.title !== null &&
      (typeof tab.title !== "string" || tab.title.length > 4096)
    ) {
      throw new ValidationError(
        "Page titles must be text of at most 4096 characters.",
      );
    }
    if (tab.url !== null) {
      if (typeof tab.url !== "string" || tab.url.length > 65536) {
        throw new ValidationError(
          "Page URLs must be text of at most 65536 characters.",
        );
      }
      let parsed;
      try {
        parsed = new URL(tab.url);
      } catch {
        throw new ValidationError("Every page must have a valid URL.");
      }
      if (
        ![
          "http:",
          "https:",
          "chrome:",
          "chrome-extension:",
          "about:",
          "file:",
        ].includes(parsed.protocol)
      ) {
        throw new ValidationError("Unsupported page URL scheme.");
      }
    }
    if (
      !Array.isArray(tab.tags) || tab.tags.length > 64 || tab.tags.some(
        (tag) => typeof tag !== "string" || !tag.trim() || tag.length > 128,
      )
    ) {
      throw new ValidationError(
        "Tags must be a list of up to 64 nonempty labels.",
      );
    }
    if (tab.notesMarkdown !== undefined && tab.notesMarkdown !== null) {
      validateNoteMarkdown(tab.notesMarkdown);
    }
    if (tab.noteUpdatedAt !== undefined && tab.noteUpdatedAt !== null) {
      if (
        typeof tab.noteUpdatedAt !== "string" || tab.noteUpdatedAt.length > 64
      ) {
        throw new ValidationError(
          "noteUpdatedAt must be text of at most 64 characters.",
        );
      }
    }
  }
}

const TABLES_SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  color INTEGER,
  archived INTEGER NOT NULL DEFAULT 0,
  extra TEXT NOT NULL CHECK (json_valid(extra))
);
CREATE TABLE IF NOT EXISTS tab_groups (
  id INTEGER PRIMARY KEY,
  position INTEGER NOT NULL,
  title TEXT,
  color TEXT,
  extra TEXT NOT NULL CHECK (json_valid(extra))
);
CREATE TABLE IF NOT EXISTS pages (
  library_id TEXT PRIMARY KEY,
  position INTEGER NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  title TEXT,
  url TEXT,
  category TEXT NOT NULL,
  group_id INTEGER REFERENCES tab_groups(id),
  extra TEXT NOT NULL CHECK (json_valid(extra))
);
CREATE TABLE IF NOT EXISTS page_tags (
  library_id TEXT NOT NULL REFERENCES pages(library_id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  tag TEXT NOT NULL,
  PRIMARY KEY (library_id, position)
);
CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  revision INTEGER NOT NULL,
  saved_at TEXT NOT NULL,
  document TEXT NOT NULL,
  label TEXT,
  kind TEXT NOT NULL DEFAULT 'full',
  workspace_meta TEXT
);
CREATE TABLE IF NOT EXISTS site_icons (
  host TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS staged_plans (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  summary TEXT NOT NULL,
  plan_json TEXT NOT NULL CHECK (json_valid(plan_json))
);
`;

const INDEXES_SCHEMA = `
CREATE INDEX IF NOT EXISTS pages_workspace ON pages(workspace_id);
CREATE INDEX IF NOT EXISTS pages_category ON pages(category);
CREATE INDEX IF NOT EXISTS pages_url ON pages(url);
CREATE INDEX IF NOT EXISTS page_tags_tag ON page_tags(tag);
`;

// Any write, including one made with an external SQLite tool, bumps the
// revision so a stale browser tab gets a conflict instead of overwriting it.
const REVISION_TRIGGERS = ["workspaces", "tab_groups", "pages", "page_tags"]
  .flatMap((table) =>
    ["INSERT", "UPDATE", "DELETE"].map((event) => `
CREATE TRIGGER IF NOT EXISTS ${table}_${event.toLowerCase()}_revision
AFTER ${event} ON ${table} BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision';
END;`)
  ).join("\n");

const HISTORY_LIMIT = 100;
const MAX_SITE_ICONS_PER_REQUEST = 500;
// About 16 KB of image bytes once base64-encoded.
const MAX_SITE_ICON_CHARS = 22_000;
const ICON_HOST = /^[a-z0-9.-]{1,253}$/;
const ICON_DATA =
  /^data:image\/(?:png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,[A-Za-z0-9+/=]+$/;

/** Validates a `{ host: dataUri }` map of site icons sent by the dashboard. */
function validateSiteIcons(icons) {
  if (!icons || typeof icons !== "object" || Array.isArray(icons)) {
    throw new ValidationError("icons must be an object.");
  }
  const entries = Object.entries(icons);
  if (entries.length > MAX_SITE_ICONS_PER_REQUEST) {
    throw new ValidationError(
      `At most ${MAX_SITE_ICONS_PER_REQUEST} icons can be saved at once.`,
    );
  }
  for (const [host, data] of entries) {
    if (!ICON_HOST.test(host)) {
      throw new ValidationError(
        `Icon host '${host}' must be a lowercase hostname.`,
      );
    }
    if (
      typeof data !== "string" || data.length > MAX_SITE_ICON_CHARS ||
      !ICON_DATA.test(data)
    ) {
      throw new ValidationError(
        `Icon for '${host}' must be a base64 image data URI of at most ${MAX_SITE_ICON_CHARS} characters.`,
      );
    }
  }
  return entries;
}
const DEFAULT_WORKSPACE = { id: "default", name: "Default", archived: false };
const EMPTY_LIBRARY = {
  schemaVersion: 1,
  workspaces: [DEFAULT_WORKSPACE],
  groups: [],
  tabs: [],
};

function withoutKeys(object, keys) {
  return Object.fromEntries(
    Object.entries(object).filter(([key]) => !keys.includes(key)),
  );
}

export function normalizeLibrary(data, { defaultCategory } = {}) {
  if (!data || typeof data !== "object" || !Array.isArray(data.tabs)) {
    throw new ValidationError("Expected a tab export object.");
  }
  const copy = structuredClone(data);
  if (!Array.isArray(copy.groups)) copy.groups = copy.groups ?? [];
  if (!Array.isArray(copy.workspaces) || !copy.workspaces.length) {
    copy.workspaces = [{ ...DEFAULT_WORKSPACE }];
  } else {
    copy.workspaces = copy.workspaces.map((ws) =>
      ws && typeof ws === "object" && !Array.isArray(ws)
        ? { ...ws, archived: Boolean(ws.archived) }
        : ws
    );
  }
  const fallbackWorkspaceId = copy.workspaces.find(
    (ws) => ws && typeof ws === "object" && !ws.archived,
  )?.id ?? copy.workspaces[0]?.id;
  for (const tab of copy.tabs) {
    if (!tab || typeof tab !== "object") {
      throw new ValidationError("Every page must be an object.");
    }
    if (!Object.hasOwn(tab, "libraryId")) tab.libraryId = randomUUID();
    if (typeof tab.workspaceId !== "string" || !tab.workspaceId.trim()) {
      tab.workspaceId = fallbackWorkspaceId;
    }
    if (
      defaultCategory &&
      !(typeof tab.category === "string" && tab.category.trim())
    ) {
      tab.category = defaultCategory;
    }
  }
  validate(copy);
  return copy;
}

export async function readJsonLibrary(path, options) {
  return normalizeLibrary(JSON.parse(await readFile(path, "utf8")), options);
}

function migrateWorkspaces(db) {
  const columns = db.prepare("PRAGMA table_info(pages)").all();
  const hasWorkspaceCol = columns.some((col) => col.name === "workspace_id");
  const hasWorkspaces =
    db.prepare("SELECT COUNT(*) AS count FROM workspaces").get().count > 0;
  const initialized = db.prepare(
    "SELECT 1 FROM meta WHERE key = 'revision'",
  ).get();
  if (hasWorkspaceCol && (!initialized || hasWorkspaces)) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `INSERT OR IGNORE INTO workspaces
       (id, position, name, color, archived, extra)
       VALUES (?, 0, ?, NULL, 0, '{}')`,
    ).run(DEFAULT_WORKSPACE.id, DEFAULT_WORKSPACE.name);
    if (!hasWorkspaceCol) {
      db.exec(
        "ALTER TABLE pages ADD COLUMN workspace_id TEXT REFERENCES workspaces(id)",
      );
    }
    db.prepare(
      "UPDATE pages SET workspace_id = ? WHERE workspace_id IS NULL",
    ).run(DEFAULT_WORKSPACE.id);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function migrateHistoryColumns(db) {
  const columns = db.prepare("PRAGMA table_info(history)").all();
  const names = new Set(columns.map((col) => col.name));
  if (!names.has("label")) {
    db.exec("ALTER TABLE history ADD COLUMN label TEXT;");
  }
  if (!names.has("kind")) {
    db.exec(
      "ALTER TABLE history ADD COLUMN kind TEXT NOT NULL DEFAULT 'full';",
    );
  }
  if (!names.has("workspace_meta")) {
    db.exec("ALTER TABLE history ADD COLUMN workspace_meta TEXT;");
  }
}

/**
 * Moves pages flagged in the retired `pinned` column into the Pinned
 * category, then drops the column.
 */
function migratePinnedColumn(db) {
  const columns = db.prepare("PRAGMA table_info(pages)").all();
  if (!columns.some((col) => col.name === "pinned")) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE pages SET category = ? WHERE pinned = 1").run(
      PINNED_CATEGORY,
    );
    db.exec("ALTER TABLE pages DROP COLUMN pinned");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export async function loadSeedLibrary(
  candidates,
  { defaultCategory = "Needs Review" } = {},
) {
  for (const path of candidates) {
    try {
      return {
        path,
        data: await readJsonLibrary(path, { defaultCategory }),
      };
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
  }
  return undefined;
}

async function createPrivateFile(path) {
  try {
    await (await open(path, "wx", 0o600)).close();
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return false;
  }
}

export class Library {
  constructor(db, path) {
    this.db = db;
    this.path = path;
    this.token = randomBytes(32).toString("hex");
  }

  /**
   * Opens (or creates) the SQLite library. A new database is seeded by calling
   * `seed()` when given; `replaceWith` replaces existing contents, keeping the
   * previous contents in history.
   */
  static async open(path, { seed, replaceWith } = {}) {
    path = resolve(path);
    await createPrivateFile(path);
    await chmod(path, 0o600);
    const db = new DatabaseSync(path);
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    db.exec(TABLES_SCHEMA);
    migrateWorkspaces(db);
    migrateHistoryColumns(db);
    migratePinnedColumn(db);
    db.exec(INDEXES_SCHEMA + REVISION_TRIGGERS);
    const library = new Library(db, path);
    const initialized = db.prepare(
      "SELECT 1 FROM meta WHERE key = 'revision'",
    ).get();
    try {
      if (!initialized) {
        library.#write((await seed?.()) ?? EMPTY_LIBRARY, { initial: true });
      } else if (replaceWith) {
        library.#write(replaceWith, { label: "Before CLI import" });
      }
    } catch (error) {
      db.close();
      throw error;
    }
    return library;
  }

  close() {
    this.db.close();
  }

  #revision() {
    return String(
      this.db.prepare("SELECT value FROM meta WHERE key = 'revision'").get()
        .value,
    );
  }

  #document() {
    const meta = this.db.prepare(
      "SELECT value FROM meta WHERE key = 'document'",
    ).get();
    const workspaces = this.db.prepare(
      "SELECT id, name, color, archived, extra FROM workspaces ORDER BY position",
    ).all().map((row) => ({
      ...JSON.parse(row.extra),
      id: row.id,
      name: row.name,
      ...(row.color === null ? {} : { color: row.color }),
      archived: row.archived === 1,
    }));
    const groups = this.db.prepare(
      "SELECT id, title, color, extra FROM tab_groups ORDER BY position",
    ).all().map((row) => ({
      ...JSON.parse(row.extra),
      id: row.id,
      ...(row.title === null ? {} : { title: row.title }),
      ...(row.color === null ? {} : { color: row.color }),
    }));
    const tags = new Map();
    for (
      const row of this.db.prepare(
        "SELECT library_id, tag FROM page_tags ORDER BY library_id, position",
      ).all()
    ) {
      if (!tags.has(row.library_id)) tags.set(row.library_id, []);
      tags.get(row.library_id).push(row.tag);
    }
    const tabs = this.db.prepare(
      `SELECT library_id, workspace_id, title, url, category, group_id, extra
       FROM pages ORDER BY position`,
    ).all().map((row) => ({
      ...JSON.parse(row.extra),
      title: row.title,
      url: row.url,
      groupId: row.group_id ?? -1,
      category: row.category,
      tags: tags.get(row.library_id) ?? [],
      libraryId: row.library_id,
      workspaceId: row.workspace_id,
    }));
    return { ...JSON.parse(meta?.value ?? "{}"), workspaces, groups, tabs };
  }

  #insertHistory(
    revNum,
    savedAt,
    docJson,
    label,
    kind = "full",
    workspaceMeta = null,
  ) {
    const res = this.db.prepare(
      "INSERT INTO history (revision, saved_at, document, label, kind, workspace_meta) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(revNum, savedAt, docJson, label, kind, workspaceMeta);
    const id = Number(res.lastInsertRowid);
    if (kind === "full") {
      this.db.prepare(
        `DELETE FROM history
         WHERE kind = 'full'
           AND id NOT IN (SELECT id FROM history WHERE kind = 'full' ORDER BY id DESC LIMIT ?)`,
      ).run(HISTORY_LIMIT);
    }
    return id;
  }

  #writeTables(data) {
    const db = this.db;
    db.exec(
      "DELETE FROM page_tags; DELETE FROM pages; DELETE FROM tab_groups; DELETE FROM workspaces;",
    );
    db.prepare(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('document', ?)",
    ).run(JSON.stringify(withoutKeys(data, ["workspaces", "groups", "tabs"])));
    const insertWorkspace = db.prepare(
      `INSERT INTO workspaces (id, position, name, color, archived, extra)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    data.workspaces.forEach((workspace, position) => {
      const hasColor = typeof workspace.color === "number";
      insertWorkspace.run(
        workspace.id,
        position,
        workspace.name,
        hasColor ? workspace.color : null,
        workspace.archived ? 1 : 0,
        JSON.stringify(
          withoutKeys(workspace, [
            "id",
            "name",
            "archived",
            ...(hasColor ? ["color"] : []),
          ]),
        ),
      );
    });
    const insertGroup = db.prepare(
      `INSERT INTO tab_groups (id, position, title, color, extra)
       VALUES (?, ?, ?, ?, ?)`,
    );
    data.groups.forEach((group, position) => {
      insertGroup.run(
        group.id,
        position,
        typeof group.title === "string" ? group.title : null,
        typeof group.color === "string" ? group.color : null,
        JSON.stringify(
          withoutKeys(group, [
            "id",
            ...(typeof group.title === "string" ? ["title"] : []),
            ...(typeof group.color === "string" ? ["color"] : []),
          ]),
        ),
      );
    });
    const insertPage = db.prepare(
      `INSERT INTO pages
       (library_id, position, workspace_id, title, url, category, group_id, extra)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertTag = db.prepare(
      "INSERT INTO page_tags (library_id, position, tag) VALUES (?, ?, ?)",
    );
    data.tabs.forEach((tab, position) => {
      insertPage.run(
        tab.libraryId,
        position,
        tab.workspaceId,
        tab.title ?? null,
        tab.url ?? null,
        storedCategory(tab.category, tab.pinned === true),
        tab.groupId === -1 ? null : tab.groupId,
        JSON.stringify(
          withoutKeys(tab, [
            "libraryId",
            "workspaceId",
            "title",
            "url",
            "category",
            "groupId",
            "tags",
            "pinned",
          ]),
        ),
      );
      tab.tags.forEach((tag, index) =>
        insertTag.run(tab.libraryId, index, tag)
      );
    });
  }

  #write(
    data,
    { expected, initial = false, label = null, recordSnapshot = true } = {},
  ) {
    validate(data);
    const cleanLabel = normalizeSnapshotLabel(label);
    const db = this.db;
    let snapshotId = null;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (initial) {
        db.prepare("INSERT INTO meta (key, value) VALUES ('revision', '0')")
          .run();
      } else {
        if (expected !== undefined && this.#revision() !== expected) {
          throw new ConflictError(
            "The library changed elsewhere. Reload before editing.",
          );
        }
        if (recordSnapshot) {
          snapshotId = this.#insertHistory(
            Number(this.#revision()),
            new Date().toISOString(),
            JSON.stringify(this.#document()),
            cleanLabel,
            "full",
            null,
          );
        }
      }
      this.#writeTables(data);
      db.exec("COMMIT");
      return snapshotId;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  read() {
    this.db.exec("BEGIN");
    try {
      return {
        data: this.#document(),
        version: this.#revision(),
        token: this.token,
      };
    } finally {
      this.db.exec("COMMIT");
    }
  }

  save(data, version, { label = null, recordSnapshot = true } = {}) {
    const size = encoder.encode(JSON.stringify(data)).length;
    if (size > MAX_BODY) {
      throw new ValidationError("The library exceeds the 8 MB limit.");
    }
    const snapshotId = this.#write(data, {
      expected: version,
      label,
      recordSnapshot,
    });
    const state = this.read();
    return snapshotId === null ? state : { ...state, snapshotId };
  }

  createSnapshot(label = null) {
    const cleanLabel = normalizeSnapshotLabel(label);
    const savedAt = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const revNum = Number(this.#revision());
      const doc = this.#document();
      const pages = Array.isArray(doc.tabs) ? doc.tabs.length : 0;
      const id = this.#insertHistory(
        revNum,
        savedAt,
        JSON.stringify(doc),
        cleanLabel,
        "full",
        null,
      );
      this.db.exec("COMMIT");
      return {
        id,
        revision: revNum,
        savedAt,
        pages,
        label: cleanLabel,
        kind: "full",
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Site icons by hostname. They live outside the library document, so they
   * never change its revision or appear in its snapshots.
   */
  siteIcons() {
    return Object.fromEntries(
      this.db.prepare("SELECT host, data FROM site_icons ORDER BY host").all()
        .map((row) => [row.host, row.data]),
    );
  }

  saveSiteIcons(entries) {
    const updatedAt = new Date().toISOString();
    const upsert = this.db.prepare(
      `INSERT INTO site_icons (host, data, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(host) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const [host, data] of entries) upsert.run(host, data, updatedAt);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return entries.length;
  }

  history(limit = 20) {
    return this.db.prepare(
      `SELECT id, revision, saved_at AS savedAt,
              json_array_length(document, '$.tabs') AS pages,
              label, kind, workspace_meta AS workspaceMeta
       FROM history
       WHERE kind != 'full'
          OR id IN (SELECT id FROM history WHERE kind = 'full' ORDER BY id DESC LIMIT ?)
       ORDER BY id DESC`,
    ).all(limit).map((row) => ({
      id: row.id,
      revision: row.revision,
      savedAt: row.savedAt,
      pages: row.pages ?? 0,
      label: row.label ?? null,
      kind: row.kind || "full",
      ...(row.workspaceMeta
        ? { workspace: JSON.parse(row.workspaceMeta) }
        : {}),
    }));
  }

  getSnapshotDocument(id) {
    const row = this.db.prepare(
      `SELECT id, revision, saved_at AS savedAt, document, label,
              kind, workspace_meta AS workspaceMeta
       FROM history WHERE id = ?`,
    ).get(id);
    if (!row) throw new NotFoundError(`No history entry ${id}.`);
    const normalized = normalizeLibrary(JSON.parse(row.document));
    return {
      entry: {
        id: row.id,
        revision: row.revision,
        savedAt: row.savedAt,
        pages: normalized.tabs.length,
        label: row.label ?? null,
        kind: row.kind || "full",
        ...(row.workspaceMeta
          ? { workspace: JSON.parse(row.workspaceMeta) }
          : {}),
      },
      data: normalized,
    };
  }

  archiveWorkspace(handle, expectedVersion = null) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const currentRev = this.#revision();
      if (expectedVersion !== null && currentRev !== expectedVersion) {
        throw new ConflictError(
          "The library changed elsewhere. Reload before archiving.",
        );
      }
      const curDoc = this.#document();
      const targetLower = handle.toLowerCase();
      const ws = curDoc.workspaces.find((w) =>
        w.id.toLowerCase() === targetLower
      );
      if (!ws) throw new NotFoundError(`Workspace '${handle}' not found.`);

      const remainingWorkspaces = curDoc.workspaces.filter((w) =>
        w.id !== ws.id
      );
      if (!remainingWorkspaces.some((w) => !w.archived)) {
        throw new ValidationError("Keep at least one active library.");
      }

      const wsTabs = [];
      const remainingTabs = [];
      const wsGids = new Set();
      const remainingGids = new Set();
      for (const tab of curDoc.tabs) {
        if (tab.workspaceId === ws.id) {
          if (tab.groupId !== -1) wsGids.add(tab.groupId);
          wsTabs.push(tab);
        } else {
          if (tab.groupId !== -1) remainingGids.add(tab.groupId);
          remainingTabs.push(tab);
        }
      }
      if (wsTabs.length === 0) {
        throw new ValidationError(
          "Empty libraries cannot be archived. Delete it instead.",
        );
      }
      const wsGroups = curDoc.groups.filter((g) => wsGids.has(g.id));
      const remainingGroups = curDoc.groups.filter((g) =>
        remainingGids.has(g.id) || !wsGids.has(g.id)
      );

      const archiveDoc = {
        ...withoutKeys(curDoc, ["workspaces", "groups", "tabs"]),
        workspaces: [{ ...ws, archived: false }],
        groups: wsGroups,
        tabs: wsTabs,
      };
      const wsMeta = {
        id: ws.id,
        name: ws.name,
        ...(typeof ws.color === "number" ? { color: ws.color } : {}),
      };
      const snapshotId = this.#insertHistory(
        Number(currentRev),
        new Date().toISOString(),
        JSON.stringify(archiveDoc),
        `Archived library · ${ws.name}`,
        "library-archive",
        JSON.stringify(wsMeta),
      );

      const nextDoc = {
        ...withoutKeys(curDoc, ["workspaces", "groups", "tabs"]),
        workspaces: remainingWorkspaces,
        groups: remainingGroups,
        tabs: remainingTabs,
      };
      validate(nextDoc);
      this.#writeTables(nextDoc);
      this.db.prepare("DELETE FROM staged_plans WHERE workspace_id = ?").run(
        ws.id,
      );
      this.db.exec("COMMIT");
      return {
        ...this.read(),
        snapshotId,
        archivedWorkspace: wsMeta,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  restore(id, { name = null, handle = null } = {}) {
    const { entry, data } = this.getSnapshotDocument(id);
    if (entry.kind !== "library-archive") {
      const snapshotId = this.#write(data, {
        label: `Before restoring snapshot #${id}`,
      });
      const state = this.read();
      return snapshotId === null ? state : { ...state, snapshotId };
    }

    const origWs = data.workspaces[0];
    if (!origWs) {
      throw new ValidationError("Invalid archived library snapshot.");
    }
    let customName = null;
    if (name !== null && name !== undefined) {
      const trimmed = String(name).trim();
      if (!trimmed || [...trimmed].length > 80) {
        throw new ValidationError("Library name must be 1 to 80 characters.");
      }
      customName = trimmed;
    }
    let customHandle = null;
    if (handle !== null && handle !== undefined) {
      const trimmed = String(handle).trim().toLowerCase();
      if (trimmed) {
        if (!isValidWorkspaceHandle(trimmed)) {
          throw new ValidationError(
            "Handle must use lowercase letters, numbers, and hyphens (not 'all').",
          );
        }
        customHandle = trimmed;
      }
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const currentRev = this.#revision();
      const curDoc = this.#document();
      const curIds = new Set(curDoc.workspaces.map((w) => w.id));
      const curIdsLower = new Set([...curIds].map((s) => s.toLowerCase()));
      const curNamesLower = new Set(
        curDoc.workspaces.map((w) => w.name.trim().toLowerCase()),
      );

      const targetName = customName ?? origWs.name;
      const targetHandle = customHandle ??
        (customName !== null
          ? slugifyWorkspaceId(targetName, curIds)
          : origWs.id);

      const nameTaken = curNamesLower.has(targetName.trim().toLowerCase());
      const handleTaken = curIdsLower.has(targetHandle.toLowerCase());
      if (nameTaken || handleTaken) {
        const suggestedName = suggestRestoredName(origWs.name, curNamesLower);
        const suggestedHandle = slugifyWorkspaceId(
          nameTaken ? suggestedName : origWs.id,
          curIds,
        );
        const message = nameTaken && handleTaken
          ? `A library named "${targetName}" and handle "/ws/${targetHandle}" already exist. Choose a new name to restore.`
          : nameTaken
          ? `A library named "${targetName}" already exists. Choose a new name to restore.`
          : `The handle "/ws/${targetHandle}" is already in use. Choose a new handle to restore.`;
        throw new ConflictError(message, {
          code: "LIBRARY_NAME_CONFLICT",
          conflict: {
            nameTaken,
            handleTaken,
            originalName: origWs.name,
            originalHandle: origWs.id,
            suggestedName,
            suggestedHandle,
          },
        });
      }

      const preSnapshotId = this.#insertHistory(
        Number(currentRev),
        new Date().toISOString(),
        JSON.stringify(curDoc),
        `Before restoring library · ${targetName}`,
        "full",
        null,
      );

      const existingGids = new Set(curDoc.groups.map((g) => g.id));
      const usedTabIds = new Set(curDoc.tabs.map((t) => t.libraryId));
      let nextGid = 1;
      for (const gid of existingGids) {
        if (gid >= nextGid) nextGid = gid + 1;
      }
      for (const tab of curDoc.tabs) {
        if (tab.groupId >= nextGid) nextGid = tab.groupId + 1;
      }

      const groupRemap = new Map();
      const mergedGroups = [...curDoc.groups];
      for (const group of data.groups) {
        let newGid = group.id;
        if (existingGids.has(newGid)) {
          while (existingGids.has(nextGid)) nextGid += 1;
          newGid = nextGid;
          nextGid += 1;
        }
        existingGids.add(newGid);
        groupRemap.set(group.id, newGid);
        mergedGroups.push({ ...group, id: newGid });
      }

      const mergedTabs = [...curDoc.tabs];
      for (const tab of data.tabs) {
        const libraryId = tab.libraryId && !usedTabIds.has(tab.libraryId)
          ? tab.libraryId
          : randomUUID();
        usedTabIds.add(libraryId);
        const groupId = tab.groupId === -1
          ? -1
          : (groupRemap.get(tab.groupId) ?? -1);
        mergedTabs.push({
          ...tab,
          libraryId,
          workspaceId: targetHandle,
          groupId,
        });
      }

      const nextDoc = {
        ...curDoc,
        workspaces: [
          ...curDoc.workspaces,
          { ...origWs, id: targetHandle, name: targetName, archived: false },
        ],
        groups: mergedGroups,
        tabs: mergedTabs,
      };
      validate(nextDoc);
      this.#writeTables(nextDoc);
      this.db.exec("COMMIT");
      return {
        ...this.read(),
        snapshotId: preSnapshotId,
        restoredWorkspace: { id: targetHandle, name: targetName },
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  deleteSnapshot(id) {
    const res = this.db.prepare("DELETE FROM history WHERE id = ?").run(id);
    if (!res.changes) throw new NotFoundError(`No history entry ${id}.`);
  }

  stagePlan(workspaceId, summary, plan) {
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const planJson = JSON.stringify(plan);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        `INSERT INTO staged_plans (id, workspace_id, created_at, summary, plan_json)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(id, workspaceId, createdAt, summary, planJson);
      this.db.exec(
        `DELETE FROM staged_plans WHERE rowid NOT IN
         (SELECT rowid FROM staged_plans ORDER BY created_at DESC, rowid DESC LIMIT 20)`,
      );
      this.db.exec("COMMIT");
      return { id, workspaceId, createdAt, summary, plan };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listStagedPlans(workspaceId = null) {
    const stmt = this.db.prepare(
      `SELECT id, workspace_id AS workspaceId, created_at AS createdAt, summary,
              COALESCE(json_array_length(plan_json, '$.updates'), 0) AS updatesCount,
              COALESCE(json_array_length(plan_json, '$.removals'), 0) AS removalsCount
       FROM staged_plans
       WHERE (? IS NULL OR workspace_id = ?)
       ORDER BY created_at DESC, rowid DESC
       LIMIT 20`,
    );
    return stmt.all(workspaceId, workspaceId).map((row) => ({ ...row }));
  }

  getStagedPlan(id) {
    const row = this.db.prepare(
      `SELECT id, workspace_id AS workspaceId, created_at AS createdAt, summary, plan_json AS planJson
       FROM staged_plans WHERE id = ?`,
    ).get(id);
    if (!row) throw new NotFoundError(`No staged plan ${id}.`);
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      createdAt: row.createdAt,
      summary: row.summary,
      plan: JSON.parse(row.planJson),
    };
  }

  deleteStagedPlan(id) {
    const res = this.db.prepare("DELETE FROM staged_plans WHERE id = ?").run(
      id,
    );
    if (!res.changes) throw new NotFoundError(`No staged plan ${id}.`);
  }
}

function respond(
  status,
  body,
  contentType = "application/json",
  extraHeaders = {},
) {
  return new Response(
    contentType === "application/json" ? JSON.stringify(body) : body,
    {
      status,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self'; style-src 'self'; " +
          "img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; " +
          "frame-ancestors 'none'; form-action 'self'",
        ...extraHeaders,
      },
    },
  );
}

function tokenMatches(received, expected) {
  const left = encoder.encode(received || "");
  const right = encoder.encode(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function parseHistoryId(raw) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new ValidationError("Invalid snapshot ID.");
  }
  return num;
}

function findWorkspaceByHandle(data, handle) {
  const target = handle.toLowerCase();
  const ws = data.workspaces.find((w) => w.id.toLowerCase() === target);
  if (!ws) throw new NotFoundError(`Workspace '${handle}' not found.`);
  return ws;
}

function workspaceGroups(data, tabs) {
  const groupIds = new Set(
    tabs.map((t) => t.groupId).filter((id) => id !== -1),
  );
  return data.groups.filter((g) => groupIds.has(g.id));
}

function attachmentJson(filename, payload) {
  return respond(
    200,
    `${JSON.stringify(payload, null, 2)}\n`,
    "application/json; charset=utf-8",
    { "Content-Disposition": `attachment; filename="${filename}"` },
  );
}

async function handleRequest(request, library, port, configPath = null) {
  const host = request.headers.get("Host");
  const origin = request.headers.get("Origin");
  if (
    ![`127.0.0.1:${port}`, `localhost:${port}`].includes(host) ||
    (origin && origin !== `http://${host}`)
  ) {
    return respond(403, { error: "This app is available on loopback only." });
  }
  const url = new URL(request.url);
  const path = url.pathname;
  try {
    if (request.method === "GET" && path === "/api/health") {
      return respond(200, {
        ok: true,
        version: "deno-dev",
        uptimeSeconds: Math.floor((Date.now() - STARTED_AT) / 1000),
      });
    }
    if (request.method === "GET" && path === "/api/library") {
      return respond(200, await library.read());
    }
    if (request.method === "PUT" && path === "/api/library") {
      requireToken(request, library);
      const body = await readJsonObject(
        request,
        "The request needs data and a version.",
      );
      if (typeof body.version !== "string" || body.data === undefined) {
        throw new ValidationError("The request needs data and a version.");
      }
      if (
        body.skipSnapshot !== undefined &&
        body.skipSnapshot !== null &&
        typeof body.skipSnapshot !== "boolean"
      ) {
        throw new ValidationError("skipSnapshot must be a boolean.");
      }
      return respond(
        200,
        await library.save(body.data, body.version, {
          label: body.snapshotLabel ?? null,
          recordSnapshot: body.skipSnapshot !== true,
        }),
      );
    }
    if (request.method === "GET" && path === "/api/icons") {
      return respond(200, { icons: library.siteIcons() });
    }
    if (request.method === "PUT" && path === "/api/icons") {
      requireToken(request, library);
      const body = await readJsonObject(
        request,
        "The request needs an icons object.",
      );
      if (body.icons === undefined) {
        throw new ValidationError("The request needs an icons object.");
      }
      return respond(200, {
        saved: library.saveSiteIcons(validateSiteIcons(body.icons)),
      });
    }
    if (request.method === "GET" && path === "/api/history") {
      const rawLimit = Number(url.searchParams.get("limit"));
      const limit = Number.isInteger(rawLimit) && rawLimit > 0
        ? Math.min(rawLimit, 100)
        : 100;
      return respond(200, { entries: library.history(limit) });
    }
    if (request.method === "POST" && path === "/api/history") {
      requireToken(request, library);
      const body = await readJsonObject(request, "", {
        allowEmpty: true,
        maxBytes: 4096,
        tooLargeError: "Snapshot request body is too large.",
      });
      const entry = library.createSnapshot(body?.label ?? null);
      return respond(201, { entry, entries: library.history(100) });
    }
    const exportMatch = path.match(/^\/api\/history\/([^/]+)\/export$/);
    if (request.method === "GET" && exportMatch) {
      const id = parseHistoryId(exportMatch[1]);
      const { entry, data } = library.getSnapshotDocument(id);
      const filename = entry.kind === "library-archive"
        ? `tablibrary-archive-${entry.workspace?.id || "library"}-${id}.json`
        : `tablibrary-snapshot-${id}.json`;
      return attachmentJson(filename, data);
    }
    const restoreMatch = path.match(/^\/api\/history\/([^/]+)\/restore$/);
    if (request.method === "POST" && restoreMatch) {
      requireToken(request, library);
      const id = parseHistoryId(restoreMatch[1]);
      const body = await readJsonObject(request, "", {
        allowEmpty: true,
        maxBytes: 4096,
        tooLargeError: "Restore request body is too large.",
      });
      if (
        body?.name !== undefined && body?.name !== null &&
        typeof body.name !== "string"
      ) {
        throw new ValidationError("Library name must be text.");
      }
      if (
        body?.handle !== undefined && body?.handle !== null &&
        typeof body.handle !== "string"
      ) {
        throw new ValidationError("Library handle must be text.");
      }
      return respond(
        200,
        library.restore(id, {
          name: body?.name ?? null,
          handle: body?.handle ?? null,
        }),
      );
    }
    const archiveWsMatch = path.match(/^\/api\/ws\/([^/]+)\/archive$/);
    if (request.method === "POST" && archiveWsMatch) {
      requireToken(request, library);
      const handle = decodeSegment(archiveWsMatch[1]);
      const body = await readJsonObject(request, "", {
        allowEmpty: true,
        maxBytes: 4096,
        tooLargeError: "Archive request body is too large.",
      });
      const version = parseOptionalVersion(body?.version);
      return respond(200, library.archiveWorkspace(handle, version));
    }
    const itemMatch = path.match(/^\/api\/history\/([^/]+)$/);
    if (request.method === "DELETE" && itemMatch) {
      requireToken(request, library);
      const id = parseHistoryId(itemMatch[1]);
      library.deleteSnapshot(id);
      return respond(200, { ok: true });
    }
    if (request.method === "GET" && path === "/api/browsers") {
      return respond(200, await buildBrowsersPayload(configPath));
    }
    if (request.method === "PUT" && path === "/api/browser-profiles") {
      requireToken(request, library);
      if (!configPath) {
        return respond(500, { error: "Configuration path is unavailable." });
      }
      const body = await readJsonObject(
        request,
        "Browser profile configuration JSON is required.",
      );
      const browserId = typeof body.browserId === "string"
        ? body.browserId.trim()
        : "";
      if (!browserId) {
        throw new ValidationError("browserId is required.");
      }
      if (!Array.isArray(body.profiles)) {
        throw new ValidationError("profiles must be an array.");
      }
      await saveConfiguredBrowserProfiles(configPath, browserId, body.profiles);
      return respond(200, await buildBrowsersPayload(configPath));
    }
    if (request.method === "POST" && path === "/api/open") {
      requireToken(request, library);
      const body = await readJsonObject(
        request,
        "Open request JSON is required.",
      );
      if (
        body.newWindow !== undefined &&
        body.newWindow !== null &&
        typeof body.newWindow !== "boolean"
      ) {
        throw new ValidationError("newWindow must be a boolean.");
      }
      const newWindow = body.newWindow === true;
      const openTarget = parseOpenTarget(body.target);
      if (
        !Array.isArray(body.urls) || !body.urls.length || body.urls.length > 50
      ) {
        throw new ValidationError("Provide 1 to 50 URLs to open.");
      }
      const validated = [];
      const seen = new Set();
      for (const raw of body.urls) {
        if (typeof raw !== "string" || !raw.trim()) {
          throw new ValidationError("Every URL must be a non-empty string.");
        }
        let parsed;
        try {
          parsed = new URL(raw.trim());
        } catch {
          throw new ValidationError(
            "Only valid http and https URLs can be opened.",
          );
        }
        if (
          !["http:", "https:"].includes(parsed.protocol) || !parsed.hostname
        ) {
          throw new ValidationError("Only http and https URLs can be opened.");
        }
        const normalized = parsed.toString();
        if (!seen.has(normalized)) {
          seen.add(normalized);
          validated.push(normalized);
        }
      }
      const result = await launchUrlsWithTarget(
        validated,
        newWindow,
        openTarget,
        configPath,
      );
      if (result.error) {
        return respond(result.status || 500, { error: result.error });
      }
      return respond(200, {
        ok: true,
        opened: validated.length,
        newWindow: result.openedInNewWindow,
      });
    }
    if (request.method === "GET" && path === "/api/staged-plans") {
      const ws = url.searchParams.get("workspace") || null;
      return respond(200, { plans: library.listStagedPlans(ws) });
    }
    const stagedMatch = path.match(/^\/api\/staged-plans\/([^/]+)$/);
    if (stagedMatch) {
      const planId = decodeSegment(stagedMatch[1]);
      if (request.method === "GET") {
        return respond(200, { plan: library.getStagedPlan(planId) });
      }
      if (request.method === "DELETE") {
        requireToken(request, library);
        library.deleteStagedPlan(planId);
        return respond(200, { ok: true });
      }
    }
    if (request.method === "GET" && path === "/api/ws") {
      const state = library.read();
      const workspaces = state.data.workspaces.map((ws) => {
        const wsTabs = state.data.tabs.filter((t) => t.workspaceId === ws.id);
        const categories = [...new Set(wsTabs.map((t) => t.category))].sort();
        return {
          id: ws.id,
          name: ws.name,
          ...(typeof ws.color === "number" ? { color: ws.color } : {}),
          archived: Boolean(ws.archived),
          pageCount: wsTabs.length,
          categories,
          url: `/ws/${ws.id}`,
        };
      });
      return respond(200, { workspaces });
    }
    const wsPlanItemMatch = path.match(/^\/api\/ws\/([^/]+)\/plans\/([^/]+)$/);
    if (wsPlanItemMatch) {
      const handle = decodeSegment(wsPlanItemMatch[1]);
      const planId = decodeSegment(wsPlanItemMatch[2]);
      if (request.method === "GET" || request.method === "DELETE") {
        if (request.method === "DELETE") requireToken(request, library);
        const ws = findWorkspaceByHandle(library.read().data, handle);
        const plan = library.getStagedPlan(planId);
        if (plan.workspaceId !== ws.id) {
          throw new NotFoundError(
            `No staged plan ${planId} in workspace '${ws.id}'.`,
          );
        }
        if (request.method === "DELETE") {
          library.deleteStagedPlan(planId);
          return respond(200, { ok: true });
        }
        return respond(200, { plan });
      }
    }
    const wsPageItemMatch = path.match(/^\/api\/ws\/([^/]+)\/pages\/([^/]+)$/);
    if (wsPageItemMatch) {
      const handle = decodeSegment(wsPageItemMatch[1]);
      const pageId = decodeSegment(wsPageItemMatch[2]);
      if (request.method === "GET") {
        const state = library.read();
        const ws = findWorkspaceByHandle(state.data, handle);
        const page = state.data.tabs.find(
          (t) => t.workspaceId === ws.id && t.libraryId === pageId,
        );
        if (!page) {
          throw new NotFoundError(
            `Page '${pageId}' not found in workspace '${ws.id}'.`,
          );
        }
        return respond(200, {
          page,
          workspaceId: ws.id,
          version: state.version,
        });
      }
      if (request.method === "PATCH") {
        requireToken(request, library);
        const body = await readJsonObject(
          request,
          "Patch JSON body is required.",
        );
        const headerVer = headerIfMatch(request);
        const bodyVer = parseOptionalVersion(body.version);
        if (
          "tags" in body && ("addTags" in body || "removeTags" in body)
        ) {
          throw new ValidationError(
            "Cannot combine tags with addTags or removeTags.",
          );
        }
        const mutableKeys = [
          "title",
          "url",
          "category",
          "tags",
          "addTags",
          "removeTags",
          "pinned",
          "workspaceId",
          "notesMarkdown",
        ];
        if (!mutableKeys.some((k) => k in body)) {
          throw new ValidationError("No updatable page fields were provided.");
        }
        let recordSnapshot = true;
        if (
          body.recordSnapshot !== undefined && body.recordSnapshot !== null
        ) {
          if (typeof body.recordSnapshot !== "boolean") {
            throw new ValidationError("recordSnapshot must be a boolean.");
          }
          recordSnapshot = body.recordSnapshot;
        }

        const state = library.read();
        verifyExpectedVersion(state.version, bodyVer, headerVer);
        const ws = findWorkspaceByHandle(state.data, handle);
        let nextWorkspaceId = null;
        if ("workspaceId" in body) {
          if (typeof body.workspaceId !== "string") {
            throw new ValidationError("workspaceId must be text.");
          }
          nextWorkspaceId =
            findWorkspaceByHandle(state.data, body.workspaceId).id;
        }

        const nextDoc = structuredClone(state.data);
        const tab = nextDoc.tabs.find(
          (t) => t.workspaceId === ws.id && t.libraryId === pageId,
        );
        if (!tab) {
          throw new NotFoundError(
            `Page '${pageId}' not found in workspace '${ws.id}'.`,
          );
        }
        if ("title" in body) {
          if (typeof body.title !== "string") {
            throw new ValidationError("title must be text.");
          }
          tab.title = body.title.trim();
        }
        if ("url" in body) {
          if (typeof body.url !== "string" || !body.url.trim()) {
            throw new ValidationError("url must be a non-empty URL string.");
          }
          tab.url = body.url.trim();
        }
        if ("category" in body) {
          if (typeof body.category !== "string") {
            throw new ValidationError("category must be text.");
          }
          tab.category = storedCategory(body.category.trim() || "Needs Review");
        }
        if ("pinned" in body) {
          if (typeof body.pinned !== "boolean") {
            throw new ValidationError("pinned must be a boolean.");
          }
          // Legacy alias: pinned:true moves the page into the Pinned category.
          if (body.pinned && !("category" in body)) {
            tab.category = PINNED_CATEGORY;
          }
        }
        delete tab.pinned;
        if (nextWorkspaceId !== null) {
          tab.workspaceId = nextWorkspaceId;
        }
        if ("tags" in body) {
          if (!Array.isArray(body.tags)) {
            throw new ValidationError("tags must be an array of strings.");
          }
          tab.tags = normalizeTagsArray(body.tags);
        } else if ("addTags" in body || "removeTags" in body) {
          let current = [...(tab.tags || [])];
          if ("removeTags" in body) {
            if (!Array.isArray(body.removeTags)) {
              throw new ValidationError(
                "removeTags must be an array of strings.",
              );
            }
            const removals = new Set(
              normalizeTagsArray(body.removeTags).map((t) => t.toLowerCase()),
            );
            current = current.filter((t) => !removals.has(t.toLowerCase()));
          }
          if ("addTags" in body) {
            if (!Array.isArray(body.addTags)) {
              throw new ValidationError("addTags must be an array of strings.");
            }
            const additions = normalizeTagsArray(body.addTags);
            const seen = new Set(current.map((t) => t.toLowerCase()));
            for (const tag of additions) {
              if (!seen.has(tag.toLowerCase())) {
                seen.add(tag.toLowerCase());
                current.push(tag);
              }
            }
          }
          if (current.length > 64) {
            throw new ValidationError("A page can have at most 64 tags.");
          }
          tab.tags = current;
        }
        if ("notesMarkdown" in body) {
          if (body.notesMarkdown === null) {
            delete tab.notesMarkdown;
            delete tab.noteUpdatedAt;
          } else {
            const note = validateNoteMarkdown(body.notesMarkdown);
            if (note === null) {
              delete tab.notesMarkdown;
              delete tab.noteUpdatedAt;
            } else {
              tab.notesMarkdown = note;
              tab.noteUpdatedAt = new Date().toISOString();
            }
          }
        }

        const noteOnly = "notesMarkdown" in body && ![
          "title",
          "url",
          "category",
          "tags",
          "addTags",
          "removeTags",
          "pinned",
          "workspaceId",
        ].some((k) => k in body);
        const saved = await library.save(nextDoc, state.version, {
          label: noteOnly
            ? "Before updating page note"
            : "Before API update page",
          recordSnapshot,
        });
        return respond(200, {
          page: tab,
          version: saved.version,
          snapshotId: saved.snapshotId,
        });
      }
      if (request.method === "DELETE") {
        requireToken(request, library);
        const headerVer = headerIfMatch(request);
        const queryVer = url.searchParams.get("version")?.trim() || null;
        const state = library.read();
        verifyExpectedVersion(state.version, queryVer, headerVer);
        const ws = findWorkspaceByHandle(state.data, handle);
        const nextDoc = structuredClone(state.data);
        const idx = nextDoc.tabs.findIndex(
          (t) => t.workspaceId === ws.id && t.libraryId === pageId,
        );
        if (idx === -1) {
          throw new NotFoundError(
            `Page '${pageId}' not found in workspace '${ws.id}'.`,
          );
        }
        const [removed] = nextDoc.tabs.splice(idx, 1);
        const saved = await library.save(nextDoc, state.version, {
          label: "Before API delete page",
        });
        return respond(200, {
          deleted: true,
          removed,
          version: saved.version,
          snapshotId: saved.snapshotId,
        });
      }
    }
    const wsSubMatch = path.match(
      /^\/api\/ws\/([^/]+)(?:\/(pages|export|plans))?$/,
    );
    if (request.method === "POST" && wsSubMatch && wsSubMatch[2] === "pages") {
      requireToken(request, library);
      const handle = decodeSegment(wsSubMatch[1]);
      const body = await readJsonObject(request, "Page JSON body is required.");
      const headerVer = headerIfMatch(request);
      const bodyVer = parseOptionalVersion(body.version);
      if (typeof body.url !== "string" || !body.url.trim()) {
        throw new ValidationError("url is required.");
      }
      const rawUrl = body.url.trim();
      let title;
      if (body.title === undefined || body.title === null) {
        title = rawUrl;
      } else if (typeof body.title === "string") {
        title = body.title.trim() || rawUrl;
      } else {
        throw new ValidationError("title must be text.");
      }
      let category;
      if (body.category === undefined || body.category === null) {
        category = "Needs Review";
      } else if (typeof body.category === "string") {
        category = body.category.trim() || "Needs Review";
      } else {
        throw new ValidationError("category must be text.");
      }
      let tags = [];
      if (body.tags !== undefined && body.tags !== null) {
        if (!Array.isArray(body.tags)) {
          throw new ValidationError("tags must be an array of strings.");
        }
        tags = normalizeTagsArray(body.tags);
      }
      if ("pinned" in body) {
        if (typeof body.pinned !== "boolean") {
          throw new ValidationError("pinned must be a boolean.");
        }
        // Legacy alias: pinned:true without a category places the page in Pinned.
        const explicitCategory = typeof body.category === "string" &&
          body.category.trim();
        if (body.pinned && !explicitCategory) category = PINNED_CATEGORY;
      }
      category = storedCategory(category);

      let notesMarkdown = null;
      if (body.notesMarkdown !== undefined && body.notesMarkdown !== null) {
        notesMarkdown = validateNoteMarkdown(body.notesMarkdown);
      }

      const state = library.read();
      verifyExpectedVersion(state.version, bodyVer, headerVer);
      const ws = findWorkspaceByHandle(state.data, handle);
      const nextDoc = structuredClone(state.data);
      const nowIso = new Date().toISOString();
      const page = {
        libraryId: randomUUID(),
        workspaceId: ws.id,
        id: null,
        windowId: null,
        index: nextDoc.tabs.length,
        groupId: -1,
        incognito: false,
        title,
        url: rawUrl,
        category,
        tags,
        savedAt: nowIso,
        ...(notesMarkdown !== null
          ? { notesMarkdown, noteUpdatedAt: nowIso }
          : {}),
      };
      nextDoc.tabs.push(page);
      const saved = await library.save(nextDoc, state.version, {
        label: "Before API add page",
      });
      return respond(201, {
        page,
        version: saved.version,
        snapshotId: saved.snapshotId,
      });
    }
    if (request.method === "GET" && wsSubMatch) {
      const handle = decodeSegment(wsSubMatch[1]);
      const sub = wsSubMatch[2] || null;
      const state = library.read();
      const ws = findWorkspaceByHandle(state.data, handle);
      const wsTabs = state.data.tabs.filter((t) => t.workspaceId === ws.id);
      if (!sub) {
        return respond(200, {
          workspace: ws,
          groups: workspaceGroups(state.data, wsTabs),
          tabs: wsTabs,
          version: state.version,
        });
      }
      if (sub === "pages") {
        const catFilter = url.searchParams.get("category") || null;
        const tagParam = url.searchParams.get("tag");
        const tagFilter = tagParam
          ? tagParam.trim().replace(/^#+/, "").toLowerCase()
          : null;
        const pinnedParam = url.searchParams.get("pinned");
        const pinnedFilter = pinnedParam === "true" || pinnedParam === "1"
          ? true
          : pinnedParam === "false" || pinnedParam === "0"
          ? false
          : null;
        const rawQuery = url.searchParams.get("q") || "";
        const preFiltered = wsTabs.filter((tab) => {
          if (catFilter && tab.category !== catFilter) return false;
          if (
            tagFilter &&
            !(tab.tags || []).some((t) => t.toLowerCase() === tagFilter)
          ) {
            return false;
          }
          if (pinnedFilter !== null && isPinnedTab(tab) !== pinnedFilter) {
            return false;
          }
          return true;
        });
        const dupes = new Map();
        for (const t of wsTabs) {
          if (t.url) dupes.set(t.url, (dupes.get(t.url) || 0) + 1);
        }
        const pages = filterAndRankTabs(preFiltered, rawQuery, { dupes })
          .map((entry) => entry.tab);
        return respond(200, { workspaceId: ws.id, total: pages.length, pages });
      }
      if (sub === "export") {
        const safeName = ws.id.replace(/[^a-zA-Z0-9_-]/g, "") || "workspace";
        const payload = {
          ...state.data,
          workspaces: [ws],
          groups: workspaceGroups(state.data, wsTabs),
          tabs: wsTabs,
        };
        return attachmentJson(`${safeName}-tabs.json`, payload);
      }
      if (sub === "plans") {
        return respond(200, { plans: library.listStagedPlans(ws.id) });
      }
    }
    const staticFiles = new Map([
      ["/", ["index.html", "text/html; charset=utf-8"]],
      ["/index.html", ["index.html", "text/html; charset=utf-8"]],
      ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
      ["/query.js", ["query.js", "text/javascript; charset=utf-8"]],
      ["/notes.js", ["notes.js", "text/javascript; charset=utf-8"]],
      ["/organizer.js", ["organizer.js", "text/javascript; charset=utf-8"]],
      [
        "/page-signals.js",
        ["page-signals.js", "text/javascript; charset=utf-8"],
      ],
      [
        "/open-targets.js",
        ["open-targets.js", "text/javascript; charset=utf-8"],
      ],
      ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
      [
        "/manifest.webmanifest",
        ["manifest.webmanifest", "application/manifest+json; charset=utf-8"],
      ],
      ["/icon.svg", ["icon.svg", "image/svg+xml; charset=utf-8"]],
    ]);
    if (request.method === "GET" && staticFiles.has(path)) {
      const [filename, mime] = staticFiles.get(path);
      return respond(200, await readFile(join(ROOT, filename)), mime);
    }
    if (
      request.method === "GET" && (
        /^\/history\/?$/.test(path) ||
        /^\/ws\/[^/]+(?:\/(?:pinned|review|duplicates|organize|category\/[^/]+|plans\/[^/]+)?)?\/?$/
          .test(
            path,
          )
      )
    ) {
      return respond(
        200,
        await readFile(join(ROOT, "index.html")),
        "text/html; charset=utf-8",
      );
    }
    return respond(404, { error: "Not found." });
  } catch (error) {
    if (error instanceof ForbiddenError) {
      return respond(403, { error: error.message });
    }
    if (error instanceof PayloadTooLargeError) {
      return respond(413, { error: error.message });
    }
    if (error instanceof ConflictError) {
      return respond(
        409,
        error.details
          ? { error: error.message, ...error.details }
          : { error: error.message },
      );
    }
    if (error instanceof ValidationError) {
      return respond(400, { error: error.message });
    }
    if (error instanceof NotFoundError) {
      return respond(404, { error: error.message });
    }
    console.error("Library request failed:", error);
    return respond(500, {
      error: "Unable to access the library database. Check the server log.",
    });
  }
}

export function createServer(
  library,
  { port = 8765, onListen, configPath = null } = {},
) {
  let actualPort = port;
  const resolvedConfigPath = configPath ||
    (library?.path ? join(dirname(library.path), "config.json") : null);
  return Deno.serve(
    {
      hostname: "127.0.0.1",
      port,
      onListen(address) {
        actualPort = address.port;
        onListen?.(address);
      },
    },
    (request) =>
      handleRequest(request, library, actualPort, resolvedConfigPath),
  );
}

const USAGE = `Usage: ./apps/tablibrary/start.sh [options]

  --db PATH        SQLite library (default: tablibrary.db in the repo root)
  --seed PATH      Seed a new database from a JSON export (ignored if the DB
                   already exists). A new database automatically seeds from
                   seed/chrome-tabs-categorized.json or seed/chrome-tabs.json
                   when present, and starts empty otherwise.
  --import PATH    Replace the library with a JSON export (previous contents
                   are kept in history).
  --port PORT      HTTP port (default: 8765)
  --history        List saved history entries and exit
  --restore ID     Restore a history entry and exit`;

async function main(args) {
  const repoRoot = join(ROOT, "..", "..");
  let dbPath = join(repoRoot, "tablibrary.db");
  let seedPath;
  let importPath;
  let port = 8765;
  let command = "serve";
  let restoreId;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--help" || args[i] === "-h") return console.log(USAGE);
    if (args[i] === "--db" && args[i + 1]) dbPath = args[++i];
    else if (args[i] === "--seed" && args[i + 1]) seedPath = args[++i];
    else if (args[i] === "--import" && args[i + 1]) importPath = args[++i];
    else if (args[i] === "--port" && args[i + 1]) port = Number(args[++i]);
    else if (args[i] === "--history") command = "history";
    else if (args[i] === "--restore" && args[i + 1]) {
      command = "restore";
      restoreId = Number(args[++i]);
    } else throw new Error(`Unknown or incomplete argument: ${args[i]}`);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("Port must be an integer between 0 and 65535.");
  }
  const defaultSeeds = [
    join(repoRoot, "seed", "chrome-tabs-categorized.json"),
    join(repoRoot, "seed", "chrome-tabs.json"),
  ];
  const imported = importPath
    ? await readJsonLibrary(importPath, { defaultCategory: "Needs Review" })
    : undefined;
  const library = await Library.open(dbPath, {
    replaceWith: imported,
    async seed() {
      if (imported) return imported;
      if (seedPath) {
        const data = await readJsonLibrary(seedPath, {
          defaultCategory: "Needs Review",
        });
        console.log(`Seeded the new database from ${seedPath}`);
        return data;
      }
      const seeded = await loadSeedLibrary(defaultSeeds);
      if (!seeded) return undefined;
      console.log(`Seeded the new database from ${seeded.path}`);
      return seeded.data;
    },
  });
  if (importPath) console.log(`Imported ${importPath}`);
  if (command === "history") {
    console.table(library.history());
    return library.close();
  }
  if (command === "restore") {
    if (!Number.isInteger(restoreId)) throw new Error("--restore needs an ID.");
    const { data } = library.restore(restoreId);
    console.log(`Restored entry ${restoreId}: ${data.tabs.length} pages.`);
    return library.close();
  }
  const server = createServer(library, {
    port,
    onListen({ port }) {
      console.log(`TabLibrary: http://localhost:${port}`);
      console.log(`Database: ${library.path}`);
    },
  });
  const stop = () =>
    server.shutdown().catch((error) =>
      console.error("Shutdown failed:", error)
    );
  Deno.addSignalListener("SIGINT", stop);
  Deno.addSignalListener("SIGTERM", stop);
  try {
    await server.finished;
  } finally {
    Deno.removeSignalListener("SIGINT", stop);
    Deno.removeSignalListener("SIGTERM", stop);
    library.close();
  }
}

const SUPPORTED_BROWSERS = [
  {
    id: "chrome",
    name: "Google Chrome",
    appBundle: "Google Chrome.app",
    userDataRel: "Google/Chrome",
    hasEdgeWorkspaces: false,
  },
  {
    id: "edge",
    name: "Microsoft Edge",
    appBundle: "Microsoft Edge.app",
    userDataRel: "Microsoft Edge",
    hasEdgeWorkspaces: true,
  },
  {
    id: "safari",
    name: "Safari",
    appBundle: "Safari.app",
    userDataRel: null,
    hasEdgeWorkspaces: false,
  },
];

function isSafeBrowserId(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    !value.startsWith("-") &&
    !value.includes("..") &&
    !value.includes("/") &&
    !value.includes("\\") &&
    // deno-lint-ignore no-control-regex
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

async function pathExists(p) {
  try {
    await Deno.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function parseEdgeWorkspaces(profileDir) {
  try {
    const raw = await readFile(
      join(profileDir, "Workspaces", "WorkspacesCache"),
      "utf8",
    );
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.workspaces)) return [];
    const seen = new Set();
    const out = [];
    for (const entry of parsed.workspaces) {
      if (!entry || typeof entry !== "object") continue;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      if (!isSafeBrowserId(id) || /\s/.test(id) || seen.has(id)) continue;
      seen.add(id);
      const rawName = typeof entry.name === "string"
        ? entry.name.trim()
        : typeof entry.title === "string"
        ? entry.title.trim()
        : "";
      const countVal = Number.isInteger(entry.count)
        ? entry.count
        : Number.isInteger(entry.tabCount)
        ? entry.tabCount
        : null;
      out.push({
        id,
        name: rawName || id,
        ...(countVal !== null && countVal >= 0 ? { count: countVal } : {}),
      });
    }
    return out.sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
      a.name.localeCompare(b.name)
    );
  } catch {
    return [];
  }
}

function isPermissionDeniedError(error) {
  return (
    error instanceof Deno.errors.PermissionDenied ||
    error?.code === "EACCES" ||
    error?.code === "EPERM"
  );
}

async function parseChromiumProfiles(userDataDir, includeEdgeWorkspaces) {
  let raw;
  try {
    raw = await readFile(join(userDataDir, "Local State"), "utf8");
  } catch (error) {
    return {
      profiles: [],
      permissionDenied: isPermissionDeniedError(error),
    };
  }
  try {
    const parsed = JSON.parse(raw);
    const cache = parsed?.profile?.info_cache;
    if (!cache || typeof cache !== "object" || Array.isArray(cache)) {
      return { profiles: [], permissionDenied: false };
    }
    const profiles = [];
    for (const [dirName, meta] of Object.entries(cache)) {
      if (
        dirName === "System Profile" ||
        dirName === "Guest Profile" ||
        !isSafeBrowserId(dirName) ||
        !meta ||
        typeof meta !== "object"
      ) {
        continue;
      }
      const name = typeof meta.name === "string" && meta.name.trim()
        ? meta.name.trim()
        : dirName;
      const email = typeof meta.user_name === "string" && meta.user_name.trim()
        ? meta.user_name.trim()
        : null;
      const workspaces = includeEdgeWorkspaces
        ? await parseEdgeWorkspaces(join(userDataDir, dirName))
        : [];
      profiles.push({
        id: dirName,
        name,
        ...(email ? { email } : {}),
        ...(workspaces.length ? { workspaces } : {}),
      });
    }
    profiles.sort((a, b) => {
      if (a.id === "Default" && b.id !== "Default") return -1;
      if (b.id === "Default" && a.id !== "Default") return 1;
      return (
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
        a.id.localeCompare(b.id)
      );
    });
    return { profiles, permissionDenied: false };
  } catch {
    return { profiles: [], permissionDenied: false };
  }
}

export async function discoverBrowsersWithRoots(appDirs, appSupport) {
  const out = [];
  for (const spec of SUPPORTED_BROWSERS) {
    let appPath = null;
    for (const dir of appDirs) {
      const candidate = join(dir, spec.appBundle);
      if (await pathExists(candidate)) {
        appPath = candidate;
        break;
      }
    }
    if (!appPath) continue;
    const { profiles, permissionDenied } = spec.userDataRel
      ? await parseChromiumProfiles(
        join(appSupport, spec.userDataRel),
        spec.hasEdgeWorkspaces,
      )
      : { profiles: [], permissionDenied: false };
    out.push({
      id: spec.id,
      name: spec.name,
      profiles,
      ...(permissionDenied ? { permissionDenied: true } : {}),
      appPath,
    });
  }
  return out;
}

function sortProfilesList(profiles) {
  return profiles.sort((a, b) => {
    if (a.id === "Default" && b.id !== "Default") return -1;
    if (b.id === "Default" && a.id !== "Default") return 1;
    return (
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
      a.id.localeCompare(b.id)
    );
  });
}

function isConfigurableBrowser(browserId) {
  return browserId === "chrome" || browserId === "edge";
}

function sanitizeConfiguredProfiles(browserId, rawProfiles) {
  if (!isConfigurableBrowser(browserId)) {
    throw new ValidationError(
      `Manual profiles are only supported for 'chrome' or 'edge' (got '${browserId}').`,
    );
  }
  if (!Array.isArray(rawProfiles)) {
    throw new ValidationError("profiles must be an array.");
  }
  if (rawProfiles.length > 50) {
    throw new ValidationError(
      "At most 50 browser profiles can be configured per browser.",
    );
  }
  const seenIds = new Set();
  const out = [];
  for (const entry of rawProfiles) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ValidationError("Each profile must be an object.");
    }
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (
      !id ||
      id === "System Profile" ||
      id === "Guest Profile" ||
      !isSafeBrowserId(id)
    ) {
      throw new ValidationError(`Invalid profile directory ID '${id}'.`);
    }
    if (seenIds.has(id)) {
      throw new ValidationError(`Duplicate profile directory ID '${id}'.`);
    }
    seenIds.add(id);

    const rawName = typeof entry.name === "string" ? entry.name.trim() : "";
    if ([...rawName].length > 120) {
      throw new ValidationError(
        `Profile name for '${id}' exceeds 120 characters.`,
      );
    }
    const name = rawName || id;
    const rawEmail = typeof entry.email === "string" ? entry.email.trim() : "";
    if ([...rawEmail].length > 160) {
      throw new ValidationError(
        `Email for profile '${id}' exceeds 160 characters.`,
      );
    }
    const email = rawEmail || null;

    const workspaces = [];
    if (browserId === "edge") {
      const rawWs = Array.isArray(entry.workspaces) ? entry.workspaces : [];
      if (rawWs.length > 50) {
        throw new ValidationError(
          `Profile '${id}' exceeds 50 configured Edge workspaces.`,
        );
      }
      const wsSeen = new Set();
      for (const ws of rawWs) {
        if (!ws || typeof ws !== "object" || Array.isArray(ws)) {
          throw new ValidationError("Each Edge workspace must be an object.");
        }
        const wsId = typeof ws.id === "string" ? ws.id.trim() : "";
        if (!isSafeBrowserId(wsId) || /\s/.test(wsId)) {
          throw new ValidationError(`Invalid Edge workspace ID '${wsId}'.`);
        }
        if (wsSeen.has(wsId)) {
          throw new ValidationError(`Duplicate Edge workspace ID '${wsId}'.`);
        }
        wsSeen.add(wsId);
        const wsName = typeof ws.name === "string" && ws.name.trim()
          ? [...ws.name.trim()].slice(0, 120).join("")
          : wsId;
        workspaces.push({
          id: wsId,
          name: wsName,
          ...(Number.isInteger(ws.count) && ws.count >= 0
            ? { count: ws.count }
            : {}),
        });
      }
      workspaces.sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
        a.name.localeCompare(b.name)
      );
    } else if (Array.isArray(entry.workspaces) && entry.workspaces.length) {
      throw new ValidationError(
        "Workspaces are only supported for Microsoft Edge profiles.",
      );
    }

    out.push({
      id,
      name,
      ...(email ? { email } : {}),
      ...(workspaces.length ? { workspaces } : {}),
    });
  }
  return sortProfilesList(out);
}

function parseTolerantConfiguredMap(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) {
    return out;
  }
  for (const [browserId, arr] of Object.entries(rawMap)) {
    if (!isConfigurableBrowser(browserId) || !Array.isArray(arr)) continue;
    const seen = new Set();
    const profiles = [];
    for (const entry of arr) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      if (
        !id ||
        id === "System Profile" ||
        id === "Guest Profile" ||
        !isSafeBrowserId(id) ||
        seen.has(id)
      ) {
        continue;
      }
      seen.add(id);
      const rawName = typeof entry.name === "string" ? entry.name.trim() : "";
      const name = rawName ? [...rawName].slice(0, 120).join("") : id;
      const rawEmail = typeof entry.email === "string"
        ? entry.email.trim()
        : "";
      const email = rawEmail ? [...rawEmail].slice(0, 160).join("") : null;
      const workspaces = [];
      if (browserId === "edge" && Array.isArray(entry.workspaces)) {
        const wsSeen = new Set();
        for (const ws of entry.workspaces) {
          if (!ws || typeof ws !== "object" || Array.isArray(ws)) continue;
          const wsId = typeof ws.id === "string" ? ws.id.trim() : "";
          if (!isSafeBrowserId(wsId) || /\s/.test(wsId) || wsSeen.has(wsId)) {
            continue;
          }
          wsSeen.add(wsId);
          const wsName = typeof ws.name === "string" && ws.name.trim()
            ? [...ws.name.trim()].slice(0, 120).join("")
            : wsId;
          workspaces.push({
            id: wsId,
            name: wsName,
            ...(Number.isInteger(ws.count) && ws.count >= 0
              ? { count: ws.count }
              : {}),
          });
        }
        workspaces.sort((a, b) =>
          a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
          a.name.localeCompare(b.name)
        );
      }
      profiles.push({
        id,
        name,
        ...(email ? { email } : {}),
        ...(workspaces.length ? { workspaces } : {}),
      });
    }
    if (profiles.length) {
      out[browserId] = sortProfilesList(profiles);
    }
  }
  return out;
}

async function loadConfiguredBrowserProfiles(configPath) {
  if (!configPath) return {};
  try {
    const raw = await Deno.readTextFile(configPath);
    const parsed = JSON.parse(raw);
    return parseTolerantConfiguredMap(parsed?.browserProfiles);
  } catch {
    return {};
  }
}

async function saveConfiguredBrowserProfiles(
  configPath,
  browserId,
  rawProfiles,
) {
  const sanitized = sanitizeConfiguredProfiles(browserId, rawProfiles);
  let rootObj = {};
  try {
    const raw = await Deno.readTextFile(configPath);
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      rootObj = parsed;
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      // Ignore unreadable/corrupt non-ENOENT parse fallback? Wait: preserve ENOENT/JSON parse only.
      if (error instanceof SyntaxError) {
        rootObj = {};
      } else {
        throw error;
      }
    }
  }

  const map = parseTolerantConfiguredMap(rootObj.browserProfiles);
  if (sanitized.length) {
    map[browserId] = sanitized;
  } else {
    delete map[browserId];
  }
  if (Object.keys(map).length) {
    rootObj.browserProfiles = map;
  } else {
    delete rootObj.browserProfiles;
  }

  const parent = dirname(configPath);
  if (parent) {
    await Deno.mkdir(parent, { recursive: true });
  }
  const tmpPath = `${configPath}.tmp.${Deno.pid}.${Date.now()}`;
  await Deno.writeTextFile(
    tmpPath,
    `${JSON.stringify(rootObj, null, 2)}\n`,
  );
  if (Deno.build.os !== "windows") {
    await Deno.chmod(tmpPath, 0o600).catch(() => {});
  }
  await Deno.rename(tmpPath, configPath);
  if (Deno.build.os !== "windows") {
    await Deno.chmod(configPath, 0o600).catch(() => {});
  }
  return map;
}

export function mergeConfiguredProfiles(browsers, configured) {
  for (const browser of browsers) {
    if (browser.id === "safari") continue;
    const extra = configured?.[browser.id];
    if (!Array.isArray(extra) || !extra.length) continue;
    for (const item of extra) {
      const existing = browser.profiles.find((p) => p.id === item.id);
      if (existing) {
        if (
          browser.id === "edge" && Array.isArray(item.workspaces) &&
          item.workspaces.length
        ) {
          existing.workspaces ||= [];
          for (const ws of item.workspaces) {
            if (!existing.workspaces.some((w) => w.id === ws.id)) {
              existing.workspaces.push({ ...ws });
            }
          }
          existing.workspaces.sort((a, b) =>
            a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
            a.name.localeCompare(b.name)
          );
        }
      } else {
        browser.profiles.push({
          ...item,
          ...(item.workspaces
            ? { workspaces: item.workspaces.map((w) => ({ ...w })) }
            : {}),
        });
      }
    }
    if (browser.profiles.length) {
      sortProfilesList(browser.profiles);
      delete browser.permissionDenied;
    }
  }
  return browsers;
}

async function discoverBrowsersInternal(configPath = null) {
  if (Deno.build.os !== "darwin") return [];
  const home = Deno.env.get("HOME") || "";
  const appDirs = ["/Applications"];
  if (home) appDirs.push(join(home, "Applications"));
  const appSupport = home ? join(home, "Library", "Application Support") : "";
  const list = await discoverBrowsersWithRoots(appDirs, appSupport);
  if (configPath) {
    const configured = await loadConfiguredBrowserProfiles(configPath);
    mergeConfiguredProfiles(list, configured);
  }
  return list;
}

async function buildBrowsersPayload(configPath = null) {
  const configuredProfiles = await loadConfiguredBrowserProfiles(configPath);
  const raw = await discoverBrowsersInternal();
  mergeConfiguredProfiles(raw, configuredProfiles);
  const browsers = raw.map(({ id, name, profiles, permissionDenied }) => ({
    id,
    name,
    profiles,
    ...(permissionDenied ? { permissionDenied: true } : {}),
  }));
  const anyDenied = browsers.some((b) => b.permissionDenied);
  return {
    browsers,
    configuredProfiles,
    ...(configPath ? { configPath } : {}),
    ...(anyDenied ? { serviceExecutable: Deno.execPath() } : {}),
  };
}

export function parseOpenTarget(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("target must be an object.");
  }
  const browserId = typeof raw.browserId === "string"
    ? raw.browserId.trim()
    : "";
  if (!browserId) {
    throw new ValidationError("target.browserId must be a non-empty string.");
  }
  if (!SUPPORTED_BROWSERS.some((spec) => spec.id === browserId)) {
    throw new ValidationError(`Unsupported browser '${browserId}'.`);
  }
  let profileId = null;
  if (raw.profileId !== undefined && raw.profileId !== null) {
    if (typeof raw.profileId !== "string") {
      throw new ValidationError("target.profileId must be a string.");
    }
    const trimmed = raw.profileId.trim();
    if (trimmed) {
      if (!isSafeBrowserId(trimmed)) {
        throw new ValidationError(
          "target.profileId contains invalid characters.",
        );
      }
      if (browserId === "safari") {
        throw new ValidationError(
          "Safari does not support opening into a specific profile.",
        );
      }
      profileId = trimmed;
    }
  }
  let workspaceId = null;
  if (raw.workspaceId !== undefined && raw.workspaceId !== null) {
    if (typeof raw.workspaceId !== "string") {
      throw new ValidationError("target.workspaceId must be a string.");
    }
    const trimmed = raw.workspaceId.trim();
    if (trimmed) {
      if (!isSafeBrowserId(trimmed) || /\s/.test(trimmed)) {
        throw new ValidationError(
          "target.workspaceId contains invalid characters.",
        );
      }
      if (browserId !== "edge") {
        throw new ValidationError(
          "Workspaces are only supported for Microsoft Edge.",
        );
      }
      workspaceId = trimmed;
    }
  }
  return { browserId, profileId, workspaceId };
}

export function resolveOpenPlan(target, discovered) {
  const browser = discovered.find((b) => b.id === target.browserId);
  if (!browser) {
    throw new ValidationError(
      `Browser '${target.browserId}' is not installed or unavailable.`,
    );
  }
  if (browser.id === "safari") {
    return { kind: "safari", appPath: browser.appPath };
  }
  let resolvedProfile = null;
  if (target.profileId) {
    if (!browser.profiles.length) {
      if (target.profileId !== "Default") {
        throw new ValidationError(
          `Unknown profile '${target.profileId}' for ${browser.name}.`,
        );
      }
    } else if (!browser.profiles.some((p) => p.id === target.profileId)) {
      throw new ValidationError(
        `Unknown profile '${target.profileId}' for ${browser.name}.`,
      );
    }
    resolvedProfile = target.profileId;
  }
  if (target.workspaceId) {
    const profileId = resolvedProfile || "Default";
    const profile = browser.profiles.find((p) => p.id === profileId);
    if (!profile) {
      throw new ValidationError(`Unknown Edge profile '${profileId}'.`);
    }
    if (!profile.workspaces?.some((w) => w.id === target.workspaceId)) {
      throw new ValidationError(
        `Unknown Edge workspace '${target.workspaceId}' in profile '${profile.name}'.`,
      );
    }
    return {
      kind: "edgeWorkspace",
      appPath: browser.appPath,
      profileId,
      workspaceId: target.workspaceId,
    };
  }
  return {
    kind: "chromium",
    appPath: browser.appPath,
    profileId: resolvedProfile,
  };
}

async function launchDefaultBrowser(urls, newWindow) {
  let openedInNewWindow = false;
  if (Deno.build.os === "darwin") {
    if (newWindow) {
      try {
        const probe = await new Deno.Command("osascript", {
          args: [
            "-l",
            "JavaScript",
            "-e",
            "ObjC.import('AppKit'); const u = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString('https://example.com')); u ? ObjC.unwrap(u.path) : '';",
          ],
        }).output();
        const appPath = probe.success
          ? new TextDecoder().decode(probe.stdout).trim()
          : "";
        const base = appPath.split("/").pop()?.toLowerCase() || "";
        const supportsNewWin = [
          "google chrome.app",
          "brave browser.app",
          "microsoft edge.app",
          "chromium.app",
          "vivaldi.app",
          "firefox.app",
          "firefox developer edition.app",
          "zen.app",
          "zen browser.app",
        ].includes(base);
        if (appPath && supportsNewWin) {
          const res = await new Deno.Command("open", {
            args: ["-na", appPath, "--args", "--new-window", ...urls],
          }).output();
          if (res.success) openedInNewWindow = true;
        }
      } catch {
        // Fall through to standard macOS open
      }
    }
    if (!openedInNewWindow) {
      const res = await new Deno.Command("open", { args: urls }).output();
      if (!res.success) {
        return { status: 500, error: "macOS open exited with an error." };
      }
    }
    return { openedInNewWindow };
  }
  if (Deno.build.os === "linux") {
    for (const targetUrl of urls) {
      const res = await new Deno.Command("xdg-open", {
        args: [targetUrl],
      }).output();
      if (!res.success) {
        return { status: 500, error: "xdg-open exited with an error." };
      }
    }
    return { openedInNewWindow: false };
  }
  return {
    status: 501,
    error: "Automatic browser opening is not supported on this OS.",
  };
}

async function launchUrlsWithTarget(
  urls,
  newWindow,
  openTarget,
  configPath = null,
) {
  if (!openTarget) {
    return await launchDefaultBrowser(urls, newWindow);
  }
  if (Deno.build.os !== "darwin") {
    return {
      status: 501,
      error:
        "Targeted browser, profile, and workspace launching is currently only supported on macOS.",
    };
  }
  const discovered = await discoverBrowsersInternal(configPath);
  const plan = resolveOpenPlan(openTarget, discovered);
  if (plan.kind === "safari") {
    const res = await new Deno.Command("open", {
      args: ["-a", plan.appPath, ...urls],
    }).output();
    if (!res.success) {
      return { status: 500, error: "Failed to open URLs in Safari." };
    }
    return { openedInNewWindow: false };
  }
  if (plan.kind === "chromium") {
    const args = [];
    let openedNewWin = false;
    if (plan.profileId || newWindow) {
      args.push("-na", plan.appPath, "--args");
      if (plan.profileId) args.push(`--profile-directory=${plan.profileId}`);
      if (newWindow) {
        args.push("--new-window");
        openedNewWin = true;
      }
    } else {
      args.push("-a", plan.appPath);
    }
    const res = await new Deno.Command("open", {
      args: [...args, ...urls],
    }).output();
    if (!res.success) {
      return { status: 500, error: "Browser launcher exited with an error." };
    }
    return { openedInNewWindow: openedNewWin };
  }

  const launchRes = await new Deno.Command("open", {
    args: [
      "-a",
      plan.appPath,
      "--args",
      `--profile-directory=${plan.profileId}`,
      `--launch-workspace=${plan.workspaceId}`,
    ],
  }).output();
  if (!launchRes.success) {
    return {
      status: 500,
      error: "Failed to open Microsoft Edge workspace window.",
    };
  }
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 450));

  const script = `
on run argv
  tell application "Microsoft Edge"
    activate
    if (count of windows) is 0 then
      make new window
    end if
    tell front window
      repeat with u in argv
        make new tab at end of tabs with properties {URL:(u as text)}
      end repeat
    end tell
  end tell
end run
`;
  const osascriptRes = await new Deno.Command("osascript", {
    args: ["-e", script, ...urls],
  }).output();
  if (!osascriptRes.success) {
    const stderr = new TextDecoder().decode(osascriptRes.stderr);
    if (
      stderr.includes("-1743") ||
      /not authorized|not permitted/i.test(stderr)
    ) {
      return {
        status: 403,
        error:
          "macOS Automation permission is required to open tabs inside Microsoft Edge Workspaces. Enable permission under System Settings → Privacy & Security → Automation.",
      };
    }
    return {
      status: 500,
      error:
        `Could not open URLs in Microsoft Edge workspace: ${stderr.trim()}`,
    };
  }
  return { openedInNewWindow: false };
}

if (import.meta.main) {
  main(Deno.args).catch((error) => {
    console.error(`Cannot run TabLibrary: ${error.message}`);
    Deno.exitCode = 1;
  });
}
