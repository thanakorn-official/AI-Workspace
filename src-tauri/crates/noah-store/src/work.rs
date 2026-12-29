//! What the work of this program used: tokens by run, task and agent, and by each project's chat.

use rusqlite::params;
use serde::Serialize;
use ts_rs::TS;

use crate::{Result, Store};

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WorkUse {
    pub project_path: String,
    /// `None` for the project's chat.
    pub session_id: Option<String>,
    /// What the run was asked to do; empty for a chat.
    pub requirement: String,
    pub started_at: String,
    /// `None` for planning and the check of the whole.
    pub task_id: Option<String>,
    pub task_title: Option<String>,
    pub agent_id: Option<String>,
    #[ts(type = "number")]
    pub input: i64,
    #[ts(type = "number")]
    pub cache_write: i64,
    #[ts(type = "number")]
    pub cache_read: i64,
    /// With what the model thought.
    #[ts(type = "number")]
    pub output: i64,
    #[ts(type = "number")]
    pub thinking: i64,
}

fn sums(column: &str, path: &str) -> String {
    ["input", "cacheWrite", "cacheRead", "output", "thinking"]
        .map(|name| format!("COALESCE(SUM(json_extract({column}, '{path}.{name}')), 0)"))
        .join(", ")
}

impl Store {
    /// The last `days` days on this computer's clock, today included, or everything. Newest runs first.
    pub fn work_use(&self, days: Option<u32>) -> Result<Vec<WorkUse>> {
        let from: String = match days {
            Some(days) => self.connection.query_row(
                "SELECT strftime('%Y-%m-%dT%H:%M:%S', 'now', 'localtime', 'start of day', ?1, 'utc')",
                [format!("-{} days", days.saturating_sub(1))],
                |row| row.get(0),
            )?,
            None => String::new(),
        };
        // The words are looked for first: reading the JSON of every step an agent took is slow.
        let mut runs = self.connection.prepare(&format!(
            "WITH used(session_id, task, agent, input, cache_write, cache_read, output, thinking) AS (
               SELECT session_id, json_extract(payload_json, '$.task_id') AS task,
                      json_extract(payload_json, '$.agent_id') AS agent, {}
               FROM events
               WHERE type = 'agent.event' AND timestamp >= ?1 AND instr(payload_json, '\"tokens\"') > 0
                 AND json_extract(payload_json, '$.event.type') = 'tokens'
               GROUP BY session_id, task, agent)
             SELECT s.project_path, s.id, s.requirement, s.created_at, used.task, t.title, used.agent,
                    used.input, used.cache_write, used.cache_read, used.output, used.thinking
             FROM used
             JOIN sessions s ON s.id = used.session_id
             LEFT JOIN tasks t ON t.session_id = s.id AND t.task_id = used.task
             ORDER BY s.created_at DESC, s.id, used.task, used.agent",
            sums("payload_json", "$.event.tokens")
        ))?;
        let mut chats = self.connection.prepare(&format!(
            "SELECT p.path, NULL, '', MIN(m.created_at), NULL, NULL, NULL, {}
             FROM chat_messages m JOIN chats c ON c.id = m.chat_id JOIN projects p ON p.project_key = c.project_key
             WHERE m.created_at >= ?1 AND json_type(m.meta_json, '$.tokens') = 'object'
             GROUP BY p.path ORDER BY p.path",
            sums("m.meta_json", "$.tokens")
        ))?;
        let read = |row: &rusqlite::Row<'_>| {
            Ok(WorkUse {
                project_path: row.get(0)?,
                session_id: row.get(1)?,
                requirement: row.get(2)?,
                started_at: row.get(3)?,
                task_id: row.get(4)?,
                task_title: row.get(5)?,
                agent_id: row.get(6)?,
                input: row.get(7)?,
                cache_write: row.get(8)?,
                cache_read: row.get(9)?,
                output: row.get(10)?,
                thinking: row.get(11)?,
            })
        };
        let mut found = Vec::new();
        for statement in [&mut runs, &mut chats] {
            for row in statement.query_map(params![from], read)? {
                found.push(row?);
            }
        }
        Ok(found)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::NewSession;
    use serde_json::json;

    fn say(store: &Store, run: &str, task: Option<&str>, agent: &str, output: u32) {
        let tokens = json!({ "input": 10, "cacheWrite": 5, "cacheRead": 100, "output": output, "thinking": 1 });
        let event = json!({ "type": "agent", "session_id": run, "task_id": task, "agent_id": agent,
                            "event": { "type": "tokens", "tokens": tokens } });
        store.add_event(run, "agent.event", &event).unwrap();
    }

    #[test]
    fn tokens_are_summed_by_run_task_and_agent_and_by_chat() {
        let mut store = Store::open_in_memory().unwrap();
        store.add_project("C:/shop").unwrap();
        for id in ["r1", "r2"] {
            let new = NewSession {
                id,
                project_path: "C:/shop",
                requirement: "Build it",
                workflow_name: None,
                workflow: None,
            };
            store.create_session(&new).unwrap();
        }
        say(&store, "r1", None, "orchestrator", 1);
        say(&store, "r1", Some("t1"), "dev", 20);
        say(&store, "r1", Some("t1"), "dev", 30);
        say(&store, "r1", Some("t1"), "reviewer", 7);
        say(&store, "r2", None, "orchestrator", 2);
        // Words of an agent that only mention tokens count for nothing.
        let step = json!({ "type": "agent", "task_id": "t1", "agent_id": "dev",
                           "event": { "type": "step", "record": { "subject": "\"tokens\"", "output": 9 } } });
        store.add_event("r1", "agent.event", &step).unwrap();
        for meta in [json!({ "tokens": { "input": 3, "output": 4 } }), json!({})] {
            store
                .add_chat_message("c", Some("C:/shop"), "assistant", "hi", &meta)
                .unwrap();
        }
        let found = store.work_use(None).unwrap();
        assert_eq!(found.len(), 5);
        let dev = (found.iter())
            .find(|row| row.agent_id.as_deref() == Some("dev"))
            .unwrap();
        assert_eq!((dev.input, dev.cache_read, dev.output), (20, 200, 50));
        assert_eq!(dev.session_id.as_deref(), Some("r1"));
        let chat = found.last().unwrap();
        assert_eq!(
            (chat.session_id.as_deref(), chat.input, chat.output),
            (None, 3, 4)
        );

        store
            .connection
            .execute_batch(
                "UPDATE events SET timestamp = '2020-01-01T00:00:00Z' WHERE session_id = 'r1';
                 UPDATE chat_messages SET created_at = '2020-01-01T00:00:00Z'",
            )
            .unwrap();
        let today = store.work_use(Some(1)).unwrap();
        assert_eq!(today.len(), 1);
        assert_eq!(today[0].session_id.as_deref(), Some("r2"));
    }
}
