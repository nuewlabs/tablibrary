// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

use crate::document::{LibraryDocument, NO_GROUP, Page, TabGroup, Workspace};
use crate::model::{
    HISTORY_LIMIT, LibraryError, MAX_BODY_BYTES, is_valid_workspace_handle, normalize_library,
    normalize_snapshot_label, slugify_workspace_id, stored_category, suggest_restored_name,
};
use jiff::Timestamp;
use rusqlite::backup::Backup;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::Duration;
use uuid::Uuid;

mod migrations;

pub(crate) const BACKUP_PREFIX: &str = "tablibrary-";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryState {
    pub data: LibraryDocument,
    pub version: String,
    pub token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapshot_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_workspace: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restored_workspace: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: i64,
    pub revision: i64,
    pub saved_at: String,
    pub pages: i64,
    pub label: Option<String>,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<Value>,
}

#[derive(Debug, Clone, Default)]
pub struct RestoreOptions {
    pub name: Option<String>,
    pub handle: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedPlanSummary {
    pub id: String,
    pub workspace_id: String,
    pub created_at: String,
    pub summary: String,
    pub updates_count: i64,
    pub removals_count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedPlan {
    pub id: String,
    pub workspace_id: String,
    pub created_at: String,
    pub summary: String,
    pub plan: Value,
}

pub struct Library {
    conn: Connection,
    path: PathBuf,
    token: String,
}

/// Where a library lives and the session token its API checks. Cheap to
/// clone; [`Library::connect`] opens a connection from it.
#[derive(Debug, Clone)]
pub struct LibraryHandle {
    path: PathBuf,
    token: String,
}

impl LibraryHandle {
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    pub fn connect(&self) -> Result<Library, LibraryError> {
        Library::connect(self)
    }
}

pub fn now_iso_utc() -> String {
    Timestamp::now()
        .strftime("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

fn read_revision_tx(conn: &Connection) -> Result<String, LibraryError> {
    let rev: String =
        conn.query_row("SELECT value FROM meta WHERE key = 'revision'", [], |row| {
            row.get(0)
        })?;
    Ok(rev)
}

/// Reads the document back from its tables. Columns hold the indexed fields
/// and each row's `extra` JSON holds the rest.
fn read_document_tx(conn: &Connection) -> Result<LibraryDocument, LibraryError> {
    let meta_raw: Option<String> = conn
        .query_row("SELECT value FROM meta WHERE key = 'document'", [], |row| {
            row.get(0)
        })
        .optional()?;
    let mut doc_map: Map<String, Value> = match meta_raw {
        Some(raw) => serde_json::from_str(&raw)?,
        None => Map::new(),
    };

    let workspaces = {
        let mut stmt = conn
            .prepare("SELECT id, name, color, archived, extra FROM workspaces ORDER BY position")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<i64>>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, String>(4)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (id, name, color, archived, extra_raw) = row?;
            let mut map: Map<String, Value> = serde_json::from_str(&extra_raw)?;
            map.insert("id".into(), Value::String(id));
            map.insert("name".into(), Value::String(name));
            if let Some(c) = color {
                map.insert("color".into(), Value::Number(c.into()));
            }
            map.insert("archived".into(), Value::Bool(archived == 1));
            out.push(Value::Object(map));
        }
        out
    };

    let groups = {
        let mut stmt =
            conn.prepare("SELECT id, title, color, extra FROM tab_groups ORDER BY position")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (id, title, color, extra_raw) = row?;
            let mut map: Map<String, Value> = serde_json::from_str(&extra_raw)?;
            map.insert("id".into(), Value::Number(id.into()));
            if let Some(t) = title {
                map.insert("title".into(), Value::String(t));
            }
            if let Some(c) = color {
                map.insert("color".into(), Value::String(c));
            }
            out.push(Value::Object(map));
        }
        out
    };

    let mut tags_map: HashMap<String, Vec<Value>> = HashMap::new();
    {
        let mut stmt =
            conn.prepare("SELECT library_id, tag FROM page_tags ORDER BY library_id, position")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (lib_id, tag) = row?;
            tags_map.entry(lib_id).or_default().push(Value::String(tag));
        }
    }

    let tabs = {
        let mut stmt = conn.prepare(
            "SELECT library_id, workspace_id, title, url, category, group_id, extra
             FROM pages ORDER BY position",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<i64>>(5)?,
                row.get::<_, String>(6)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (library_id, workspace_id, title, url, category, group_id, extra_raw) = row?;
            let mut map: Map<String, Value> = serde_json::from_str(&extra_raw)?;
            map.insert(
                "title".into(),
                title.map(Value::String).unwrap_or(Value::Null),
            );
            map.insert("url".into(), url.map(Value::String).unwrap_or(Value::Null));
            map.insert(
                "groupId".into(),
                Value::Number((group_id.unwrap_or(-1)).into()),
            );
            map.insert("category".into(), Value::String(category));
            let tags = tags_map.remove(&library_id).unwrap_or_default();
            map.insert("tags".into(), Value::Array(tags));
            map.insert("libraryId".into(), Value::String(library_id));
            map.insert("workspaceId".into(), Value::String(workspace_id));
            out.push(Value::Object(map));
        }
        out
    };

    doc_map.insert("workspaces".into(), Value::Array(workspaces));
    doc_map.insert("groups".into(), Value::Array(groups));
    doc_map.insert("tabs".into(), Value::Array(tabs));
    serde_json::from_value(Value::Object(doc_map)).map_err(|err| {
        LibraryError::Validation(format!("The stored library document is invalid: {err}"))
    })
}

fn insert_history_snapshot(
    tx: &Connection,
    rev_num: i64,
    saved_at: &str,
    doc_json: &str,
    label: Option<&str>,
    kind: &str,
    workspace_meta: Option<&str>,
) -> Result<i64, LibraryError> {
    tx.execute(
        "INSERT INTO history (revision, saved_at, document, label, kind, workspace_meta)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![rev_num, saved_at, doc_json, label, kind, workspace_meta],
    )?;
    let id = tx.last_insert_rowid();
    if kind == "full" {
        tx.execute(
            "DELETE FROM history
             WHERE kind = 'full'
               AND id NOT IN (SELECT id FROM history WHERE kind = 'full' ORDER BY id DESC LIMIT ?1)",
            params![HISTORY_LIMIT as i64],
        )?;
    }
    Ok(id)
}

/// Writes `doc` into the tables, replacing their rows. Fields with a column
/// leave the row's `extra` JSON, which keeps everything else.
fn write_doc_tables_tx(tx: &Connection, doc: &LibraryDocument) -> Result<(), LibraryError> {
    let mut meta = doc.extra.clone();
    meta.insert("schemaVersion".into(), doc.schema_version.into());
    if !doc.shared_categories.is_empty() {
        meta.insert("sharedCategories".into(), json!(doc.shared_categories));
    }

    tx.execute_batch(
        "DELETE FROM page_tags; DELETE FROM pages; DELETE FROM tab_groups; DELETE FROM workspaces;",
    )?;
    tx.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('document', ?1)",
        params![serde_json::to_string(&meta)?],
    )?;

    let mut ws_stmt = tx.prepare(
        "INSERT INTO workspaces (id, position, name, color, archived, extra)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )?;
    for (pos, ws) in doc.workspaces.iter().enumerate() {
        let mut extra = ws.extra.clone();
        if let Some(pinned) = &ws.pinned_categories {
            extra.insert("pinnedCategories".into(), json!(pinned));
        }
        if ws.keep_out_of_ai {
            extra.insert("keepOutOfAi".into(), json!(true));
        }
        if !ws.declined_merges.is_empty() {
            extra.insert("declinedMerges".into(), json!(ws.declined_merges));
        }
        ws_stmt.execute(params![
            ws.id,
            pos as i64,
            ws.name,
            ws.color,
            i64::from(ws.archived),
            serde_json::to_string(&extra)?,
        ])?;
    }

    let mut group_stmt = tx.prepare(
        "INSERT INTO tab_groups (id, position, title, color, extra)
         VALUES (?1, ?2, ?3, ?4, ?5)",
    )?;
    for (pos, group) in doc.groups.iter().enumerate() {
        let (title, color) = (group.title(), group.color());
        let mut extra = group.extra.clone();
        if title.is_some() {
            extra.remove("title");
        }
        if color.is_some() {
            extra.remove("color");
        }
        group_stmt.execute(params![
            group.id,
            pos as i64,
            title,
            color,
            serde_json::to_string(&extra)?,
        ])?;
    }

    let mut page_stmt = tx.prepare(
        "INSERT INTO pages
         (library_id, position, workspace_id, title, url, category, group_id, extra)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    )?;
    let mut tag_stmt =
        tx.prepare("INSERT INTO page_tags (library_id, position, tag) VALUES (?1, ?2, ?3)")?;
    for (pos, page) in doc.tabs.iter().enumerate() {
        let mut extra = page.extra.clone();
        let legacy_pinned = extra.remove("pinned") == Some(Value::Bool(true));
        if let Some(notes) = &page.notes_markdown {
            extra.insert("notesMarkdown".into(), json!(notes));
        }
        if let Some(at) = &page.note_updated_at {
            extra.insert("noteUpdatedAt".into(), json!(at));
        }
        page_stmt.execute(params![
            page.library_id,
            pos as i64,
            page.workspace_id,
            page.title,
            page.url,
            stored_category(&page.category, legacy_pinned),
            (page.group_id != NO_GROUP).then_some(page.group_id),
            serde_json::to_string(&extra)?,
        ])?;
        for (idx, tag) in page.tags.iter().enumerate() {
            tag_stmt.execute(params![page.library_id, idx as i64, tag])?;
        }
    }

    Ok(())
}

impl Library {
    pub fn open(
        path: &Path,
        replace_with: Option<LibraryDocument>,
        backup_dir: Option<&Path>,
    ) -> Result<Self, LibraryError> {
        Self::open_with_seed(path, replace_with, backup_dir, || Ok(None))
    }

    pub fn open_with_seed<F>(
        path: &Path,
        replace_with: Option<LibraryDocument>,
        backup_dir: Option<&Path>,
        seed_fn: F,
    ) -> Result<Self, LibraryError>
    where
        F: FnOnce() -> Result<Option<LibraryDocument>, LibraryError>,
    {
        let abs_path = if path.is_absolute() {
            path.to_path_buf()
        } else {
            std::env::current_dir()?.join(path)
        };
        if let Some(parent) = abs_path.parent() {
            ensure_private_dir(parent)?;
        }
        create_private_file(&abs_path)?;
        set_private_file_perms(&abs_path)?;

        let mut conn = Connection::open(&abs_path)?;
        conn.execute_batch(
            "PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;",
        )?;
        migrations::migrate(&mut conn, &abs_path, backup_dir)?;

        let mut library = Self {
            conn,
            path: abs_path,
            token: generate_token()?,
        };

        let initialized = library
            .conn
            .query_row("SELECT 1 FROM meta WHERE key = 'revision'", [], |_| {
                Ok(1i64)
            })
            .optional()?
            .is_some();

        if !initialized {
            let initial_doc = match replace_with {
                Some(doc) => doc,
                None => seed_fn()?.unwrap_or_default(),
            };
            library.write_internal(&initial_doc, None, true, None, false)?;
        } else if let Some(doc) = replace_with {
            library.write_internal(&doc, None, false, Some("Before CLI import"), true)?;
        }

        Ok(library)
    }

    /// Opens another connection to a library that `open` already created and
    /// migrated. Never creates the file, so a database removed while the
    /// server runs is reported rather than silently recreated empty.
    pub fn connect(handle: &LibraryHandle) -> Result<Self, LibraryError> {
        let conn = Connection::open_with_flags(
            &handle.path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;")?;
        migrations::ensure_supported(&conn, &handle.path)?;
        Ok(Self {
            conn,
            path: handle.path.clone(),
            token: handle.token.clone(),
        })
    }

    /// The path and session token that let other threads open their own
    /// connections; SQLite coordinates their reads and writes.
    pub fn handle(&self) -> LibraryHandle {
        LibraryHandle {
            path: self.path.clone(),
            token: self.token.clone(),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    pub fn connection(&self) -> &Connection {
        &self.conn
    }

    fn write_internal(
        &mut self,
        data: &LibraryDocument,
        expected: Option<&str>,
        initial: bool,
        snapshot_label: Option<&str>,
        record_snapshot: bool,
    ) -> Result<Option<i64>, LibraryError> {
        data.validate()?;
        let clean_label = normalize_snapshot_label(snapshot_label)?;

        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut inserted_snapshot_id = None;

        if initial {
            tx.execute("INSERT INTO meta (key, value) VALUES ('revision', '0')", [])?;
        } else {
            let current_rev = read_revision_tx(&tx)?;
            if let Some(exp) = expected
                && current_rev != exp
            {
                return Err(LibraryError::Conflict(
                    "The library changed elsewhere. Reload before editing.".into(),
                ));
            }
            if record_snapshot {
                let rev_num = current_rev.parse::<i64>().unwrap_or(0);
                let saved_at = now_iso_utc();
                let doc_json = serde_json::to_string(&read_document_tx(&tx)?)?;
                inserted_snapshot_id = Some(insert_history_snapshot(
                    &tx,
                    rev_num,
                    &saved_at,
                    &doc_json,
                    clean_label.as_deref(),
                    "full",
                    None,
                )?);
            }
        }

        write_doc_tables_tx(&tx, data)?;

        tx.commit()?;
        Ok(inserted_snapshot_id)
    }

    pub fn read(&mut self) -> Result<LibraryState, LibraryError> {
        let tx = self.conn.transaction()?;
        let data = read_document_tx(&tx)?;
        let version = read_revision_tx(&tx)?;
        tx.commit()?;
        Ok(LibraryState {
            data,
            version,
            token: self.token.clone(),
            snapshot_id: None,
            archived_workspace: None,
            restored_workspace: None,
        })
    }

    pub fn save(
        &mut self,
        data: &LibraryDocument,
        expected_version: &str,
    ) -> Result<LibraryState, LibraryError> {
        self.save_with_options(data, expected_version, None, true)
    }

    pub fn save_with_label(
        &mut self,
        data: &LibraryDocument,
        expected_version: &str,
        label: Option<&str>,
    ) -> Result<LibraryState, LibraryError> {
        self.save_with_options(data, expected_version, label, true)
    }

    pub fn save_with_options(
        &mut self,
        data: &LibraryDocument,
        expected_version: &str,
        label: Option<&str>,
        record_snapshot: bool,
    ) -> Result<LibraryState, LibraryError> {
        let encoded_len = serde_json::to_vec(data)?.len();
        if encoded_len > MAX_BODY_BYTES {
            return Err(LibraryError::Validation(
                "The library exceeds the 8 MB limit.".into(),
            ));
        }
        let snapshot_id =
            self.write_internal(data, Some(expected_version), false, label, record_snapshot)?;
        let mut state = self.read()?;
        state.snapshot_id = snapshot_id;
        Ok(state)
    }

    pub fn create_snapshot(&mut self, label: Option<&str>) -> Result<HistoryEntry, LibraryError> {
        let clean_label = normalize_snapshot_label(label)?;
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let rev_num = read_revision_tx(&tx)?.parse::<i64>().unwrap_or(0);
        let doc = read_document_tx(&tx)?;
        let pages = doc.tabs.len() as i64;
        let doc_json = serde_json::to_string(&doc)?;
        let saved_at = now_iso_utc();
        let id = insert_history_snapshot(
            &tx,
            rev_num,
            &saved_at,
            &doc_json,
            clean_label.as_deref(),
            "full",
            None,
        )?;
        tx.commit()?;

        Ok(HistoryEntry {
            id,
            revision: rev_num,
            saved_at,
            pages,
            label: clean_label,
            kind: "full".to_string(),
            workspace: None,
        })
    }

    pub fn history(&self, limit: usize) -> Result<Vec<HistoryEntry>, LibraryError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, revision, saved_at, json_array_length(document, '$.tabs') AS pages,
                    label, kind, workspace_meta
             FROM history
             WHERE kind != 'full'
                OR id IN (SELECT id FROM history WHERE kind = 'full' ORDER BY id DESC LIMIT ?1)
             ORDER BY id DESC",
        )?;
        let rows = stmt.query_map(params![limit as i64], |row| {
            let kind: Option<String> = row.get(5)?;
            let meta_raw: Option<String> = row.get(6)?;
            Ok(HistoryEntry {
                id: row.get(0)?,
                revision: row.get(1)?,
                saved_at: row.get(2)?,
                pages: row.get::<_, Option<i64>>(3)?.unwrap_or(0),
                label: row.get(4)?,
                kind: kind.unwrap_or_else(|| "full".to_string()),
                workspace: meta_raw.and_then(|s| serde_json::from_str(&s).ok()),
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_snapshot_document(
        &self,
        id: i64,
    ) -> Result<(HistoryEntry, LibraryDocument), LibraryError> {
        struct SnapshotRow {
            revision: i64,
            saved_at: String,
            raw: String,
            label: Option<String>,
            kind: Option<String>,
            meta_raw: Option<String>,
        }
        let row: Option<SnapshotRow> = self
            .conn
            .query_row(
                "SELECT revision, saved_at, document, label, kind, workspace_meta FROM history WHERE id = ?1",
                params![id],
                |row| {
                    Ok(SnapshotRow {
                        revision: row.get(0)?,
                        saved_at: row.get(1)?,
                        raw: row.get(2)?,
                        label: row.get(3)?,
                        kind: row.get(4)?,
                        meta_raw: row.get(5)?,
                    })
                },
            )
            .optional()?;
        let row = row.ok_or_else(|| LibraryError::NotFound(format!("No history entry {id}.")))?;
        let parsed: Value = serde_json::from_str(&row.raw)?;
        let normalized = normalize_library(parsed, None)?;
        let pages = normalized.tabs.len() as i64;
        Ok((
            HistoryEntry {
                id,
                revision: row.revision,
                saved_at: row.saved_at,
                pages,
                label: row.label,
                kind: row.kind.unwrap_or_else(|| "full".to_string()),
                workspace: row.meta_raw.and_then(|s| serde_json::from_str(&s).ok()),
            },
            normalized,
        ))
    }

    pub fn archive_workspace(
        &mut self,
        handle: &str,
        expected_version: Option<&str>,
    ) -> Result<LibraryState, LibraryError> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let current_rev = read_revision_tx(&tx)?;
        if let Some(exp) = expected_version
            && current_rev != exp
        {
            return Err(LibraryError::Conflict(
                "The library changed elsewhere. Reload before archiving.".into(),
            ));
        }

        let cur_doc = read_document_tx(&tx)?;
        let ws = cur_doc.workspace(handle)?.clone();
        let ws_id = ws.id.clone();
        let ws_name = ws.name.clone();
        if !cur_doc
            .workspaces
            .iter()
            .any(|w| w.id != ws_id && !w.archived)
        {
            return Err(LibraryError::Validation(
                "Keep at least one active library.".into(),
            ));
        }

        let (ws_tabs, remaining_tabs): (Vec<Page>, Vec<Page>) = cur_doc
            .tabs
            .iter()
            .cloned()
            .partition(|tab| tab.workspace_id == ws_id);
        if ws_tabs.is_empty() {
            return Err(LibraryError::Validation(
                "Empty libraries cannot be archived. Delete it instead.".into(),
            ));
        }
        let group_ids = |tabs: &[Page]| -> HashSet<i64> {
            tabs.iter()
                .map(|tab| tab.group_id)
                .filter(|&gid| gid != NO_GROUP)
                .collect()
        };
        let ws_gids = group_ids(&ws_tabs);
        let remaining_gids = group_ids(&remaining_tabs);
        let ws_groups: Vec<TabGroup> = cur_doc
            .groups
            .iter()
            .filter(|group| ws_gids.contains(&group.id))
            .cloned()
            .collect();
        // A group both sides use stays in the library and is copied to the archive.
        let remaining_groups: Vec<TabGroup> = cur_doc
            .groups
            .iter()
            .filter(|group| remaining_gids.contains(&group.id) || !ws_gids.contains(&group.id))
            .cloned()
            .collect();

        let archive_doc = LibraryDocument {
            workspaces: vec![Workspace {
                archived: false,
                ..ws.clone()
            }],
            groups: ws_groups,
            tabs: ws_tabs,
            // An archive holds one library, so the app-wide list stays out of it.
            shared_categories: Vec::new(),
            ..cur_doc.clone()
        };

        let mut ws_meta = json!({ "id": ws_id, "name": ws_name });
        if let Some(color) = ws.color {
            ws_meta["color"] = json!(color);
        }
        let rev_num = current_rev.parse::<i64>().unwrap_or(0);
        let saved_at = now_iso_utc();
        let label = format!("Archived library · {ws_name}");
        let snapshot_id = insert_history_snapshot(
            &tx,
            rev_num,
            &saved_at,
            &serde_json::to_string(&archive_doc)?,
            Some(&label),
            "library-archive",
            Some(&serde_json::to_string(&ws_meta)?),
        )?;

        let next_doc = LibraryDocument {
            workspaces: cur_doc
                .workspaces
                .iter()
                .filter(|w| w.id != ws_id)
                .cloned()
                .collect(),
            groups: remaining_groups,
            tabs: remaining_tabs,
            ..cur_doc
        };
        next_doc.validate()?;
        write_doc_tables_tx(&tx, &next_doc)?;
        tx.execute(
            "DELETE FROM staged_plans WHERE workspace_id = ?1",
            params![ws_id],
        )?;
        tx.commit()?;

        let mut state = self.read()?;
        state.snapshot_id = Some(snapshot_id);
        state.archived_workspace = Some(ws_meta);
        Ok(state)
    }

    pub fn restore(&mut self, id: i64) -> Result<LibraryState, LibraryError> {
        self.restore_with_options(id, RestoreOptions::default())
    }

    pub fn restore_with_options(
        &mut self,
        id: i64,
        opts: RestoreOptions,
    ) -> Result<LibraryState, LibraryError> {
        let (entry, normalized) = self.get_snapshot_document(id)?;
        if entry.kind != "library-archive" {
            let pre_label = format!("Before restoring snapshot #{id}");
            let snapshot_id =
                self.write_internal(&normalized, None, false, Some(&pre_label), true)?;
            let mut state = self.read()?;
            state.snapshot_id = snapshot_id;
            return Ok(state);
        }

        let orig_ws = normalized
            .workspaces
            .first()
            .ok_or_else(|| LibraryError::Other("Invalid archived library snapshot.".into()))?;
        let orig_id = orig_ws.id.clone();
        let orig_name = orig_ws.name.clone();
        let custom_name = match opts.name {
            Some(raw) => {
                let t = raw.trim().to_string();
                if t.is_empty() || t.chars().count() > 80 {
                    return Err(LibraryError::Validation(
                        "Library name must be 1 to 80 characters.".into(),
                    ));
                }
                Some(t)
            }
            None => None,
        };
        let custom_handle = match opts.handle {
            Some(raw) => {
                let h = raw.trim().to_lowercase();
                if !h.is_empty() {
                    if !is_valid_workspace_handle(&h) {
                        return Err(LibraryError::Validation(
                            "Handle must use lowercase letters, numbers, and hyphens (not 'all')."
                                .into(),
                        ));
                    }
                    Some(h)
                } else {
                    None
                }
            }
            None => None,
        };

        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let current_rev = read_revision_tx(&tx)?;
        let mut cur_doc = read_document_tx(&tx)?;
        let cur_ids: HashSet<String> = cur_doc.workspaces.iter().map(|w| w.id.clone()).collect();
        let cur_ids_lower: HashSet<String> = cur_ids.iter().map(|s| s.to_lowercase()).collect();
        let cur_names_lower: HashSet<String> = cur_doc
            .workspaces
            .iter()
            .map(|w| w.name.trim().to_lowercase())
            .collect();

        let target_name = custom_name.clone().unwrap_or_else(|| orig_name.clone());
        let target_handle = if let Some(h) = custom_handle {
            h
        } else if custom_name.is_some() {
            slugify_workspace_id(&target_name, &cur_ids)
        } else {
            orig_id.clone()
        };

        let name_taken = cur_names_lower.contains(&target_name.trim().to_lowercase());
        let handle_taken = cur_ids_lower.contains(&target_handle.to_lowercase());
        if name_taken || handle_taken {
            let suggested_name = suggest_restored_name(&orig_name, &cur_names_lower);
            let suggested_handle = slugify_workspace_id(
                if name_taken {
                    &suggested_name
                } else {
                    &orig_id
                },
                &cur_ids,
            );
            let msg = match (name_taken, handle_taken) {
                (true, true) => format!(
                    "A library named \"{target_name}\" and handle \"/ws/{target_handle}\" already exist. Choose a new name to restore."
                ),
                (true, false) => format!(
                    "A library named \"{target_name}\" already exists. Choose a new name to restore."
                ),
                (false, true) => format!(
                    "The handle \"/ws/{target_handle}\" is already in use. Choose a new handle to restore."
                ),
                (false, false) => unreachable!(),
            };
            return Err(LibraryError::ArchiveConflict(json!({
                "error": msg,
                "code": "LIBRARY_NAME_CONFLICT",
                "conflict": {
                    "nameTaken": name_taken,
                    "handleTaken": handle_taken,
                    "originalName": orig_name,
                    "originalHandle": orig_id,
                    "suggestedName": suggested_name,
                    "suggestedHandle": suggested_handle,
                }
            })));
        }

        let rev_num = current_rev.parse::<i64>().unwrap_or(0);
        let saved_at = now_iso_utc();
        let pre_label = format!("Before restoring library · {target_name}");
        let pre_snapshot_id = insert_history_snapshot(
            &tx,
            rev_num,
            &saved_at,
            &serde_json::to_string(&cur_doc)?,
            Some(&pre_label),
            "full",
            None,
        )?;

        let mut existing_gids: HashSet<i64> = cur_doc.groups.iter().map(|g| g.id).collect();
        let mut used_tab_ids: HashSet<String> =
            cur_doc.tabs.iter().map(|t| t.library_id.clone()).collect();
        let mut next_gid = existing_gids
            .iter()
            .copied()
            .chain(cur_doc.tabs.iter().map(|t| t.group_id))
            .max()
            .unwrap_or(0)
            .max(0)
            + 1;

        let mut group_remap = HashMap::new();
        for group in &normalized.groups {
            let new_gid = if existing_gids.contains(&group.id) {
                while existing_gids.contains(&next_gid) {
                    next_gid += 1;
                }
                let allocated = next_gid;
                next_gid += 1;
                allocated
            } else {
                group.id
            };
            existing_gids.insert(new_gid);
            group_remap.insert(group.id, new_gid);
            cur_doc.groups.push(TabGroup {
                id: new_gid,
                ..group.clone()
            });
        }

        for tab in &normalized.tabs {
            let library_id = if used_tab_ids.contains(&tab.library_id) {
                Uuid::new_v4().to_string()
            } else {
                tab.library_id.clone()
            };
            used_tab_ids.insert(library_id.clone());
            let group_id = if tab.group_id == NO_GROUP {
                NO_GROUP
            } else {
                group_remap.get(&tab.group_id).copied().unwrap_or(NO_GROUP)
            };
            cur_doc.tabs.push(Page {
                library_id,
                workspace_id: target_handle.clone(),
                group_id,
                ..tab.clone()
            });
        }

        cur_doc.workspaces.push(Workspace {
            id: target_handle.clone(),
            name: target_name.clone(),
            archived: false,
            ..orig_ws.clone()
        });

        cur_doc.validate()?;
        write_doc_tables_tx(&tx, &cur_doc)?;
        tx.commit()?;

        let mut state = self.read()?;
        state.snapshot_id = Some(pre_snapshot_id);
        state.restored_workspace = Some(json!({ "id": target_handle, "name": target_name }));
        Ok(state)
    }

    pub fn delete_snapshot(&mut self, id: i64) -> Result<(), LibraryError> {
        let affected = self
            .conn
            .execute("DELETE FROM history WHERE id = ?1", params![id])?;
        if affected == 0 {
            return Err(LibraryError::NotFound(format!("No history entry {id}.")));
        }
        Ok(())
    }

    pub fn stage_plan(
        &mut self,
        workspace_id: &str,
        summary: &str,
        plan: &Value,
    ) -> Result<StagedPlan, LibraryError> {
        let id = Uuid::new_v4().to_string();
        let created_at = now_iso_utc();
        let plan_json = serde_json::to_string(plan)?;
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO staged_plans (id, workspace_id, created_at, summary, plan_json)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, workspace_id, created_at, summary, plan_json],
        )?;
        tx.execute(
            "DELETE FROM staged_plans WHERE rowid NOT IN (SELECT rowid FROM staged_plans ORDER BY created_at DESC, rowid DESC LIMIT 20)",
            [],
        )?;
        tx.commit()?;
        Ok(StagedPlan {
            id,
            workspace_id: workspace_id.to_string(),
            created_at,
            summary: summary.to_string(),
            plan: plan.clone(),
        })
    }

    pub fn list_staged_plans(
        &self,
        workspace_id: Option<&str>,
    ) -> Result<Vec<StagedPlanSummary>, LibraryError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, workspace_id, created_at, summary,
                    COALESCE(json_array_length(plan_json, '$.updates'), 0),
                    COALESCE(json_array_length(plan_json, '$.removals'), 0)
             FROM staged_plans
             WHERE (?1 IS NULL OR workspace_id = ?1)
             ORDER BY created_at DESC, rowid DESC
             LIMIT 20",
        )?;
        let rows = stmt.query_map(params![workspace_id], |row| {
            Ok(StagedPlanSummary {
                id: row.get(0)?,
                workspace_id: row.get(1)?,
                created_at: row.get(2)?,
                summary: row.get(3)?,
                updates_count: row.get(4)?,
                removals_count: row.get(5)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_staged_plan(&self, id: &str) -> Result<StagedPlan, LibraryError> {
        let row: Option<(String, String, String, String)> = self
            .conn
            .query_row(
                "SELECT workspace_id, created_at, summary, plan_json FROM staged_plans WHERE id = ?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;
        let (workspace_id, created_at, summary, plan_raw) =
            row.ok_or_else(|| LibraryError::NotFound(format!("No staged plan {id}.")))?;
        let plan: Value = serde_json::from_str(&plan_raw)?;
        Ok(StagedPlan {
            id: id.to_string(),
            workspace_id,
            created_at,
            summary,
            plan,
        })
    }

    pub fn delete_staged_plan(&mut self, id: &str) -> Result<(), LibraryError> {
        let affected = self
            .conn
            .execute("DELETE FROM staged_plans WHERE id = ?1", params![id])?;
        if affected == 0 {
            return Err(LibraryError::NotFound(format!("No staged plan {id}.")));
        }
        Ok(())
    }

    /// Site icons by hostname. They live outside the library document, so they
    /// never change its revision or appear in its snapshots.
    pub fn site_icons(&self) -> Result<Map<String, Value>, LibraryError> {
        let mut stmt = self
            .conn
            .prepare("SELECT host, data FROM site_icons ORDER BY host")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        let mut icons = Map::new();
        for row in rows {
            let (host, data) = row?;
            icons.insert(host, Value::String(data));
        }
        Ok(icons)
    }

    pub fn save_site_icons(&mut self, icons: &[(String, String)]) -> Result<usize, LibraryError> {
        let updated_at = now_iso_utc();
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO site_icons (host, data, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(host) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
            )?;
            for (host, data) in icons {
                stmt.execute(params![host, data, updated_at])?;
            }
        }
        tx.commit()?;
        Ok(icons.len())
    }

    pub fn backup_to(&self, dest_path: &Path) -> Result<(), LibraryError> {
        backup_connection(&self.conn, dest_path)
    }

    pub fn create_rotated_backup(
        &self,
        backup_dir: &Path,
        retain: usize,
        credential_library_id: Option<&str>,
    ) -> Result<PathBuf, LibraryError> {
        ensure_private_dir(backup_dir)?;
        let stamp = Timestamp::now().strftime("%Y%m%d-%H%M%S%.3f").to_string();
        let mut candidate = backup_dir.join(format!("{BACKUP_PREFIX}{stamp}.db"));
        let mut counter = 1usize;
        while candidate.exists() {
            candidate = backup_dir.join(format!("{BACKUP_PREFIX}{stamp}-{counter}.db"));
            counter += 1;
        }
        self.backup_to(&candidate)?;
        if let Some(id) = credential_library_id {
            Connection::open(&candidate)?.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES ('credential_backup_identity', ?1)",
                [id],
            )?;
        }
        prune_backups(backup_dir, BACKUP_PREFIX, retain)?;
        Ok(candidate)
    }
}

pub struct VaultRestoreLibrary {
    pub backup_identity: Option<String>,
    pub page_ids: std::collections::HashSet<String>,
}

impl VaultRestoreLibrary {
    pub fn read(path: &Path) -> Result<Self, LibraryError> {
        let conn = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let backup_identity = conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'credential_backup_identity'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        let mut stmt = conn.prepare("SELECT library_id FROM pages")?;
        let page_ids = stmt
            .query_map([], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        Ok(Self {
            backup_identity,
            page_ids,
        })
    }
}

pub fn backup_connection(src: &Connection, dest_path: &Path) -> Result<(), LibraryError> {
    if let Some(parent) = dest_path.parent() {
        ensure_private_dir(parent)?;
    }
    create_private_file(dest_path)?;
    set_private_file_perms(dest_path)?;
    let mut dest = Connection::open(dest_path)?;
    let backup = Backup::new(src, &mut dest)?;
    backup.run_to_completion(100, Duration::from_millis(5), None)?;
    set_private_file_perms(dest_path)?;
    Ok(())
}

fn prune_backups(backup_dir: &Path, prefix: &str, retain: usize) -> Result<(), LibraryError> {
    if retain == 0 {
        return Ok(());
    }
    let mut files: Vec<PathBuf> = fs::read_dir(backup_dir)?
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .filter(|path| {
            path.is_file()
                && path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|name| name.starts_with(prefix) && name.ends_with(".db"))
        })
        .collect();
    files.sort();
    if files.len() > retain {
        let remove_count = files.len() - retain;
        for old in files.into_iter().take(remove_count) {
            let _ = fs::remove_file(old);
        }
    }
    Ok(())
}

pub fn ensure_private_dir(path: &Path) -> Result<(), LibraryError> {
    if !path.exists() {
        fs::create_dir_all(path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(())
}

pub fn create_private_file(path: &Path) -> Result<bool, LibraryError> {
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    match opts.open(path) {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(err) => Err(err.into()),
    }
}

pub fn set_private_file_perms(path: &Path) -> Result<(), LibraryError> {
    // Windows relies on the owner-only ACL inherited from %LOCALAPPDATA%.
    #[cfg(not(unix))]
    let _ = path;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

/// Copies the database at `from` to `to`. An existing `to` is replaced only
/// with `force`, after a rotated backup whose path is returned.
pub fn migrate_db(from: &Path, to: &Path, force: bool) -> Result<Option<PathBuf>, LibraryError> {
    if !from.is_file() {
        return Err(LibraryError::Other(format!(
            "Source database not found: {}",
            from.display()
        )));
    }
    if matches!(
        (fs::canonicalize(from), fs::canonicalize(to)),
        (Ok(a), Ok(b)) if a == b
    ) {
        return Err(LibraryError::Other(
            "Source and destination database paths are identical.".into(),
        ));
    }
    if to.exists() && !force {
        return Err(LibraryError::Other(format!(
            "Destination database already exists at {}. Pass --force to replace it (a backup will be saved first).",
            to.display()
        )));
    }
    let source_lib = Library::open(from, None, None)?;
    let mut backup = None;
    if to.exists()
        && let Some(parent) = to.parent()
    {
        let backups_dir = parent.join("backups");
        let existing = Library::open(to, None, Some(&backups_dir))?;
        backup = Some(existing.create_rotated_backup(
            &backups_dir,
            crate::paths::DEFAULT_BACKUP_RETENTION,
            None,
        )?);
    }
    source_lib.backup_to(to)?;
    Library::open(to, None, None)?;
    Ok(backup)
}

fn generate_token() -> Result<String, LibraryError> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|err| LibraryError::Other(format!("Failed to generate session token: {err}")))?;
    let mut out = String::with_capacity(64);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_malformed_document_is_rejected_without_changing_tables() {
        let dir = tempfile::TempDir::new().unwrap();
        let seed = crate::model::normalize_library(
            json!({
                "schemaVersion": 1,
                "groups": [],
                "tabs": [{ "title": "Kept", "url": "https://example.test/", "category": "Docs", "groupId": -1, "tags": [] }]
            }),
            None,
        )
        .unwrap();
        let mut library = Library::open(&dir.path().join("lib.db"), Some(seed), None).unwrap();
        let state = library.read().unwrap();
        let before = state.data.clone();

        let mut malformed = before.clone();
        malformed.tabs[0].tags = vec![" ".into()];
        let err = library.save(&malformed, &state.version).unwrap_err();

        assert!(matches!(err, LibraryError::Validation(_)), "{err}");
        assert_eq!(library.read().unwrap().data, before);
    }
}
