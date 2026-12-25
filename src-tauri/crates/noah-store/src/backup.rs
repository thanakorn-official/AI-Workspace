//! Copies of the whole store: backups the user can restore, one made on its own before the
//! database is updated to a new version, and a JSON export that any program can read.

use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use ts_rs::TS;

use crate::{MIGRATIONS, Result, Store, StoreError, now};

/// What a backup file holds, read without changing it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BackupInfo {
    #[ts(type = "string")]
    pub path: PathBuf,
    #[ts(type = "number")]
    pub schema_version: i64,
    #[ts(type = "number")]
    pub runs: i64,
    #[ts(type = "number")]
    pub workflows: i64,
    #[ts(type = "number")]
    pub bytes: u64,
}

fn io(path: &Path, source: std::io::Error) -> StoreError {
    StoreError::Io {
        path: path.display().to_string(),
        source,
    }
}

/// The same path with `suffix` added to its file name.
fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(suffix);
    path.with_file_name(name)
}

/// Writes a consistent copy of `connection`'s database to `target` (replacing it), through a
/// temporary file so a half-written copy never has the final name.
fn copy_database(connection: &Connection, target: &Path) -> Result<()> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|source| io(parent, source))?;
    }
    let partial = with_suffix(target, ".partial");
    let _ = std::fs::remove_file(&partial);
    let text = partial
        .to_str()
        .ok_or_else(|| StoreError::Invalid("The backup path is not valid text.".into()))?;
    connection.execute("VACUUM INTO ?1", [text])?;
    std::fs::rename(&partial, target).map_err(|source| {
        let _ = std::fs::remove_file(&partial);
        io(target, source)
    })
}

fn schema_version_of(connection: &Connection) -> Result<i64> {
    let has_table: bool = connection
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
            [],
            |_| Ok(true),
        )
        .optional()?
        .unwrap_or(false);
    if !has_table {
        return Ok(0);
    }
    Ok(connection.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
        [],
        |row| row.get(0),
    )?)
}

impl Store {
    /// Saves a copy of everything to `target`. The live database is never the target.
    pub fn backup_to(&self, target: &Path) -> Result<()> {
        if let Some(live) = self.connection.path().filter(|path| !path.is_empty()) {
            let same = |a: &Path, b: &Path| match (a.canonicalize(), b.canonicalize()) {
                (Ok(a), Ok(b)) => a == b,
                _ => false,
            };
            let live = Path::new(live);
            let names = ["", "-wal", "-shm", "-journal"];
            if names
                .iter()
                .any(|suffix| same(target, &with_suffix(live, suffix)))
            {
                return Err(StoreError::Invalid(
                    "A backup cannot replace AI Workspace's own database.".into(),
                ));
            }
        }
        copy_database(&self.connection, target)
    }

    /// Everything in the store as JSON, table by table. Columns that hold JSON are given as JSON.
    /// NOAH keeps no passwords, keys or sign-in tokens, so there are none to leave out.
    pub fn export_json(&self, app_version: &str) -> Result<Value> {
        let mut tables = Map::new();
        let names: Vec<String> = {
            let mut statement = self.connection.prepare(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
            )?;
            statement
                .query_map([], |row| row.get(0))?
                .collect::<std::result::Result<_, _>>()?
        };
        for name in names {
            let mut statement = self
                .connection
                .prepare(&format!("SELECT * FROM \"{}\"", name.replace('"', "\"\"")))?;
            let columns: Vec<String> = statement.column_names().map(String::from).collect();
            let mut rows = statement.query([])?;
            let mut list = Vec::new();
            while let Some(row) = rows.next()? {
                let mut object = Map::new();
                for (index, column) in columns.iter().enumerate() {
                    use rusqlite::types::ValueRef;
                    let value = match row.get_ref(index)? {
                        ValueRef::Null => Value::Null,
                        ValueRef::Integer(number) => json!(number),
                        ValueRef::Real(number) => json!(number),
                        ValueRef::Text(bytes) => {
                            let text = String::from_utf8_lossy(bytes).into_owned();
                            if column.ends_with("_json") {
                                serde_json::from_str(&text).unwrap_or(Value::String(text))
                            } else {
                                Value::String(text)
                            }
                        }
                        ValueRef::Blob(bytes) => json!({ "bytes": bytes.len() }),
                    };
                    object.insert(column.clone(), value);
                }
                list.push(Value::Object(object));
            }
            tables.insert(name, Value::Array(list));
        }
        Ok(json!({
            "format": "noah-export",
            "formatVersion": 1,
            "appVersion": app_version,
            "schemaVersion": self.schema_version()?,
            "exportedAt": now(),
            "tables": tables,
        }))
    }
}

/// Opens a backup read-only and checks it: SQLite finds no damage, NOAH 2 made it, and it is not
/// from a newer NOAH than this one.
pub fn inspect_backup(path: &Path) -> Result<BackupInfo> {
    let bytes = std::fs::metadata(path)
        .map_err(|source| io(path, source))?
        .len();
    let not_noah = || StoreError::Invalid("This file is not an AI Workspace backup.".into());
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let check: String = connection
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .map_err(|_| not_noah())?;
    if check != "ok" {
        return Err(StoreError::Invalid(format!(
            "The backup is damaged: {check}"
        )));
    }
    let version = schema_version_of(&connection).map_err(|_| not_noah())?;
    if version == 0 {
        return Err(not_noah());
    }
    if version > MIGRATIONS.len() as i64 {
        return Err(StoreError::Invalid(
            "This backup was made by a newer AI Workspace. Update AI Workspace first.".into(),
        ));
    }
    let count = |table: &str| -> Result<i64> {
        connection
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .map_err(|_| not_noah())
    };
    Ok(BackupInfo {
        path: path.to_path_buf(),
        schema_version: version,
        runs: count("sessions")?,
        workflows: count("workflows")?,
        bytes,
    })
}

/// Puts the backup at `backup` in place of the database at `live`. Every connection to `live` must
/// be closed first. Opening `live` afterwards brings an older backup up to date.
pub fn replace_with_backup(backup: &Path, live: &Path) -> Result<()> {
    inspect_backup(backup)?;
    let incoming = with_suffix(live, ".restoring");
    let _ = std::fs::remove_file(&incoming);
    std::fs::copy(backup, &incoming).map_err(|source| io(&incoming, source))?;
    // The old database's write-ahead files must not be applied to the restored one.
    for suffix in ["-wal", "-shm"] {
        let side = with_suffix(live, suffix);
        if side.exists() {
            std::fs::remove_file(&side).map_err(|source| io(&side, source))?;
        }
    }
    std::fs::rename(&incoming, live).map_err(|source| {
        let _ = std::fs::remove_file(&incoming);
        io(live, source)
    })
}

/// Before migrations change an existing database, copies it to `backups/` next to it.
pub(crate) fn backup_before_update(
    connection: &Connection,
    path: &Path,
) -> Result<Option<PathBuf>> {
    let version = schema_version_of(connection)?;
    if version == 0 || version >= MIGRATIONS.len() as i64 {
        return Ok(None);
    }
    let stamp: String = now()
        .chars()
        .filter(char::is_ascii_digit)
        .take(14)
        .collect();
    let target = path
        .parent()
        .unwrap_or(Path::new("."))
        .join("backups")
        .join(format!("noah-v{version}-before-update-{stamp}.sqlite"));
    copy_database(connection, &target)?;
    Ok(Some(target))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::NewSession;

    fn store_with_a_run(path: &Path) -> Store {
        let store = Store::open(path).unwrap();
        store
            .create_session(&NewSession {
                id: "s1",
                project_path: "C:/a",
                requirement: "Kept",
                workflow_name: None,
                workflow: None,
            })
            .unwrap();
        store
    }

    #[test]
    fn a_backup_restores_everything_and_the_old_data_is_gone() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("noah.sqlite");
        let backup = dir.path().join("copies").join("backup.sqlite");
        let store = store_with_a_run(&live);
        store.backup_to(&backup).unwrap();
        let info = inspect_backup(&backup).unwrap();
        assert_eq!(info.runs, 1);
        assert_eq!(info.schema_version, MIGRATIONS.len() as i64);

        store
            .create_session(&NewSession {
                id: "s2",
                project_path: "C:/a",
                requirement: "After the backup",
                workflow_name: None,
                workflow: None,
            })
            .unwrap();
        drop(store);
        replace_with_backup(&backup, &live).unwrap();
        let restored = Store::open(&live).unwrap();
        assert!(restored.session("s1").unwrap().is_some());
        assert!(restored.session("s2").unwrap().is_none());
        // The backup itself is unchanged and can be used again.
        assert_eq!(inspect_backup(&backup).unwrap().runs, 1);
    }

    #[test]
    fn a_backup_never_replaces_the_live_database() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("noah.sqlite");
        let store = store_with_a_run(&live);
        let error = store.backup_to(&live).unwrap_err().to_string();
        assert!(error.contains("cannot replace"), "{error}");
        assert!(store.session("s1").unwrap().is_some());
    }

    #[test]
    fn files_that_are_not_good_backups_are_refused_and_nothing_changes() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("noah.sqlite");
        drop(store_with_a_run(&live));
        let before = std::fs::read(&live).unwrap();

        let text = dir.path().join("notes.sqlite");
        std::fs::write(&text, "just some text").unwrap();
        assert!(inspect_backup(&text).is_err());
        assert!(replace_with_backup(&text, &live).is_err());

        let other = dir.path().join("other.sqlite");
        Connection::open(&other)
            .unwrap()
            .execute_batch("CREATE TABLE things (a TEXT)")
            .unwrap();
        assert!(
            inspect_backup(&other)
                .unwrap_err()
                .to_string()
                .contains("not an AI Workspace backup")
        );

        let newer = dir.path().join("newer.sqlite");
        drop(store_with_a_run(&newer));
        Connection::open(&newer)
            .unwrap()
            .execute(
                "INSERT INTO schema_migrations(version, applied_at) VALUES (999, 'x')",
                [],
            )
            .unwrap();
        assert!(
            inspect_backup(&newer)
                .unwrap_err()
                .to_string()
                .contains("newer AI Workspace")
        );
        assert_eq!(std::fs::read(&live).unwrap(), before);
    }

    #[test]
    fn the_export_holds_every_table_with_json_as_json() {
        let store = store_with_a_run(&tempfile::tempdir().unwrap().path().join("n.sqlite"));
        store.set_setting("theme.test", &json!({ "a": 1 })).unwrap();
        let export = store.export_json("2.0.0-test").unwrap();
        assert_eq!(export["format"], "noah-export");
        assert_eq!(export["appVersion"], "2.0.0-test");
        let tables = export["tables"].as_object().unwrap();
        for table in [
            "sessions",
            "tasks",
            "events",
            "agents",
            "workflows",
            "chat_messages",
            "settings",
        ] {
            assert!(tables.contains_key(table), "{table}");
        }
        assert_eq!(tables["sessions"][0]["requirement"], "Kept");
        let setting = tables["settings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["key"] == "theme.test")
            .unwrap();
        assert_eq!(setting["value_json"], json!({ "a": 1 }));
        assert_eq!(tables["agents"].as_array().unwrap().len(), 15);
    }
}
