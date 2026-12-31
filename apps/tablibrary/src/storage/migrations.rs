// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! The SQLite schema and its versioned migrations. `PRAGMA user_version`
//! records the schema a database is on; each migration runs once, in order.

use super::runs::{Answer, Run, RunKind, RunPage, insert_run};
use super::{BACKUP_PREFIX, backup_connection};
use crate::model::{DEFAULT_WORKSPACE_ID, DEFAULT_WORKSPACE_NAME, LibraryError, PINNED_CATEGORY};
use jiff::Timestamp;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;
use std::path::Path;

const TABLES_SCHEMA: &str = r#"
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
"#;

const INDEXES_SCHEMA: &str = r#"
CREATE INDEX IF NOT EXISTS pages_workspace ON pages(workspace_id);
CREATE INDEX IF NOT EXISTS pages_category ON pages(category);
CREATE INDEX IF NOT EXISTS pages_url ON pages(url);
CREATE INDEX IF NOT EXISTS page_tags_tag ON page_tags(tag);
"#;

const REVISION_TRIGGERS: &str = r#"
CREATE TRIGGER IF NOT EXISTS workspaces_insert_revision
AFTER INSERT ON workspaces BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision';
END;
CREATE TRIGGER IF NOT EXISTS workspaces_update_revision
AFTER UPDATE ON workspaces BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision';
END;
CREATE TRIGGER IF NOT EXISTS workspaces_delete_revision
AFTER DELETE ON workspaces BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision';
END;
CREATE TRIGGER IF NOT EXISTS tab_groups_insert_revision
AFTER INSERT ON tab_groups BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision';
END;
CREATE TRIGGER IF NOT EXISTS tab_groups_update_revision
AFTER UPDATE ON tab_groups BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision';
END;
CREATE TRIGGER IF NOT EXISTS tab_groups_delete_revision
AFTER DELETE ON tab_groups BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision';
END;
CREATE TRIGGER IF NOT EXISTS pages_insert_revision
AFTER INSERT ON pages BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision';
END;
CREATE TRIGGER IF NOT EXISTS pages_update_revision
AFTER UPDATE ON pages BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision';
END;
CREATE TRIGGER IF NOT EXISTS pages_delete_revision
AFTER DELETE ON pages BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision';
END;
CREATE TRIGGER IF NOT EXISTS page_tags_insert_revision
AFTER INSERT ON page_tags BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision';
END;
CREATE TRIGGER IF NOT EXISTS page_tags_update_revision
AFTER UPDATE ON page_tags BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision';
END;
CREATE TRIGGER IF NOT EXISTS page_tags_delete_revision
AFTER DELETE ON page_tags BEGIN
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision';
END;
"#;

/// One schema change. Migrations run in `version` order, each only on
/// databases whose `user_version` is below it.
struct Migration {
    version: i64,
    apply: fn(&mut Connection, &Path, Option<&Path>) -> Result<(), LibraryError>,
}

/// Add new migrations at the end with the next version; never edit or
/// reorder released ones.
const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        apply: upgrade_unversioned,
    },
    Migration {
        version: 2,
        apply: add_organize_runs,
    },
];

/// The schema version this build writes.
pub(crate) const SCHEMA_VERSION: i64 = 2;

/// Brings the database at `db_path` to [`SCHEMA_VERSION`]. A database
/// written by a newer TabLibrary is refused before anything changes.
pub(super) fn migrate(
    conn: &mut Connection,
    db_path: &Path,
    backup_dir: Option<&Path>,
) -> Result<(), LibraryError> {
    let current: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if current > SCHEMA_VERSION {
        return Err(newer_schema(db_path, current));
    }
    for migration in MIGRATIONS.iter().filter(|m| m.version > current) {
        (migration.apply)(conn, db_path, backup_dir)?;
        conn.pragma_update(None, "user_version", migration.version)?;
    }
    conn.execute_batch(&format!("{INDEXES_SCHEMA}{REVISION_TRIGGERS}"))?;
    Ok(())
}

/// Refuses a connection to a database a newer TabLibrary has upgraded, for
/// example while this server keeps running after an update.
pub(super) fn ensure_supported(conn: &Connection, db_path: &Path) -> Result<(), LibraryError> {
    let current: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if current > SCHEMA_VERSION {
        return Err(newer_schema(db_path, current));
    }
    Ok(())
}

fn newer_schema(db_path: &Path, version: i64) -> LibraryError {
    LibraryError::Other(format!(
        "{} uses database schema version {version}, but this TabLibrary only supports up to {SCHEMA_VERSION}. Update TabLibrary to open it.",
        db_path.display()
    ))
}

/// Version 1: creates the tables and upgrades databases from before schema
/// versioning, whose shape is detected from their columns.
fn upgrade_unversioned(
    conn: &mut Connection,
    db_path: &Path,
    backup_dir: Option<&Path>,
) -> Result<(), LibraryError> {
    conn.execute_batch(TABLES_SCHEMA)?;
    migrate_workspaces(conn, db_path, backup_dir)?;
    migrate_history_columns(conn)?;
    migrate_pinned_column(conn)
}

/// Version 2: organize runs replace staged plans. Each plan still waiting for
/// review becomes a run with the same ID, so links to it keep working.
fn add_organize_runs(
    conn: &mut Connection,
    _db_path: &Path,
    _backup_dir: Option<&Path>,
) -> Result<(), LibraryError> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    // The service and an MCP server can both open the database after an
    // update; whichever waited here finds the work done.
    let current: i64 = tx.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if current >= 2 {
        return Ok(());
    }
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS organize_runs (
           id TEXT PRIMARY KEY,
           kind TEXT NOT NULL CHECK (kind IN ('batches', 'plan')),
           created_at TEXT NOT NULL,
           note TEXT NOT NULL DEFAULT ''
         );
         CREATE TABLE IF NOT EXISTS organize_pages (
           run_id TEXT NOT NULL REFERENCES organize_runs(id) ON DELETE CASCADE,
           position INTEGER NOT NULL,
           batch INTEGER NOT NULL,
           workspace_id TEXT NOT NULL,
           library_id TEXT NOT NULL,
           category TEXT NOT NULL,
           tags TEXT NOT NULL CHECK (json_valid(tags)),
           answer TEXT CHECK (answer IS NULL OR json_valid(answer)),
           PRIMARY KEY (run_id, position)
         );
         CREATE TABLE IF NOT EXISTS organize_same_names (
           run_id TEXT NOT NULL REFERENCES organize_runs(id) ON DELETE CASCADE,
           workspace_id TEXT NOT NULL,
           name TEXT NOT NULL,
           shared TEXT NOT NULL,
           PRIMARY KEY (run_id, workspace_id, name)
         );",
    )?;
    let plans: Vec<(String, String, String, String)> = tx
        .prepare("SELECT id, workspace_id, created_at, plan_json FROM staged_plans")?
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<Result<_, _>>()?;
    for (id, workspace_id, created_at, plan_json) in plans {
        let pages = staged_plan_pages(&tx, &workspace_id, &serde_json::from_str(&plan_json)?)?;
        if pages.is_empty() {
            continue;
        }
        let run = Run {
            id,
            kind: RunKind::Plan,
            created_at,
            note: String::new(),
            pages,
            same_names: Vec::new(),
        };
        insert_run(&tx, &run)?;
    }
    tx.execute_batch("DROP TABLE staged_plans;")?;
    // With the change itself, so a crash cannot leave one without the other.
    tx.pragma_update(None, "user_version", 2)?;
    tx.commit()?;
    Ok(())
}

/// The proposals in a staged plan. Its exact duplicates are left out, because
/// review finds those again itself.
fn staged_plan_pages(
    tx: &Connection,
    workspace_id: &str,
    plan: &Value,
) -> Result<Vec<RunPage>, LibraryError> {
    let items = |key: &str| plan[key].as_array().cloned().unwrap_or_default();
    let text = |item: &Value, key: &str| item[key].as_str().map(str::to_string);
    let tags = |item: &Value, key: &str| -> Vec<String> {
        item[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|tag| tag.as_str().map(str::to_string))
            .collect()
    };
    let mut pages = Vec::new();
    let mut push = |library_id: String, category: String, tags: Vec<String>, answer: Answer| {
        pages.push(RunPage {
            position: pages.len() as i64 + 1,
            batch: 0,
            workspace_id: workspace_id.to_string(),
            library_id,
            category,
            tags,
            answer: Some(answer),
        });
    };
    for update in items("updates") {
        let (Some(library_id), Some(old)) =
            (text(&update, "libraryId"), text(&update, "oldCategory"))
        else {
            continue;
        };
        push(
            library_id,
            old,
            tags(&update, "oldTags"),
            Answer {
                category: text(&update, "newCategory"),
                tags: Some(tags(&update, "newTags")),
                ..Answer::default()
            },
        );
    }
    for removal in items("removals") {
        let Some(library_id) = text(&removal, "libraryId") else {
            continue;
        };
        if removal["source"] == "exact" {
            continue;
        }
        // Staged removals did not record what the AI saw, so use the page now.
        let Some(category) = tx
            .query_row(
                "SELECT category FROM pages WHERE library_id = ?1",
                params![library_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        else {
            continue;
        };
        let current_tags = tx
            .prepare("SELECT tag FROM page_tags WHERE library_id = ?1 ORDER BY position")?
            .query_map(params![library_id], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        push(
            library_id,
            category,
            current_tags,
            Answer {
                remove: true,
                duplicate_of: text(&removal, "duplicateOfLibraryId"),
                reason: text(&removal, "reason"),
                ..Answer::default()
            },
        );
    }
    Ok(pages)
}

fn has_column(conn: &Connection, table: &str, column: &str) -> Result<bool, LibraryError> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
    for col in rows {
        if col? == column {
            return Ok(true);
        }
    }
    Ok(false)
}

fn migrate_workspaces(
    conn: &mut Connection,
    db_path: &Path,
    backup_dir: Option<&Path>,
) -> Result<(), LibraryError> {
    let has_workspace_col = has_column(conn, "pages", "workspace_id")?;

    let workspace_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM workspaces", [], |row| row.get(0))?;
    let initialized = conn
        .query_row("SELECT 1 FROM meta WHERE key = 'revision'", [], |_| {
            Ok(1i64)
        })
        .optional()?
        .is_some();

    if has_workspace_col && (!initialized || workspace_count > 0) {
        return Ok(());
    }

    if initialized && !has_workspace_col {
        let dir = backup_dir
            .map(Path::to_path_buf)
            .or_else(|| db_path.parent().map(Path::to_path_buf));
        if let Some(dir) = dir {
            let stamp = Timestamp::now().strftime("%Y%m%d-%H%M%S").to_string();
            let dest = dir.join(format!("{BACKUP_PREFIX}premigrate-{stamp}.db"));
            backup_connection(conn, &dest)?;
        }
    }

    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute(
        "INSERT OR IGNORE INTO workspaces (id, position, name, color, archived, extra)
         VALUES (?1, 0, ?2, NULL, 0, '{}')",
        params![DEFAULT_WORKSPACE_ID, DEFAULT_WORKSPACE_NAME],
    )?;
    if !has_workspace_col {
        tx.execute_batch(
            "ALTER TABLE pages ADD COLUMN workspace_id TEXT REFERENCES workspaces(id)",
        )?;
    }
    tx.execute(
        "UPDATE pages SET workspace_id = ?1 WHERE workspace_id IS NULL",
        params![DEFAULT_WORKSPACE_ID],
    )?;
    tx.commit()?;
    Ok(())
}

fn migrate_history_columns(conn: &mut Connection) -> Result<(), LibraryError> {
    if !has_column(conn, "history", "label")? {
        conn.execute_batch("ALTER TABLE history ADD COLUMN label TEXT;")?;
    }
    if !has_column(conn, "history", "kind")? {
        conn.execute_batch("ALTER TABLE history ADD COLUMN kind TEXT NOT NULL DEFAULT 'full';")?;
    }
    if !has_column(conn, "history", "workspace_meta")? {
        conn.execute_batch("ALTER TABLE history ADD COLUMN workspace_meta TEXT;")?;
    }
    Ok(())
}

/// Moves pages flagged in the retired `pinned` column into the Pinned
/// category, then drops the column.
fn migrate_pinned_column(conn: &mut Connection) -> Result<(), LibraryError> {
    if !has_column(conn, "pages", "pinned")? {
        return Ok(());
    }
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute(
        "UPDATE pages SET category = ?1 WHERE pinned = 1",
        params![PINNED_CATEGORY],
    )?;
    tx.execute_batch("ALTER TABLE pages DROP COLUMN pinned;")?;
    tx.commit()?;
    Ok(())
}
