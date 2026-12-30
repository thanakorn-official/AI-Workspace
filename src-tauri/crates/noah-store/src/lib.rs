//! NOAH's local SQLite store. One file, WAL mode, ordered migrations that only ever add.

mod backup;
mod legacy;
mod library;
mod runs;
mod shared;
mod work;

pub use backup::{BackupInfo, inspect_backup, replace_with_backup};
pub use legacy::{ImportReport, LegacySources, import_legacy};
pub use library::ChatMessage;
pub use runs::{NewSession, SessionRow, TaskRow};
pub use shared::{NewNote, NoteFile, SharedNote};
pub use work::WorkUse;

use noah_core::agents::{AgentDefinition, default_agents, default_icon};
use noah_core::project_key;
use noah_core::teams::{DEFAULT_TEAM_ID, Team, TeamLevel, default_team, derived_groups};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::path::Path;
use ts_rs::TS;

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("database error: {0}")]
    Sql(#[from] rusqlite::Error),
    #[error("stored JSON could not be read: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid agent: {0}")]
    Agent(#[from] noah_core::agents::AgentError),
    #[error("{0}")]
    Invalid(String),
    #[error("could not read {path}: {source}")]
    Io {
        path: String,
        source: std::io::Error,
    },
}

pub type Result<T> = std::result::Result<T, StoreError>;

/// Each entry runs once, in order, inside a transaction. Never edit a shipped entry; add a new one.
const MIGRATIONS: &[&str] = &[
    // 1: projects, runs, tasks, ordered events.
    r#"
    CREATE TABLE projects (
      project_key TEXT PRIMARY KEY NOT NULL,
      path TEXT NOT NULL,
      added_at TEXT NOT NULL,
      last_opened_at TEXT
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY NOT NULL,
      project_key TEXT NOT NULL,
      project_path TEXT NOT NULL,
      requirement TEXT NOT NULL,
      status TEXT NOT NULL,
      plan_json TEXT,
      workflow_name TEXT,
      checkpoint_ref TEXT,
      source TEXT NOT NULL DEFAULT 'noah',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX sessions_project_updated_idx ON sessions(project_key, updated_at);
    CREATE TABLE tasks (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL,
      parent_task_id TEXT,
      assigned_agent_id TEXT,
      title TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      complexity TEXT,
      specialty TEXT,
      priority TEXT NOT NULL DEFAULT 'normal',
      status TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      dependencies_json TEXT NOT NULL DEFAULT '[]',
      attempt INTEGER NOT NULL DEFAULT 0,
      input_json TEXT,
      output_json TEXT,
      error_json TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (session_id, task_id)
    );
    CREATE INDEX tasks_session_status_idx ON tasks(session_id, status);
    -- One row per attempt that started: the engine claims an attempt here before running it, so the
    -- same attempt can never run twice.
    CREATE TABLE task_attempts (
      session_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      agent_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      outcome TEXT,
      PRIMARY KEY (session_id, task_id, attempt),
      FOREIGN KEY (session_id, task_id) REFERENCES tasks(session_id, task_id) ON DELETE CASCADE
    );
    CREATE TABLE events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX events_session_sequence_idx ON events(session_id, sequence);
    "#,
    // 2: agents and what they are doing now.
    r#"
    CREATE TABLE agents (
      id TEXT PRIMARY KEY NOT NULL,
      definition_json TEXT NOT NULL,
      agent_group TEXT NOT NULL,
      specialty TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      built_in INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX agents_group_idx ON agents(agent_group, specialty);
    CREATE TABLE agent_states (
      agent_id TEXT PRIMARY KEY NOT NULL,
      status TEXT NOT NULL,
      session_id TEXT,
      task_id TEXT,
      updated_at TEXT NOT NULL
    );
    "#,
    // 3: project memory, workflows, chats, settings and import history.
    r#"
    CREATE TABLE project_memory (
      project_key TEXT PRIMARY KEY NOT NULL,
      content TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE workflows (
      project_key TEXT NOT NULL,
      id TEXT NOT NULL,
      definition_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_key, id)
    );
    CREATE TABLE chats (
      id TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('workspace', 'instant')),
      project_key TEXT,
      title TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE chat_messages (
      id TEXT PRIMARY KEY NOT NULL,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX chat_messages_chat_idx ON chat_messages(chat_id, created_at);
    CREATE TABLE settings (
      key TEXT PRIMARY KEY NOT NULL,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE imports (
      source TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      report_json TEXT NOT NULL
    );
    "#,
    // 4: the Git snapshot each attempt started from, so an interrupted attempt can be undone.
    r#"
    ALTER TABLE task_attempts ADD COLUMN base_commit TEXT;
    ALTER TABLE task_attempts ADD COLUMN detail TEXT;
    CREATE INDEX sessions_status_idx ON sessions(status);
    "#,
    // 5: the workflow a run follows, kept with the run so later edits to the workflow do not change it.
    r#"
    ALTER TABLE sessions ADD COLUMN workflow_json TEXT;
    "#,
    // 6: the worktree an attempt worked in, when it ran beside other tasks, so a crash can be
    // cleaned up without touching the project folder.
    r#"
    ALTER TABLE task_attempts ADD COLUMN worktree TEXT;
    "#,
    // 7: groups made on the Agents page, with their levels, members and skills.
    r#"
    CREATE TABLE custom_groups (
      id TEXT PRIMARY KEY NOT NULL,
      definition_json TEXT NOT NULL,
      position INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    "#,
    // 8: teams, which replace the groups of migration 7. Saved groups are turned into teams when
    // NOAH starts; the old table is left as it is.
    r#"
    CREATE TABLE teams (
      id TEXT PRIMARY KEY NOT NULL,
      definition_json TEXT NOT NULL,
      position INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    "#,
    // 9: the built-in "Noah Team" that held every agent is gone; a run now works with the teams the
    // user picks for it.
    r#"
    DELETE FROM teams WHERE id = 'noah-team';
    "#,
    // 10: a name the user gives a project, shown instead of its folder's name.
    r#"
    ALTER TABLE projects ADD COLUMN display_name TEXT;
    "#,
    // 11: the Gemini chat joins the chat without a project, where any CLI or API can answer. The
    // messages keep their order in time, which is their rowid.
    r#"
    INSERT OR IGNORE INTO chats(id, kind, project_key, title, created_at, updated_at)
      SELECT 'general', kind, NULL, title, created_at, updated_at FROM chats WHERE id = 'gemini';
    UPDATE chat_messages SET chat_id = 'general' WHERE chat_id = 'gemini';
    DELETE FROM chats WHERE id = 'gemini';
    "#,
    // 12: short facts agents found out about a project, so the next ones need not read it again.
    r#"
    CREATE TABLE IF NOT EXISTS shared_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      task_id TEXT,
      source TEXT NOT NULL,
      text TEXT NOT NULL,
      files_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS shared_notes_project_idx ON shared_notes(project_key, id);
    "#,
];

pub fn now() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProjectRow {
    pub path: String,
    pub added_at: String,
    pub last_opened_at: Option<String>,
    /// The name the user gave the project; `None` shows the folder's name.
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SessionSummary {
    pub id: String,
    pub project_path: String,
    pub requirement: String,
    pub status: String,
    pub workflow_name: Option<String>,
    pub source: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct StoredEvent {
    #[ts(type = "number")]
    pub sequence: i64,
    pub id: String,
    pub session_id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub timestamp: String,
    #[ts(type = "unknown")]
    pub payload: serde_json::Value,
}

pub struct Store {
    connection: Connection,
}

/// Reads a stored team. Teams saved before levels existed held a flat `agentIds` list; they
/// become one level (the built-in team gets its shipped levels, limited to the agents it held).
fn read_team(json: &str) -> Result<Team> {
    let mut value: serde_json::Value = serde_json::from_str(json)?;
    if let Some(object) = value.as_object_mut()
        && !object.contains_key("levels")
        && let Some(old) = object.remove("agentIds")
    {
        let held: Vec<String> = old
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|id| id.as_str().map(str::to_string))
            .collect();
        let levels: Vec<TeamLevel> =
            if object.get("id").and_then(|id| id.as_str()) == Some(DEFAULT_TEAM_ID) {
                default_team()
                    .levels
                    .into_iter()
                    .map(|level| TeamLevel {
                        name: level.name,
                        agent_ids: level
                            .agent_ids
                            .into_iter()
                            .filter(|id| held.contains(id))
                            .collect(),
                    })
                    .collect()
            } else {
                vec![TeamLevel {
                    name: "Level 1".into(),
                    agent_ids: held,
                }]
            };
        object.insert("levels".into(), serde_json::to_value(levels)?);
    }
    Ok(serde_json::from_value(value)?)
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|source| StoreError::Io {
                path: parent.display().to_string(),
                source,
            })?;
        }
        let connection = Connection::open(path)?;
        // An update never changes the only copy: without a backup, the database is not updated.
        backup::backup_before_update(&connection, path)?;
        Self::with_connection(connection)
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::with_connection(Connection::open_in_memory()?)
    }

    fn with_connection(connection: Connection) -> Result<Self> {
        connection.pragma_update(None, "journal_mode", "WAL")?;
        connection.pragma_update(None, "foreign_keys", "ON")?;
        connection.pragma_update(None, "busy_timeout", 5_000)?;
        let mut store = Self { connection };
        store.migrate()?;
        store.seed_agents()?;
        store.seed_teams()?;
        store.remove_leader()?;
        Ok(store)
    }

    fn migrate(&mut self) -> Result<()> {
        self.connection.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL)",
        )?;
        let applied: i64 = self.connection.query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )?;
        for (index, sql) in MIGRATIONS.iter().enumerate() {
            let version = index as i64 + 1;
            if version <= applied {
                continue;
            }
            let transaction = self.connection.transaction()?;
            transaction.execute_batch(sql)?;
            transaction.execute(
                "INSERT INTO schema_migrations(version, applied_at) VALUES (?1, ?2)",
                params![version, now()],
            )?;
            transaction.commit()?;
        }
        Ok(())
    }

    pub fn schema_version(&self) -> Result<i64> {
        Ok(self.connection.query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )?)
    }

    /// Adds any built-in agent that is missing. Agents the user changed or deleted on purpose stay
    /// as they are: a deleted built-in is remembered in settings.
    fn seed_agents(&mut self) -> Result<()> {
        let removed: Vec<String> = self
            .setting("agents.removed_built_ins")?
            .unwrap_or_default();
        for agent in default_agents() {
            if removed.contains(&agent.id) {
                continue;
            }
            self.connection.execute(
                "INSERT OR IGNORE INTO agents(id, definition_json, agent_group, specialty, enabled, built_in, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6)",
                params![agent.id, serde_json::to_string(&agent)?, agent.group.as_str(), agent.specialty, agent.enabled, now()],
            )?;
        }
        Ok(())
    }

    // ----- agents

    pub fn agents(&self) -> Result<Vec<AgentDefinition>> {
        let mut statement = self.connection.prepare("SELECT definition_json FROM agents ORDER BY CASE agent_group WHEN 'easy' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, id")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        let mut agents = Vec::new();
        for row in rows {
            let mut agent: AgentDefinition = serde_json::from_str(&row?)?;
            // Agents saved before icons existed get the icon they ship with.
            if agent.icon.is_empty() && agent.built_in {
                agent.icon = default_icon(&agent.id).into();
            }
            agent.validate()?;
            agents.push(agent);
        }
        // The level of an agent follows where it sits in its teams.
        let groups = derived_groups(&self.teams()?);
        for agent in &mut agents {
            if let Some(group) = groups.get(&agent.id) {
                agent.group = *group;
            }
        }
        Ok(agents)
    }

    pub fn save_agent(&self, agent: &AgentDefinition) -> Result<()> {
        agent.validate()?;
        self.connection.execute(
            "INSERT INTO agents(id, definition_json, agent_group, specialty, enabled, built_in, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET definition_json = excluded.definition_json, agent_group = excluded.agent_group,
               specialty = excluded.specialty, enabled = excluded.enabled, updated_at = excluded.updated_at",
            params![agent.id, serde_json::to_string(agent)?, agent.group.as_str(), agent.specialty, agent.enabled, agent.built_in, now()],
        )?;
        Ok(())
    }

    pub fn delete_agent(&self, id: &str) -> Result<()> {
        let built_in: Option<bool> = self
            .connection
            .query_row("SELECT built_in FROM agents WHERE id = ?1", [id], |row| {
                row.get(0)
            })
            .optional()?;
        if built_in == Some(true) {
            let mut removed: Vec<String> = self
                .setting("agents.removed_built_ins")?
                .unwrap_or_default();
            if !removed.iter().any(|item| item == id) {
                removed.push(id.into());
            }
            self.set_setting("agents.removed_built_ins", &removed)?;
        }
        self.connection
            .execute("DELETE FROM agents WHERE id = ?1", [id])?;
        self.connection
            .execute("DELETE FROM agent_states WHERE agent_id = ?1", [id])?;
        Ok(())
    }

    /// Replaces every agent and every team with an imported set. The shipped agents are remembered
    /// as removed so they do not come back at the next start. Nothing changes if any part of the
    /// set is invalid.
    pub fn replace_agents_and_teams(
        &mut self,
        agents: &[AgentDefinition],
        teams: &[Team],
    ) -> Result<()> {
        for agent in agents {
            agent.validate()?;
        }
        for team in teams {
            team.validate()
                .map_err(|error| StoreError::Invalid(error.to_string()))?;
        }
        let removed: Vec<String> = default_agents().into_iter().map(|agent| agent.id).collect();
        self.connection.execute_batch("BEGIN IMMEDIATE")?;
        let done = (|| -> Result<()> {
            self.connection.execute("DELETE FROM agents", [])?;
            self.connection.execute("DELETE FROM agent_states", [])?;
            self.connection.execute("DELETE FROM teams", [])?;
            self.set_setting("agents.removed_built_ins", &removed)?;
            for agent in agents {
                self.save_agent(agent)?;
            }
            for team in teams {
                self.save_team(team)?;
            }
            Ok(())
        })();
        match done {
            Ok(()) => self.connection.execute_batch("COMMIT")?,
            Err(error) => {
                let _ = self.connection.execute_batch("ROLLBACK");
                return Err(error);
            }
        }
        Ok(())
    }

    /// Puts the built-in agents back as shipped. Custom agents are kept.
    pub fn reset_built_in_agents(&mut self) -> Result<()> {
        self.connection
            .execute("DELETE FROM agents WHERE built_in = 1", [])?;
        self.connection.execute(
            "DELETE FROM settings WHERE key = 'agents.removed_built_ins'",
            [],
        )?;
        self.seed_agents()
    }

    // ----- teams

    /// An earlier build shipped a Leader agent. It is taken out once, from the agents and from
    /// every team.
    fn remove_leader(&self) -> Result<()> {
        if self
            .setting::<bool>("agents.leader_removed")?
            .unwrap_or(false)
        {
            return Ok(());
        }
        self.connection.execute(
            "DELETE FROM agents WHERE id = 'leader' AND built_in = 1",
            [],
        )?;
        for mut team in self.teams()? {
            if !team.holds("leader") {
                continue;
            }
            for level in &mut team.levels {
                level.agent_ids.retain(|id| id != "leader");
            }
            self.save_team(&team)?;
        }
        self.set_setting("agents.leader_removed", &true)
    }

    /// Turns groups saved by an earlier version into teams once. A saved team is left as it is.
    fn seed_teams(&self) -> Result<()> {
        if self
            .setting::<bool>("teams.converted_groups")?
            .unwrap_or(false)
        {
            return Ok(());
        }
        let legacy: Vec<String> = {
            let mut statement = self
                .connection
                .prepare("SELECT definition_json FROM custom_groups ORDER BY position, id")?;
            let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        for json in legacy {
            let Ok(value) = serde_json::from_str::<serde_json::Value>(&json) else {
                continue;
            };
            let text = |key: &str| value[key].as_str().unwrap_or_default().to_string();
            let id = text("id");
            // The old built-in group held only the Orchestrator, which is not on a team.
            if id == "noah-orchestrator" || id == DEFAULT_TEAM_ID {
                continue;
            }
            // The levels of the old group stay the levels of the team; skills are dropped.
            let mut levels: Vec<TeamLevel> = Vec::new();
            let mut taken: Vec<String> = Vec::new();
            for level in value["levels"].as_array().into_iter().flatten() {
                let mut agent_ids: Vec<String> = Vec::new();
                for agent in level["agentIds"].as_array().into_iter().flatten() {
                    if let Some(agent) = agent.as_str()
                        && agent != "orchestrator"
                        && !taken.iter().any(|item| item == agent)
                    {
                        taken.push(agent.to_string());
                        agent_ids.push(agent.to_string());
                    }
                }
                levels.push(TeamLevel {
                    name: level["name"].as_str().unwrap_or_default().to_string(),
                    agent_ids,
                });
            }
            let team = Team {
                id,
                name: text("name"),
                description: text("description"),
                icon: text("icon"),
                enabled: value["enabled"].as_bool().unwrap_or(true),
                levels,
                built_in: false,
            };
            // A group that does not make a valid team is skipped, not a reason to stop NOAH.
            let _ = self.save_team(&team);
        }
        self.set_setting("teams.converted_groups", &true)?;
        Ok(())
    }

    pub fn teams(&self) -> Result<Vec<Team>> {
        let mut statement = self
            .connection
            .prepare("SELECT definition_json FROM teams ORDER BY position, id")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        let mut teams = Vec::new();
        for row in rows {
            let team = read_team(&row?)?;
            team.validate()
                .map_err(|error| StoreError::Invalid(error.to_string()))?;
            teams.push(team);
        }
        Ok(teams)
    }

    /// A new team goes to the end of the list; saving an existing one keeps its place.
    pub fn save_team(&self, team: &Team) -> Result<()> {
        let mut team = team.clone();
        // No team ships with NOAH; the flag never comes from outside.
        team.built_in = false;
        team.validate()
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        let next: i64 = self.connection.query_row(
            "SELECT COALESCE(MAX(position), 0) + 1 FROM teams",
            [],
            |row| row.get(0),
        )?;
        self.connection.execute(
            "INSERT INTO teams(id, definition_json, position, updated_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(id) DO UPDATE SET definition_json = excluded.definition_json, updated_at = excluded.updated_at",
            params![team.id, serde_json::to_string(&team)?, next, now()],
        )?;
        Ok(())
    }

    pub fn delete_team(&self, id: &str) -> Result<()> {
        self.connection
            .execute("DELETE FROM teams WHERE id = ?1", [id])?;
        Ok(())
    }

    // ----- settings

    pub fn setting<T: serde::de::DeserializeOwned>(&self, key: &str) -> Result<Option<T>> {
        let value: Option<String> = self
            .connection
            .query_row(
                "SELECT value_json FROM settings WHERE key = ?1",
                [key],
                |row| row.get(0),
            )
            .optional()?;
        Ok(match value {
            Some(json) => Some(serde_json::from_str(&json)?),
            None => None,
        })
    }

    pub fn set_setting<T: Serialize + ?Sized>(&self, key: &str, value: &T) -> Result<()> {
        self.connection.execute(
            "INSERT INTO settings(key, value_json, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            params![key, serde_json::to_string(value)?, now()],
        )?;
        Ok(())
    }

    // ----- project memory

    /// The notes the user keeps for a project; empty when there are none.
    pub fn project_memory(&self, path: &str) -> Result<String> {
        Ok(self
            .connection
            .query_row(
                "SELECT content FROM project_memory WHERE project_key = ?1",
                [project_key(path)],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or_default())
    }

    /// Saves a project's notes; empty notes are removed.
    pub fn set_project_memory(&self, path: &str, content: &str) -> Result<()> {
        if content.trim().is_empty() {
            self.connection.execute(
                "DELETE FROM project_memory WHERE project_key = ?1",
                [project_key(path)],
            )?;
        } else {
            self.connection.execute(
                "INSERT INTO project_memory(project_key, content, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(project_key) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at",
                params![project_key(path), content, now()],
            )?;
        }
        Ok(())
    }

    // ----- projects

    pub fn add_project(&self, path: &str) -> Result<()> {
        self.connection.execute(
            "INSERT INTO projects(project_key, path, added_at) VALUES (?1, ?2, ?3) ON CONFLICT(project_key) DO NOTHING",
            params![project_key(path), path, now()],
        )?;
        Ok(())
    }

    /// Records that the user opened a project, so Home can show it and list recent ones first.
    pub fn mark_project_opened(&self, path: &str) -> Result<()> {
        self.connection.execute(
            "UPDATE projects SET last_opened_at = ?2 WHERE project_key = ?1",
            params![project_key(path), now()],
        )?;
        Ok(())
    }

    /// Takes a project off Home. Its folder, runs, memory and workflows are left as they are, so
    /// adding the folder again brings its history back.
    pub fn remove_project(&self, path: &str) -> Result<()> {
        self.connection.execute(
            "DELETE FROM projects WHERE project_key = ?1",
            params![project_key(path)],
        )?;
        Ok(())
    }

    /// Puts a project back on Home just as it was before it was taken off: its name, its place in
    /// the list. One that is there again already stays as it is.
    pub fn put_back_project(&self, project: &ProjectRow) -> Result<()> {
        self.connection.execute(
            "INSERT INTO projects(project_key, path, added_at, last_opened_at, display_name) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(project_key) DO NOTHING",
            params![
                project_key(&project.path),
                project.path,
                project.added_at,
                project.last_opened_at,
                project.name
            ],
        )?;
        Ok(())
    }

    /// Names a project for Home; an empty name goes back to the folder's name. The folder is not
    /// renamed.
    pub fn rename_project(&self, path: &str, name: &str) -> Result<()> {
        let name = name.trim();
        if name.chars().count() > 80 {
            return Err(StoreError::Invalid(
                "A project name is at most 80 characters.".into(),
            ));
        }
        self.connection.execute(
            "UPDATE projects SET display_name = ?2 WHERE project_key = ?1",
            params![
                project_key(path),
                if name.is_empty() { None } else { Some(name) }
            ],
        )?;
        Ok(())
    }

    pub fn projects(&self) -> Result<Vec<ProjectRow>> {
        let mut statement = self.connection.prepare("SELECT path, added_at, last_opened_at, display_name FROM projects ORDER BY COALESCE(last_opened_at, added_at) DESC")?;
        let rows = statement.query_map([], |row| {
            Ok(ProjectRow {
                path: row.get(0)?,
                added_at: row.get(1)?,
                last_opened_at: row.get(2)?,
                name: row.get(3)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    // ----- runs

    pub fn sessions(&self, project_path: Option<&str>, limit: u32) -> Result<Vec<SessionSummary>> {
        let key = project_path.map(project_key);
        let mut statement = self.connection.prepare(
            "SELECT id, project_path, requirement, status, workflow_name, source, created_at, updated_at FROM sessions
             WHERE ?1 IS NULL OR project_key = ?1 ORDER BY updated_at DESC LIMIT ?2",
        )?;
        let rows = statement.query_map(params![key, limit.min(500)], |row| {
            Ok(SessionSummary {
                id: row.get(0)?,
                project_path: row.get(1)?,
                requirement: row.get(2)?,
                status: row.get(3)?,
                workflow_name: row.get(4)?,
                source: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn events(&self, session_id: &str) -> Result<Vec<StoredEvent>> {
        self.events_after(session_id, 0)
    }

    /// The newest `limit` events, and how many are left out. What the agents did step by step is left
    /// out first: the statuses, which are few, tell the window how each task went.
    pub fn recent_events(
        &self,
        session_id: &str,
        limit: usize,
    ) -> Result<(Vec<StoredEvent>, usize)> {
        let count: i64 = self.connection.query_row(
            "SELECT COUNT(*) FROM events WHERE session_id = ?1",
            [session_id],
            |row| row.get(0),
        )?;
        let older = (count as usize).saturating_sub(limit);
        if older == 0 {
            return Ok((self.events(session_id)?, 0));
        }
        let last_left_out: Option<i64> = self
            .connection
            .query_row(
                "SELECT sequence FROM events WHERE session_id = ?1 AND type = 'agent.event'
                 ORDER BY sequence LIMIT 1 OFFSET ?2",
                params![session_id, older as i64 - 1],
                |row| row.get(0),
            )
            .optional()?;
        let mut events = self.events_after(session_id, last_left_out.unwrap_or(i64::MAX))?;
        // Even the statuses alone can be too many.
        events.drain(..events.len().saturating_sub(limit));
        Ok((events, older))
    }

    /// The events of a session, without the agents' own up to and including `sequence`.
    fn events_after(&self, session_id: &str, sequence: i64) -> Result<Vec<StoredEvent>> {
        let mut statement = self.connection.prepare(
            "SELECT sequence, id, session_id, type, timestamp, payload_json FROM events
             WHERE session_id = ?1 AND NOT (type = 'agent.event' AND sequence <= ?2) ORDER BY sequence",
        )?;
        let rows = statement.query_map(params![session_id, sequence], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
            ))
        })?;
        let mut events = Vec::new();
        for row in rows {
            let (sequence, id, session_id, kind, timestamp, payload) = row?;
            events.push(StoredEvent {
                sequence,
                id,
                session_id,
                kind,
                timestamp,
                payload: serde_json::from_str(&payload)?,
            });
        }
        Ok(events)
    }

    /// Row count of a table, for import reports and tests. Only known table names are accepted.
    pub fn count(&self, table: &str) -> Result<i64> {
        const TABLES: [&str; 12] = [
            "projects",
            "sessions",
            "tasks",
            "events",
            "agents",
            "project_memory",
            "shared_notes",
            "workflows",
            "chats",
            "chat_messages",
            "settings",
            "imports",
        ];
        if !TABLES.contains(&table) {
            return Err(StoreError::Invalid(format!("unknown table {table}")));
        }
        Ok(self
            .connection
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })?)
    }

    /// The most recent NOAH 1.x import, if any.
    pub fn last_import(&self) -> Result<Option<ImportReport>> {
        let value: Option<String> = self
            .connection
            .query_row(
                "SELECT report_json FROM imports ORDER BY rowid DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        Ok(match value {
            Some(json) => Some(serde_json::from_str(&json)?),
            None => None,
        })
    }

    pub(crate) fn connection_mut(&mut self) -> &mut Connection {
        &mut self.connection
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_gemini_chat_joins_the_general_one_in_order_of_time() {
        let mut store = Store::open_in_memory().unwrap();
        let sql = MIGRATIONS[10];
        let texts = |store: &Store, chat: &str| {
            let messages = store.chat_messages(chat, 50).unwrap();
            messages.into_iter().map(|it| it.text).collect::<Vec<_>>()
        };
        let say = |store: &mut Store, chat: &str, text: &str| {
            store
                .add_chat_message(chat, None, "user", text, &serde_json::json!({}))
                .unwrap();
        };
        say(&mut store, "gemini", "1");
        store.connection.execute_batch(sql).unwrap();
        assert_eq!(texts(&store, "general"), ["1"]);
        say(&mut store, "general", "2");
        say(&mut store, "gemini", "3");
        say(&mut store, "general", "4");
        say(&mut store, "instant:x", "of a project");
        store.connection.execute_batch(sql).unwrap();
        assert_eq!(texts(&store, "general"), ["1", "2", "3", "4"]);
        assert!(texts(&store, "gemini").is_empty());
        assert_eq!(texts(&store, "instant:x"), ["of a project"]);
    }

    #[test]
    fn migrations_run_once_and_seed_agents() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("noah.sqlite");
        {
            let store = Store::open(&path).unwrap();
            assert_eq!(store.schema_version().unwrap(), MIGRATIONS.len() as i64);
            assert_eq!(store.agents().unwrap().len(), 15);
        }
        // Reopening runs nothing twice and does not duplicate agents.
        let store = Store::open(&path).unwrap();
        assert_eq!(store.count("agents").unwrap(), 15);
    }

    #[test]
    fn an_older_database_is_brought_up_to_date_and_keeps_its_runs() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("noah.sqlite");
        {
            // A database as NOAH 2 left it before workflows were stored with runs (migration 4).
            let old = Connection::open(&path).unwrap();
            old.execute_batch(
                "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL)",
            )
            .unwrap();
            for (index, sql) in MIGRATIONS[..4].iter().enumerate() {
                old.execute_batch(sql).unwrap();
                old.execute(
                    "INSERT INTO schema_migrations(version, applied_at) VALUES (?1, 'x')",
                    [index as i64 + 1],
                )
                .unwrap();
            }
            old.execute(
                "INSERT INTO sessions(id, project_key, project_path, requirement, status, created_at, updated_at)
                 VALUES ('old', 'c:/work', 'C:/Work', 'Earlier run', 'completed', 't', 't')",
                [],
            )
            .unwrap();
        }
        let store = Store::open(&path).unwrap();
        assert_eq!(store.schema_version().unwrap(), MIGRATIONS.len() as i64);
        // The database as it was is kept before the update.
        let kept: Vec<_> = std::fs::read_dir(directory.path().join("backups"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        assert_eq!(kept.len(), 1, "{kept:?}");
        assert!(
            kept[0]
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("noah-v4-before-update-")
        );
        assert_eq!(inspect_backup(&kept[0]).unwrap().schema_version, 4);
        assert_eq!(inspect_backup(&kept[0]).unwrap().runs, 1);
        drop(store);
        // Opening an up-to-date database makes no more copies.
        drop(Store::open(&path).unwrap());
        assert_eq!(
            std::fs::read_dir(directory.path().join("backups"))
                .unwrap()
                .count(),
            1
        );
        let store = Store::open(&path).unwrap();
        let session = store.session("old").unwrap().unwrap();
        assert_eq!(session.requirement, "Earlier run");
        assert!(session.workflow.is_none());
    }

    #[test]
    fn opening_a_project_is_recorded_and_puts_it_first() {
        let store = Store::open_in_memory().unwrap();
        store.add_project("C:\\work\\a").unwrap();
        store.add_project("C:\\work\\b").unwrap();
        assert!(
            store
                .projects()
                .unwrap()
                .iter()
                .all(|row| row.last_opened_at.is_none())
        );
        store.mark_project_opened("C:\\work\\a").unwrap();
        let projects = store.projects().unwrap();
        assert_eq!(projects[0].path, "C:\\work\\a");
        assert!(projects[0].last_opened_at.is_some());
        assert!(projects[1].last_opened_at.is_none());
    }

    #[test]
    fn removing_a_project_takes_it_off_the_list_and_keeps_its_memory() {
        let store = Store::open_in_memory().unwrap();
        store.add_project("C:\\work\\a").unwrap();
        store.add_project("C:\\work\\b").unwrap();
        store
            .set_project_memory("C:\\work\\a", "Prices are in baht.")
            .unwrap();
        store.remove_project("c:/work/a").unwrap();
        let paths: Vec<String> = store
            .projects()
            .unwrap()
            .into_iter()
            .map(|row| row.path)
            .collect();
        assert_eq!(paths, ["C:\\work\\b"]);
        assert_eq!(
            store.project_memory("C:\\work\\a").unwrap(),
            "Prices are in baht."
        );
        store.add_project("C:\\work\\a").unwrap();
        assert_eq!(store.projects().unwrap().len(), 2);
    }

    #[test]
    fn a_project_put_back_has_its_name_and_place_again() {
        let store = Store::open_in_memory().unwrap();
        store.add_project("C:\\work\\a").unwrap();
        store.add_project("C:\\work\\b").unwrap();
        store.mark_project_opened("C:\\work\\a").unwrap();
        store.rename_project("C:\\work\\a", "The shop").unwrap();
        let before = store.projects().unwrap();
        store.remove_project("C:\\work\\a").unwrap();
        store.put_back_project(&before[0]).unwrap();
        // A second time changes nothing.
        store.put_back_project(&before[0]).unwrap();
        let after = store.projects().unwrap();
        assert_eq!(after.len(), 2);
        assert_eq!(after[0].name.as_deref(), Some("The shop"));
        assert_eq!(after[0].last_opened_at, before[0].last_opened_at);
        assert_eq!(after[0].added_at, before[0].added_at);
    }

    #[test]
    fn project_memory_is_kept_per_project_and_cleared_when_empty() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(store.project_memory("C:\\work\\site").unwrap(), "");
        store
            .set_project_memory("C:\\work\\site", "Use tabs.")
            .unwrap();
        store
            .set_project_memory("C:\\work\\site", "Use spaces.")
            .unwrap();
        assert_eq!(
            store.project_memory("C:\\work\\site").unwrap(),
            "Use spaces."
        );
        assert_eq!(store.project_memory("C:\\work\\other").unwrap(), "");
        store.set_project_memory("C:\\work\\site", "  ").unwrap();
        assert_eq!(store.count("project_memory").unwrap(), 0);
    }

    #[test]
    fn teams_are_saved_in_order_updated_in_place_and_deleted() {
        let store = Store::open_in_memory().unwrap();
        let make = |id: &str| {
            Team {
                id: id.into(),
                name: id.into(),
                description: String::new(),
                icon: "users".into(),
                enabled: true,
                levels: vec![],
                built_in: false,
            }
            .single_level(vec!["development".into()])
        };
        store.save_team(&make("b")).unwrap();
        store.save_team(&make("a")).unwrap();
        let mut again = make("b");
        again.name = "Renamed".into();
        store.save_team(&again).unwrap();
        let teams = store.teams().unwrap();
        assert_eq!(
            teams
                .iter()
                .map(|team| team.id.as_str())
                .collect::<Vec<_>>(),
            ["b", "a"]
        );
        assert_eq!(teams[0].name, "Renamed");
        let mut bad = make("c");
        bad.name = String::new();
        assert!(store.save_team(&bad).is_err());
        store.delete_team("b").unwrap();
        assert_eq!(store.teams().unwrap().len(), 1);
    }

    #[test]
    fn teams_saved_before_levels_existed_are_still_read() {
        let store = Store::open_in_memory().unwrap();
        let old = r#"{"id":"old","name":"Old","description":"","icon":"users","enabled":true,"agentIds":["development","planning"],"builtIn":false}"#;
        store
            .connection
            .execute("INSERT INTO teams (id, definition_json, position, updated_at) VALUES ('old', ?1, 9, 0)", [old])
            .unwrap();
        let teams = store.teams().unwrap();
        let old = teams.iter().find(|team| team.id == "old").unwrap();
        assert_eq!(
            old.agent_ids().collect::<Vec<_>>(),
            ["development", "planning"]
        );
    }

    #[test]
    fn replacing_agents_and_teams_sticks_after_a_restart() {
        use noah_core::agent_pack::from_csv;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("noah.sqlite");
        let csv = "role,team,skills\nDesigner,Design,Designs things\nWriter,Words,Writes things\nEditor,Words,Edits things\n";
        {
            let mut store = Store::open(&path).unwrap();
            store
                .save_team(&Team {
                    id: "old".into(),
                    name: "Old".into(),
                    description: String::new(),
                    icon: "users".into(),
                    enabled: true,
                    levels: vec![],
                    built_in: false,
                })
                .unwrap();
            let pack = from_csv(csv).unwrap();
            store
                .replace_agents_and_teams(&pack.agents, &pack.teams)
                .unwrap();
        }
        let store = Store::open(&path).unwrap();
        let ids: Vec<String> = store.agents().unwrap().into_iter().map(|a| a.id).collect();
        assert_eq!(ids.len(), 3, "{ids:?}");
        assert!(ids.contains(&"designer".to_string()));
        assert!(!ids.contains(&"development".to_string()));
        let teams = store.teams().unwrap();
        let names: Vec<&str> = teams.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(names, ["design", "words"]);
    }

    #[test]
    fn a_leader_from_an_earlier_build_is_taken_out_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("noah.sqlite");
        {
            let store = Store::open(&path).unwrap();
            let mut leader = default_agents().remove(0);
            leader.id = "leader".into();
            leader.name = "Leader".into();
            store.save_agent(&leader).unwrap();
            store
                .connection
                .execute("UPDATE agents SET built_in = 1 WHERE id = 'leader'", [])
                .unwrap();
            let team = Team {
                id: "crew".into(),
                name: "Crew".into(),
                description: String::new(),
                icon: "users".into(),
                enabled: true,
                levels: vec![],
                built_in: false,
            }
            .single_level(vec!["leader".into()]);
            store.save_team(&team).unwrap();
            store.set_setting("agents.leader_removed", &false).unwrap();
        }
        let store = Store::open(&path).unwrap();
        assert!(
            store
                .agents()
                .unwrap()
                .iter()
                .all(|agent| agent.id != "leader")
        );
        assert!(!store.teams().unwrap()[0].holds("leader"));
    }

    #[test]
    fn no_team_ships_with_noah_and_the_old_noah_team_is_removed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("noah.sqlite");
        assert!(Store::open(&path).unwrap().teams().unwrap().is_empty());
        // A database from before migration 9 still holds the old team; the migration removes it.
        {
            let store = Store::open(&path).unwrap();
            store
                .connection
                .execute("INSERT INTO teams (id, definition_json, position, updated_at) VALUES ('noah-team', '{}', 0, 0)", [])
                .unwrap();
            store
                .connection
                .execute("DELETE FROM schema_migrations WHERE version >= 9", [])
                .unwrap();
            store
                .connection
                .execute("ALTER TABLE projects DROP COLUMN display_name", [])
                .unwrap();
        }
        assert!(Store::open(&path).unwrap().teams().unwrap().is_empty());
    }

    #[test]
    fn groups_saved_by_an_earlier_version_become_teams_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("noah.sqlite");
        {
            let store = Store::open(&path).unwrap();
            let legacy = r#"{"id":"planners","name":"Planners","description":"Plans.","icon":"brain","enabled":false,"builtIn":false,
              "levels":[{"id":"l1","name":"L1","agentIds":["orchestrator","planning"],"skills":[]},
                        {"id":"l2","name":"L2","agentIds":["planning","development"],"skills":[]}],"library":[]}"#;
            let orchestrator = r#"{"id":"noah-orchestrator","name":"Noah Orchestrator","description":"","icon":"crown","enabled":true,"builtIn":true,"levels":[],"library":[]}"#;
            for (id, json, position) in [
                ("planners", legacy, 2),
                ("noah-orchestrator", orchestrator, 1),
            ] {
                store
                    .connection
                    .execute(
                        "INSERT INTO custom_groups(id, definition_json, position, updated_at) VALUES (?1, ?2, ?3, 'x')",
                        params![id, json, position],
                    )
                    .unwrap();
            }
            // The conversion already ran when this store opened, before the rows existed; run it again.
            store
                .connection
                .execute(
                    "DELETE FROM settings WHERE key = 'teams.converted_groups'",
                    [],
                )
                .unwrap();
            store.seed_teams().unwrap();
            // Running it twice must not duplicate or undo anything.
            store.seed_teams().unwrap();
        }
        let store = Store::open(&path).unwrap();
        let teams = store.teams().unwrap();
        assert_eq!(
            teams
                .iter()
                .map(|team| team.id.as_str())
                .collect::<Vec<_>>(),
            ["planners"]
        );
        let planners = &teams[0];
        assert_eq!(planners.name, "Planners");
        assert!(!planners.enabled);
        assert_eq!(
            planners.agent_ids().collect::<Vec<_>>(),
            ["planning", "development"]
        );
    }

    #[test]
    fn deleted_built_in_agents_stay_deleted_until_reset() {
        let mut store = Store::open_in_memory().unwrap();
        store.delete_agent("planning").unwrap();
        store.seed_agents().unwrap();
        assert!(
            store
                .agents()
                .unwrap()
                .iter()
                .all(|agent| agent.id != "planning")
        );
        store.reset_built_in_agents().unwrap();
        assert!(
            store
                .agents()
                .unwrap()
                .iter()
                .any(|agent| agent.id == "planning")
        );
    }

    #[test]
    fn invalid_agents_are_not_saved() {
        let store = Store::open_in_memory().unwrap();
        let mut agent = default_agents().remove(0);
        agent.path_permissions = vec!["../outside".into()];
        assert!(store.save_agent(&agent).is_err());
    }

    #[test]
    fn projects_are_matched_whatever_the_slash() {
        let store = Store::open_in_memory().unwrap();
        store.add_project("C:\\Work\\App").unwrap();
        store.add_project("C:/Work/App/").unwrap();
        assert_eq!(store.count("projects").unwrap(), 1);
    }
}
