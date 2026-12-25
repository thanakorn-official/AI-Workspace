//! Brings history from NOAH 1.x (Electron) into the new store. The old files are only read: the
//! database is copied to a temporary folder first and the copy is opened, so nothing at the source
//! changes, not even SQLite's WAL bookkeeping. Running it again adds only what is missing.

use crate::{Result, Store, StoreError, now};
use noah_core::project_key;
use rusqlite::{Connection, OpenFlags, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use ts_rs::TS;

/// Where NOAH 1.x kept its data, normally `%APPDATA%/@noah/desktop`.
#[derive(Debug, Clone)]
pub struct LegacySources {
    pub data_dir: PathBuf,
}

impl LegacySources {
    pub fn database(&self) -> PathBuf {
        self.data_dir.join("noah.sqlite")
    }

    pub fn settings(&self) -> PathBuf {
        self.data_dir.join("settings.json")
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ImportCount {
    /// Rows found in the old data.
    pub found: u32,
    /// Rows added this time (rows already imported earlier are not added again).
    pub added: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ImportReport {
    pub source: String,
    pub sessions: ImportCount,
    pub tasks: ImportCount,
    pub events: ImportCount,
    pub project_memory: ImportCount,
    pub workflows: ImportCount,
    pub projects: ImportCount,
    pub accounts: ImportCount,
    /// Things that were skipped, and why.
    pub notes: Vec<String>,
}

fn complexity_group(value: Option<&str>) -> Option<&'static str> {
    match value? {
        "low" => Some("easy"),
        "medium" => Some("medium"),
        "high" => Some("hard"),
        _ => None,
    }
}

struct Snapshot {
    directory: PathBuf,
}

impl Drop for Snapshot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}

/// Copies the database and its WAL files so the copy, not the original, is opened.
fn snapshot(database: &Path) -> Result<(Snapshot, PathBuf)> {
    let stamp = time::OffsetDateTime::now_utc().unix_timestamp_nanos();
    let directory =
        std::env::temp_dir().join(format!("noah-import-{}-{stamp}", std::process::id()));
    std::fs::create_dir_all(&directory).map_err(|source| StoreError::Io {
        path: directory.display().to_string(),
        source,
    })?;
    let guard = Snapshot {
        directory: directory.clone(),
    };
    let copy = directory.join("noah.sqlite");
    for suffix in ["", "-wal", "-shm"] {
        let from = PathBuf::from(format!("{}{suffix}", database.display()));
        if from.exists() {
            let to = PathBuf::from(format!("{}{suffix}", copy.display()));
            std::fs::copy(&from, &to).map_err(|source| StoreError::Io {
                path: from.display().to_string(),
                source,
            })?;
        }
    }
    Ok((guard, copy))
}

fn has_table(connection: &Connection, table: &str) -> Result<bool> {
    Ok(connection.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [table],
        |row| row.get::<_, i64>(0),
    )? > 0)
}

fn has_column(connection: &Connection, table: &str, column: &str) -> Result<bool> {
    let mut statement = connection.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = statement
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(names.iter().any(|name| name == column))
}

pub fn import_legacy(store: &mut Store, sources: &LegacySources) -> Result<ImportReport> {
    let mut report = ImportReport {
        source: sources.data_dir.display().to_string(),
        ..ImportReport::default()
    };
    let database = sources.database();
    if database.exists() {
        let (_guard, copy) = snapshot(&database)?;
        let old = Connection::open_with_flags(
            &copy,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        import_database(store, &old, &mut report)?;
    } else {
        report.notes.push("No NOAH 1.x database was found.".into());
    }
    import_settings(store, &sources.settings(), &mut report)?;
    report
        .notes
        .push("Chats saved in NOAH 1.x are not imported yet.".into());
    store.connection_mut().execute(
        "INSERT INTO imports(source, imported_at, report_json) VALUES (?1, ?2, ?3)",
        params![report.source, now(), serde_json::to_string(&report)?],
    )?;
    Ok(report)
}

fn import_database(store: &mut Store, old: &Connection, report: &mut ImportReport) -> Result<()> {
    let has_path = has_table(old, "sessions")? && has_column(old, "sessions", "workspace_path")?;
    let has_workflow_name =
        has_table(old, "sessions")? && has_column(old, "sessions", "workflow_name")?;
    let transaction = store.connection_mut().transaction()?;

    if has_table(old, "sessions")? {
        let sql = format!(
            "SELECT id, requirement, status, plan_json, created_at, updated_at, {}, {} FROM sessions ORDER BY created_at",
            if has_path { "workspace_path" } else { "''" },
            if has_workflow_name {
                "workflow_name"
            } else {
                "NULL"
            },
        );
        let mut statement = old.prepare(&sql)?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, Option<String>>(7)?,
            ))
        })?;
        for row in rows {
            let (id, requirement, status, plan_json, created_at, updated_at, path, workflow_name) =
                row?;
            report.sessions.found += 1;
            report.sessions.added += transaction.execute(
                "INSERT OR IGNORE INTO sessions(id, project_key, project_path, requirement, status, plan_json, workflow_name, source, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'noah1', ?8, ?9)",
                params![id, project_key(&path), path, requirement, status, plan_json, workflow_name, created_at, updated_at],
            )? as u32;
        }
    }

    if has_table(old, "tasks")? {
        // NOAH 1.x kept only status per task; title, description and dependencies come from the plan.
        let mut plans = std::collections::HashMap::<String, Value>::new();
        {
            let mut statement = transaction.prepare("SELECT id, plan_json FROM sessions WHERE source = 'noah1' AND plan_json IS NOT NULL")?;
            for row in statement.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })? {
                let (id, plan) = row?;
                if let Ok(value) = serde_json::from_str::<Value>(&plan) {
                    plans.insert(id, value);
                }
            }
        }
        let mut statement = old.prepare(
            "SELECT session_id, task_id, status, detail, updated_at FROM tasks ORDER BY rowid",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, String>(4)?,
            ))
        })?;
        for row in rows {
            let (session_id, task_id, status, detail, updated_at) = row?;
            report.tasks.found += 1;
            let planned = plans
                .get(&session_id)
                .and_then(|plan| plan.get("tasks"))
                .and_then(Value::as_array)
                .and_then(|tasks| {
                    tasks.iter().find(|task| {
                        task.get("id").and_then(Value::as_str) == Some(task_id.as_str())
                    })
                });
            let text = |key: &str| {
                planned
                    .and_then(|task| task.get(key))
                    .and_then(Value::as_str)
                    .map(str::to_string)
            };
            let dependencies = planned
                .and_then(|task| task.get("dependencies"))
                .cloned()
                .unwrap_or(Value::Array(vec![]));
            report.tasks.added += transaction.execute(
                "INSERT OR IGNORE INTO tasks(session_id, task_id, assigned_agent_id, title, description, complexity, priority, status, detail, dependencies_json, created_at, updated_at)
                 SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11 WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ?1)",
                params![
                    session_id,
                    task_id,
                    text("assignedAgentId"),
                    text("title").unwrap_or_default(),
                    text("description").unwrap_or_default(),
                    complexity_group(text("complexity").as_deref()),
                    text("priority").unwrap_or_else(|| "normal".into()),
                    status,
                    detail.unwrap_or_default(),
                    serde_json::to_string(&dependencies)?,
                    updated_at,
                ],
            )? as u32;
        }
    }

    if has_table(old, "events")? {
        let mut statement = old.prepare(
            "SELECT id, session_id, type, timestamp, payload_json FROM events ORDER BY sequence",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })?;
        for row in rows {
            let (id, session_id, kind, timestamp, payload) = row?;
            report.events.found += 1;
            report.events.added += transaction.execute(
                "INSERT OR IGNORE INTO events(id, session_id, type, timestamp, payload_json)
                 SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ?2)",
                params![id, session_id, kind, timestamp, payload],
            )? as u32;
        }
    }

    if has_table(old, "project_memory")? {
        let mut statement =
            old.prepare("SELECT workspace_path, content, updated_at FROM project_memory")?;
        for row in statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })? {
            let (path, content, updated_at) = row?;
            report.project_memory.found += 1;
            report.project_memory.added += transaction.execute(
                "INSERT OR IGNORE INTO project_memory(project_key, content, updated_at) VALUES (?1, ?2, ?3)",
                params![project_key(&path), content, updated_at],
            )? as u32;
        }
    }

    if has_table(old, "workflows")? {
        let mut statement =
            old.prepare("SELECT workspace_path, id, definition_json, updated_at FROM workflows")?;
        for row in statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })? {
            let (path, id, definition, updated_at) = row?;
            report.workflows.found += 1;
            report.workflows.added += transaction.execute(
                "INSERT OR IGNORE INTO workflows(project_key, id, definition_json, updated_at) VALUES (?1, ?2, ?3, ?4)",
                params![project_key(&path), id, definition, updated_at],
            )? as u32;
        }
    }

    if has_table(old, "provider_configurations")? {
        // Only the saved account lists are useful; CLI session ids belonged to the old app.
        let mut statement = old.prepare(
            "SELECT key, value_json FROM provider_configurations WHERE key LIKE 'accounts.%'",
        )?;
        for row in statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })? {
            let (key, value) = row?;
            report.accounts.found += 1;
            report.accounts.added += transaction.execute(
                "INSERT OR IGNORE INTO settings(key, value_json, updated_at) VALUES (?1, ?2, ?3)",
                params![format!("noah1.{key}"), value, now()],
            )? as u32;
        }
    }

    transaction.commit()?;
    Ok(())
}

fn import_settings(store: &mut Store, path: &Path, report: &mut ImportReport) -> Result<()> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            report
                .notes
                .push("No NOAH 1.x settings file was found.".into());
            return Ok(());
        }
        Err(source) => {
            return Err(StoreError::Io {
                path: path.display().to_string(),
                source,
            });
        }
    };
    let settings: Value = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(_) => {
            report
                .notes
                .push("The NOAH 1.x settings file could not be read and was skipped.".into());
            return Ok(());
        }
    };
    let mut paths: Vec<String> = settings
        .get("recentProjects")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    // Run history may name folders that are no longer in the recent list; they are projects too.
    {
        let mut statement = store.connection_mut().prepare("SELECT DISTINCT project_path FROM sessions WHERE source = 'noah1' AND project_path <> ''")?;
        for row in statement.query_map([], |row| row.get::<_, String>(0))? {
            paths.push(row?);
        }
    }
    let mut seen = std::collections::HashSet::new();
    for path in paths {
        if !seen.insert(project_key(&path)) {
            continue;
        }
        report.projects.found += 1;
        report.projects.added += store.connection_mut().execute(
            "INSERT OR IGNORE INTO projects(project_key, path, added_at) VALUES (?1, ?2, ?3)",
            params![project_key(&path), path, now()],
        )? as u32;
    }
    if let Some(current) = settings.get("workspacePath").and_then(Value::as_str)
        && store.setting::<String>("project.current")?.is_none()
    {
        store.set_setting("project.current", current)?;
    }
    if let Some(days) = settings.get("historyRetentionDays").and_then(Value::as_u64)
        && store.setting::<u64>("history.retention_days")?.is_none()
    {
        store.set_setting("history.retention_days", &days)?;
    }
    Ok(())
}
