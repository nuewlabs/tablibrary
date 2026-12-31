// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

//! Organize runs and their answers. They live outside the library document,
//! so they never change its revision or appear in its snapshots.

use super::{Library, now_iso_utc};
use crate::model::LibraryError;
use jiff::{SignedDuration, Timestamp};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// How long an unfinished run is kept.
const RUN_LIFETIME_DAYS: i64 = 30;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RunKind {
    /// Handed to an AI batch by batch. One is open at a time.
    Batches,
    /// A finished plan an AI app sent for review.
    Plan,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    /// The category as the AI wrote it; `None` when nothing fits.
    #[serde(default)]
    pub category: Option<String>,
    /// `None` leaves the page's tags alone.
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub remove: bool,
    /// Library ID of the page this one repeats.
    #[serde(default)]
    pub duplicate_of: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
}

/// One page in a run, with the category and tags the AI saw.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunPage {
    pub position: i64,
    pub batch: i64,
    pub workspace_id: String,
    pub library_id: String,
    pub category: String,
    pub tags: Vec<String>,
    pub answer: Option<Answer>,
}

/// A local category the AI said means the same as a shared one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SameName {
    pub workspace_id: String,
    pub name: String,
    pub shared: String,
}

#[derive(Debug, Clone)]
pub struct Run {
    pub id: String,
    pub kind: RunKind,
    pub created_at: String,
    pub note: String,
    pub pages: Vec<RunPage>,
    pub same_names: Vec<SameName>,
}

fn json_column<T: serde::de::DeserializeOwned>(row: &Row, idx: usize) -> rusqlite::Result<T> {
    let raw: String = row.get(idx)?;
    serde_json::from_str(&raw).map_err(|err| {
        rusqlite::Error::FromSqlConversionFailure(idx, rusqlite::types::Type::Text, Box::new(err))
    })
}

fn load_run(conn: &Connection, id: &str) -> Result<Option<Run>, LibraryError> {
    let Some(mut run) = conn
        .query_row(
            "SELECT id, kind, created_at, note FROM organize_runs WHERE id = ?1",
            params![id],
            |row| {
                Ok(Run {
                    id: row.get(0)?,
                    kind: if row.get::<_, String>(1)? == "plan" {
                        RunKind::Plan
                    } else {
                        RunKind::Batches
                    },
                    created_at: row.get(2)?,
                    note: row.get(3)?,
                    pages: Vec::new(),
                    same_names: Vec::new(),
                })
            },
        )
        .optional()?
    else {
        return Ok(None);
    };
    run.pages = conn
        .prepare(
            "SELECT position, batch, workspace_id, library_id, category, tags, COALESCE(answer, 'null')
             FROM organize_pages WHERE run_id = ?1 ORDER BY position",
        )?
        .query_map(params![id], |row| {
            Ok(RunPage {
                position: row.get(0)?,
                batch: row.get(1)?,
                workspace_id: row.get(2)?,
                library_id: row.get(3)?,
                category: row.get(4)?,
                tags: json_column(row, 5)?,
                answer: json_column(row, 6)?,
            })
        })?
        .collect::<Result<_, _>>()?;
    run.same_names = conn
        .prepare("SELECT workspace_id, name, shared FROM organize_same_names WHERE run_id = ?1")?
        .query_map(params![id], |row| {
            Ok(SameName {
                workspace_id: row.get(0)?,
                name: row.get(1)?,
                shared: row.get(2)?,
            })
        })?
        .collect::<Result<_, _>>()?;
    Ok(Some(run))
}

/// Adds a run in the caller's transaction; migrations use it too.
pub(super) fn insert_run(tx: &Transaction, run: &Run) -> Result<(), LibraryError> {
    let kind = match run.kind {
        RunKind::Batches => "batches",
        RunKind::Plan => "plan",
    };
    tx.execute(
        "INSERT INTO organize_runs (id, kind, created_at, note) VALUES (?1, ?2, ?3, ?4)",
        params![run.id, kind, run.created_at, run.note],
    )?;
    let mut stmt = tx.prepare(
        "INSERT INTO organize_pages
         (run_id, position, batch, workspace_id, library_id, category, tags, answer)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    )?;
    for page in &run.pages {
        stmt.execute(params![
            run.id,
            page.position,
            page.batch,
            page.workspace_id,
            page.library_id,
            page.category,
            serde_json::to_string(&page.tags)?,
            page.answer
                .as_ref()
                .map(serde_json::to_string)
                .transpose()?,
        ])?;
    }
    Ok(())
}

/// The AI app that connected last, kept only in this database.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiClient {
    pub name: String,
    pub connected_at: String,
}

impl Library {
    pub fn record_ai_client(&mut self, name: &str) -> Result<(), LibraryError> {
        let client = AiClient {
            name: name.to_string(),
            connected_at: now_iso_utc(),
        };
        self.conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('ai_client', ?1)",
            params![serde_json::to_string(&client)?],
        )?;
        Ok(())
    }

    pub fn last_ai_client(&self) -> Result<Option<AiClient>, LibraryError> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'ai_client'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        Ok(raw.map(|raw| serde_json::from_str(&raw)).transpose()?)
    }

    fn runs_tx(&mut self) -> Result<Transaction<'_>, LibraryError> {
        Ok(self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?)
    }

    /// Saves a new run. Only one batch run is open at a time: `replace`
    /// discards the open one, otherwise this is a conflict.
    pub fn create_run(
        &mut self,
        kind: RunKind,
        note: &str,
        pages: Vec<RunPage>,
        replace: bool,
    ) -> Result<Run, LibraryError> {
        let run = Run {
            id: Uuid::new_v4().to_string(),
            kind,
            created_at: now_iso_utc(),
            note: note.to_string(),
            pages,
            same_names: Vec::new(),
        };
        let tx = self.runs_tx()?;
        if kind == RunKind::Batches {
            if replace {
                tx.execute("DELETE FROM organize_runs WHERE kind = 'batches'", [])?;
            }
            let open: i64 = tx.query_row(
                "SELECT COUNT(*) FROM organize_runs WHERE kind = 'batches'",
                [],
                |row| row.get(0),
            )?;
            if open > 0 {
                return Err(LibraryError::Conflict(
                    "Another organize run is open. Resume or discard it first.".into(),
                ));
            }
        }
        insert_run(&tx, &run)?;
        tx.commit()?;
        Ok(run)
    }

    /// Every kept run, newest first, after dropping expired ones.
    pub fn runs(&mut self) -> Result<Vec<Run>, LibraryError> {
        let cutoff = (Timestamp::now() - SignedDuration::from_hours(24 * RUN_LIFETIME_DAYS))
            .strftime("%Y-%m-%dT%H:%M:%S%.3fZ")
            .to_string();
        let tx = self.conn.transaction()?;
        tx.execute(
            "DELETE FROM organize_runs WHERE created_at < ?1
             OR id NOT IN (SELECT run_id FROM organize_pages)",
            params![cutoff],
        )?;
        let ids: Vec<String> = tx
            .prepare("SELECT id FROM organize_runs ORDER BY created_at DESC, rowid DESC")?
            .query_map([], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        let mut runs = Vec::new();
        for id in ids {
            runs.extend(load_run(&tx, &id)?);
        }
        tx.commit()?;
        Ok(runs)
    }

    pub fn run(&mut self, id: &str) -> Result<Run, LibraryError> {
        load_run(&self.conn, id)?.ok_or_else(|| {
            LibraryError::NotFound("This organize run was finished or discarded.".into())
        })
    }

    pub fn save_answers(
        &mut self,
        run_id: &str,
        answers: &[(i64, Answer)],
        same_names: &[SameName],
    ) -> Result<(), LibraryError> {
        let tx = self.runs_tx()?;
        for (position, answer) in answers {
            tx.execute(
                "UPDATE organize_pages SET answer = ?3
                 WHERE run_id = ?1 AND position = ?2 AND answer IS NULL",
                params![run_id, position, serde_json::to_string(answer)?],
            )?;
        }
        for same in same_names {
            tx.execute(
                "INSERT OR REPLACE INTO organize_same_names (run_id, workspace_id, name, shared)
                 SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM organize_runs WHERE id = ?1)",
                params![run_id, same.workspace_id, same.name, same.shared],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Takes a library's pages out of every run, for one now kept out of AI.
    pub fn drop_from_runs(&mut self, workspace_id: &str) -> Result<(), LibraryError> {
        let tx = self.runs_tx()?;
        tx.execute(
            "DELETE FROM organize_pages WHERE workspace_id = ?1",
            params![workspace_id],
        )?;
        tx.execute(
            "DELETE FROM organize_same_names WHERE workspace_id = ?1",
            params![workspace_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn delete_run(&mut self, id: &str) -> Result<(), LibraryError> {
        let affected = self
            .conn
            .execute("DELETE FROM organize_runs WHERE id = ?1", params![id])?;
        if affected == 0 {
            return Err(LibraryError::NotFound(
                "This organize run was finished or discarded.".into(),
            ));
        }
        Ok(())
    }
}
