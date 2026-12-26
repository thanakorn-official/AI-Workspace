//! The shared notes of each project: what agents learned, for the next ones to read.

use noah_core::project_key;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{Result, Store, now};

/// Notes a project keeps; older ones are removed as new ones arrive.
const KEEP: u32 = 80;

/// A file a note is about, and what it held when the note was written.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct NoteFile {
    pub path: String,
    pub hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SharedNote {
    #[ts(type = "number")]
    pub id: i64,
    /// The run it was written in.
    pub session_id: String,
    /// The task it came from; `None` for one the Orchestrator left while planning.
    pub task_id: Option<String>,
    /// The title of that task.
    pub source: String,
    pub text: String,
    pub files: Vec<NoteFile>,
    pub created_at: String,
}

/// A note to save.
pub struct NewNote {
    pub text: String,
    pub files: Vec<NoteFile>,
}

impl Store {
    /// The notes of a project, newest first.
    pub fn shared_notes(&self, project: &str) -> Result<Vec<SharedNote>> {
        let mut statement = self.connection.prepare(
            "SELECT id, session_id, task_id, source, text, files_json, created_at FROM shared_notes WHERE project_key = ?1 ORDER BY id DESC",
        )?;
        let rows = statement.query_map([project_key(project)], |row| {
            Ok(SharedNote {
                id: row.get(0)?,
                session_id: row.get(1)?,
                task_id: row.get(2)?,
                source: row.get(3)?,
                text: row.get(4)?,
                files: serde_json::from_str(&row.get::<_, String>(5)?).unwrap_or_default(),
                created_at: row.get(6)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Adds notes in the order given. One that says the same as an older one replaces it.
    pub fn add_shared_notes(
        &mut self,
        project: &str,
        session_id: &str,
        task_id: Option<&str>,
        source: &str,
        notes: &[NewNote],
    ) -> Result<()> {
        let key = project_key(project);
        let transaction = self.connection.transaction()?;
        for note in notes {
            transaction.execute(
                "DELETE FROM shared_notes WHERE project_key = ?1 AND text = ?2",
                params![key, note.text],
            )?;
            transaction.execute(
                "INSERT INTO shared_notes(project_key, session_id, task_id, source, text, files_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![key, session_id, task_id, source, note.text, serde_json::to_string(&note.files)?, now()],
            )?;
        }
        transaction.execute(
            "DELETE FROM shared_notes WHERE project_key = ?1 AND id NOT IN (SELECT id FROM shared_notes WHERE project_key = ?1 ORDER BY id DESC LIMIT ?2)",
            params![key, KEEP],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn delete_shared_notes(&self, project: &str, ids: &[i64]) -> Result<()> {
        for id in ids {
            self.connection.execute(
                "DELETE FROM shared_notes WHERE project_key = ?1 AND id = ?2",
                params![project_key(project), id],
            )?;
        }
        Ok(())
    }

    /// Forgets what a run wrote down, when the run is undone.
    pub fn forget_run_notes(&self, session_id: &str) -> Result<()> {
        self.connection.execute(
            "DELETE FROM shared_notes WHERE session_id = ?1",
            [session_id],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notes_belong_to_a_project_and_the_oldest_make_room() {
        let mut store = Store::open_in_memory().unwrap();
        let note = |text: String| NewNote {
            text,
            files: vec![NoteFile {
                path: "a.ts".into(),
                hash: "1".into(),
            }],
        };
        let texts = |store: &Store, project: &str| -> Vec<String> {
            let notes = store.shared_notes(project).unwrap();
            notes.into_iter().map(|note| note.text).collect()
        };
        for n in 0..90 {
            let notes = [note(format!("note {n}"))];
            store
                .add_shared_notes("C:/a", "r1", None, "Plan", &notes)
                .unwrap();
        }
        assert_eq!(texts(&store, "c:\\A\\").len(), 80);
        store
            .add_shared_notes("C:/a", "r2", Some("t"), "Task", &[note("note 50".into())])
            .unwrap();
        let notes = store.shared_notes("C:/a").unwrap();
        assert_eq!(notes.len(), 80);
        assert_eq!((&*notes[0].text, &*notes[0].source), ("note 50", "Task"));
        assert_eq!(notes[0].files[0].path, "a.ts");
        assert!(texts(&store, "C:/b").is_empty());
        store.delete_shared_notes("C:/b", &[notes[0].id]).unwrap();
        assert_eq!(texts(&store, "C:/a").len(), 80, "another project's id");
        store.forget_run_notes("r1").unwrap();
        assert_eq!(texts(&store, "C:/a"), ["note 50"]);
    }
}
