//! What the user keeps besides runs: workflows (per project) and Instant Chat messages.

use noah_core::project_key;
use noah_core::workflow::WorkflowDefinition;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{Result, Store, StoreError, now};

/// Messages a chat keeps; older ones are removed as new ones arrive.
const CHAT_KEEP: u32 = 200;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChatMessage {
    pub id: String,
    /// "user", "assistant" or "error".
    pub role: String,
    pub text: String,
    /// Who answered: CLI, model, effort and a suggested task, when there was one.
    #[ts(type = "Record<string, unknown>")]
    pub meta: serde_json::Value,
    pub created_at: String,
}

fn message_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|time| time.as_nanos())
        .unwrap_or_default();
    format!("m{nanos:x}-{}", COUNTER.fetch_add(1, Ordering::Relaxed))
}

impl Store {
    // ----- workflows

    /// The project's workflows, by name. One that no longer reads (written by a newer NOAH, say)
    /// is left out rather than failing the list.
    pub fn workflows(&self, project: &str) -> Result<Vec<WorkflowDefinition>> {
        let mut statement = self
            .connection
            .prepare("SELECT definition_json FROM workflows WHERE project_key = ?1")?;
        let rows = statement.query_map([project_key(project)], |row| row.get::<_, String>(0))?;
        let mut workflows: Vec<WorkflowDefinition> = Vec::new();
        for row in rows {
            if let Ok(workflow) = serde_json::from_str(&row?) {
                workflows.push(workflow);
            }
        }
        workflows.sort_by_key(|workflow| workflow.name.to_lowercase());
        Ok(workflows)
    }

    pub fn workflow(&self, project: &str, id: &str) -> Result<Option<WorkflowDefinition>> {
        Ok(self
            .workflows(project)?
            .into_iter()
            .find(|workflow| workflow.id == id))
    }

    /// Saves a workflow as drawn; it may still have problems (the editor lists them). A run only
    /// starts from a workflow without problems.
    pub fn save_workflow(&self, project: &str, workflow: &WorkflowDefinition) -> Result<()> {
        if workflow.id.is_empty() || workflow.id.len() > 60 || workflow.nodes.len() > 100 {
            return Err(StoreError::Invalid(
                "the workflow is too large or has no id".into(),
            ));
        }
        self.connection.execute(
            "INSERT INTO workflows(project_key, id, definition_json, updated_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(project_key, id) DO UPDATE SET definition_json = excluded.definition_json, updated_at = excluded.updated_at",
            params![project_key(project), workflow.id, serde_json::to_string(workflow)?, now()],
        )?;
        Ok(())
    }

    pub fn delete_workflow(&self, project: &str, id: &str) -> Result<()> {
        self.connection.execute(
            "DELETE FROM workflows WHERE project_key = ?1 AND id = ?2",
            params![project_key(project), id],
        )?;
        Ok(())
    }

    // ----- Instant Chat

    /// The newest `limit` messages of a chat, oldest first.
    pub fn chat_messages(&self, chat: &str, limit: u32) -> Result<Vec<ChatMessage>> {
        let mut statement = self.connection.prepare(
            "SELECT id, role, text, meta_json, created_at FROM (
               SELECT rowid AS position, id, role, text, meta_json, created_at FROM chat_messages
               WHERE chat_id = ?1 ORDER BY rowid DESC LIMIT ?2
             ) ORDER BY position",
        )?;
        let rows = statement.query_map(params![chat, limit], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })?;
        let mut messages = Vec::new();
        for row in rows {
            let (id, role, text, meta, created_at) = row?;
            messages.push(ChatMessage {
                id,
                role,
                text,
                meta: serde_json::from_str(&meta).unwrap_or(serde_json::Value::Null),
                created_at,
            });
        }
        Ok(messages)
    }

    pub fn add_chat_message(
        &mut self,
        chat: &str,
        project: Option<&str>,
        role: &str,
        text: &str,
        meta: &serde_json::Value,
    ) -> Result<ChatMessage> {
        if !["user", "assistant", "error"].contains(&role) {
            return Err(StoreError::Invalid(format!("unknown chat role '{role}'")));
        }
        let time = now();
        let message = ChatMessage {
            id: message_id(),
            role: role.into(),
            text: text.chars().take(100_000).collect(),
            meta: meta.clone(),
            created_at: time.clone(),
        };
        let transaction = self.connection.transaction()?;
        transaction.execute(
            "INSERT INTO chats(id, kind, project_key, created_at, updated_at) VALUES (?1, 'instant', ?2, ?3, ?3)
             ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, project_key = COALESCE(excluded.project_key, chats.project_key)",
            params![chat, project.map(project_key), time],
        )?;
        transaction.execute(
            "INSERT INTO chat_messages(id, chat_id, role, text, meta_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![message.id, chat, message.role, message.text, serde_json::to_string(meta)?, time],
        )?;
        transaction.execute(
            "DELETE FROM chat_messages WHERE chat_id = ?1 AND rowid NOT IN
               (SELECT rowid FROM chat_messages WHERE chat_id = ?1 ORDER BY rowid DESC LIMIT ?2)",
            params![chat, CHAT_KEEP],
        )?;
        transaction.commit()?;
        Ok(message)
    }

    /// Deletes a chat and its messages.
    pub fn clear_chat(&self, chat: &str) -> Result<()> {
        self.connection
            .execute("DELETE FROM chat_messages WHERE chat_id = ?1", [chat])?;
        self.connection
            .execute("DELETE FROM chats WHERE id = ?1", [chat])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use noah_core::workflow::Viewport;

    fn workflow(id: &str, name: &str) -> WorkflowDefinition {
        WorkflowDefinition {
            id: id.into(),
            name: name.into(),
            version: 1,
            nodes: Vec::new(),
            edges: Vec::new(),
            viewport: Viewport::default(),
        }
    }

    #[test]
    fn workflows_belong_to_their_project() {
        let store = Store::open_in_memory().unwrap();
        store
            .save_workflow("C:/a", &workflow("w1", "Beta"))
            .unwrap();
        store
            .save_workflow("C:/a", &workflow("w2", "alpha"))
            .unwrap();
        store
            .save_workflow("C:/b", &workflow("w3", "Other"))
            .unwrap();
        let names: Vec<String> = store
            .workflows("c:\\A")
            .unwrap()
            .into_iter()
            .map(|w| w.name)
            .collect();
        assert_eq!(names, vec!["alpha", "Beta"]);
        store
            .save_workflow("C:/a", &workflow("w1", "Beta 2"))
            .unwrap();
        assert_eq!(
            store.workflow("C:/a", "w1").unwrap().unwrap().name,
            "Beta 2"
        );
        store.delete_workflow("C:/a", "w1").unwrap();
        assert!(store.workflow("C:/a", "w1").unwrap().is_none());
        assert_eq!(store.workflows("C:/b").unwrap().len(), 1);
    }

    #[test]
    fn a_stored_workflow_that_no_longer_reads_is_left_out_not_an_error() {
        let mut store = Store::open_in_memory().unwrap();
        store
            .save_workflow("C:/a", &workflow("good", "Good"))
            .unwrap();
        store
            .connection_mut()
            .execute(
                "INSERT INTO workflows(project_key, id, definition_json, updated_at) VALUES (?1, 'bad', '{\"id\":\"bad\"}', 't')",
                [project_key("C:/a")],
            )
            .unwrap();
        let ids: Vec<String> = store
            .workflows("C:/a")
            .unwrap()
            .into_iter()
            .map(|w| w.id)
            .collect();
        assert_eq!(ids, vec!["good"]);
        assert!(store.workflow("C:/a", "bad").unwrap().is_none());
    }

    #[test]
    fn a_run_keeps_the_workflow_it_followed() {
        let store = Store::open_in_memory().unwrap();
        let mut followed = workflow("w1", "Flow");
        followed.version = 3;
        store
            .create_session(&crate::NewSession {
                id: "s1",
                project_path: "C:/a",
                requirement: "Do it",
                workflow_name: Some("Flow"),
                workflow: Some(&followed),
            })
            .unwrap();
        // Editing the workflow later does not change what the run followed.
        store
            .save_workflow("C:/a", &workflow("w1", "Flow, edited"))
            .unwrap();
        let session = store.session("s1").unwrap().unwrap();
        assert_eq!(session.workflow, Some(followed));
        assert_eq!(session.workflow_name.as_deref(), Some("Flow"));
    }

    #[test]
    fn chats_keep_order_and_trim_old_messages() {
        let mut store = Store::open_in_memory().unwrap();
        for index in 0..(CHAT_KEEP + 5) {
            store
                .add_chat_message(
                    "instant",
                    Some("C:/a"),
                    "user",
                    &format!("m{index}"),
                    &serde_json::json!({}),
                )
                .unwrap();
        }
        let all = store.chat_messages("instant", 1_000).unwrap();
        assert_eq!(all.len(), CHAT_KEEP as usize);
        assert_eq!(all.first().unwrap().text, "m5");
        assert_eq!(all.last().unwrap().text, format!("m{}", CHAT_KEEP + 4));
        let last_two = store.chat_messages("instant", 2).unwrap();
        assert_eq!(
            last_two.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(),
            vec![format!("m{}", CHAT_KEEP + 3), format!("m{}", CHAT_KEEP + 4)]
        );
        assert!(
            store
                .add_chat_message("instant", None, "system", "x", &serde_json::json!({}))
                .is_err()
        );
        store.clear_chat("instant").unwrap();
        assert!(store.chat_messages("instant", 10).unwrap().is_empty());
    }
}
