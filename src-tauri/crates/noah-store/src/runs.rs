//! Runs (sessions), their tasks, attempts and events. Every status change is a guarded update: it
//! applies only if the stored status is still the one the engine read, so two workers can never
//! both move the same task, and a task can never run twice under the same attempt number.

use noah_core::project_key;
use noah_core::results::{PlanResult, PlannedTask};
use noah_core::status::{SessionStatus, TaskStatus};
use noah_core::workflow::WorkflowDefinition;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{Result, Store, StoreError, StoredEvent, now};

pub struct NewSession<'a> {
    pub id: &'a str,
    pub project_path: &'a str,
    pub requirement: &'a str,
    pub workflow_name: Option<&'a str>,
    /// The workflow the run follows instead of an Orchestrator plan.
    pub workflow: Option<&'a WorkflowDefinition>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SessionRow {
    pub id: String,
    pub project_path: String,
    pub requirement: String,
    pub status: SessionStatus,
    #[ts(type = "unknown")]
    pub plan: Option<serde_json::Value>,
    /// The Git ref holding the project as it was before the run.
    pub checkpoint_ref: Option<String>,
    pub workflow_name: Option<String>,
    pub workflow: Option<WorkflowDefinition>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TaskRow {
    pub session_id: String,
    pub task_id: String,
    pub status: TaskStatus,
    pub assigned_agent_id: Option<String>,
    /// Attempts started so far.
    pub attempt: u32,
    pub detail: String,
    pub task: PlannedTask,
    #[ts(type = "unknown")]
    pub output: Option<serde_json::Value>,
}

/// An attempt that started but never finished, as left behind by a crash.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenAttempt {
    pub task_id: String,
    pub attempt: u32,
    pub base_commit: Option<String>,
    /// The worktree the attempt worked in; `None` when it worked in the project folder.
    pub worktree: Option<String>,
}

fn session_status(text: String) -> rusqlite::Result<SessionStatus> {
    SessionStatus::parse(&text)
        .ok_or_else(|| rusqlite::Error::InvalidColumnType(0, text, rusqlite::types::Type::Text))
}

fn task_status(text: String) -> rusqlite::Result<TaskStatus> {
    TaskStatus::parse(&text)
        .ok_or_else(|| rusqlite::Error::InvalidColumnType(0, text, rusqlite::types::Type::Text))
}

fn event_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|time| time.as_nanos())
        .unwrap_or_default();
    format!("e{nanos:x}-{}", COUNTER.fetch_add(1, Ordering::Relaxed))
}

impl Store {
    pub fn create_session(&self, session: &NewSession<'_>) -> Result<()> {
        let time = now();
        self.connection.execute(
            "INSERT INTO sessions(id, project_key, project_path, requirement, status, workflow_name, workflow_json, source, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?8, 'noah', ?7, ?7)",
            params![
                session.id,
                project_key(session.project_path),
                session.project_path,
                session.requirement,
                SessionStatus::Idle.as_str(),
                session.workflow_name,
                time,
                session.workflow.map(serde_json::to_string).transpose()?
            ],
        )?;
        Ok(())
    }

    pub fn session(&self, id: &str) -> Result<Option<SessionRow>> {
        let row = self
            .connection
            .query_row(
                "SELECT id, project_path, requirement, status, plan_json, checkpoint_ref, workflow_name, created_at, updated_at, workflow_json FROM sessions WHERE id = ?1",
                [id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        session_status(row.get(3)?)?,
                        row.get::<_, Option<String>>(4)?,
                        row.get::<_, Option<String>>(5)?,
                        row.get::<_, Option<String>>(6)?,
                        row.get::<_, String>(7)?,
                        row.get::<_, String>(8)?,
                        row.get::<_, Option<String>>(9)?,
                    ))
                },
            )
            .optional()?;
        let Some((
            id,
            project_path,
            requirement,
            status,
            plan,
            checkpoint_ref,
            workflow_name,
            created_at,
            updated_at,
            workflow,
        )) = row
        else {
            return Ok(None);
        };
        Ok(Some(SessionRow {
            id,
            project_path,
            requirement,
            status,
            plan: plan.map(|text| serde_json::from_str(&text)).transpose()?,
            checkpoint_ref,
            workflow_name,
            workflow: workflow
                .map(|text| serde_json::from_str(&text))
                .transpose()?,
            created_at,
            updated_at,
        }))
    }

    /// Moves a run to `to` if the state machine allows it from its stored status.
    pub fn move_session(&self, id: &str, to: SessionStatus) -> Result<SessionStatus> {
        let from = self
            .session(id)?
            .ok_or_else(|| StoreError::Invalid(format!("run {id} does not exist")))?
            .status;
        if from == to {
            return Ok(to);
        }
        from.transition(to)
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        let changed = self.connection.execute(
            "UPDATE sessions SET status = ?1, updated_at = ?2 WHERE id = ?3 AND status = ?4",
            params![to.as_str(), now(), id, from.as_str()],
        )?;
        if changed != 1 {
            return Err(StoreError::Invalid(format!(
                "run {id} changed while it was being updated"
            )));
        }
        Ok(from)
    }

    pub fn set_checkpoint(&self, id: &str, reference: &str) -> Result<()> {
        self.connection.execute(
            "UPDATE sessions SET checkpoint_ref = ?1, updated_at = ?2 WHERE id = ?3",
            params![reference, now(), id],
        )?;
        Ok(())
    }

    /// Stores the Orchestrator's plan, or adds it to the one the run has, and its tasks (all `ready`, or `blocked` until dependencies
    /// finish) in one transaction. `assigned` gives the agent chosen for each task.
    pub fn save_plan(
        &mut self,
        id: &str,
        plan: &PlanResult,
        assigned: &[(String, String)],
    ) -> Result<()> {
        let time = now();
        let transaction = self.connection.transaction()?;
        // A plan for what is still missing adds its tasks to the plan the run has.
        let before: Option<String> = transaction
            .query_row(
                "SELECT plan_json FROM sessions WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .optional()?
            .flatten();
        let whole = match before {
            Some(before) => {
                let mut whole: PlanResult = serde_json::from_str(&before)?;
                whole.tasks.extend(plan.tasks.iter().cloned());
                serde_json::to_string(&whole)?
            }
            None => serde_json::to_string(plan)?,
        };
        transaction.execute(
            "UPDATE sessions SET plan_json = ?1, updated_at = ?2 WHERE id = ?3",
            params![whole, time, id],
        )?;
        for task in &plan.tasks {
            let agent = assigned
                .iter()
                .find(|(task_id, _)| task_id == &task.id)
                .map(|(_, agent)| agent.as_str());
            let status = if task.dependencies.is_empty() {
                TaskStatus::Ready
            } else {
                TaskStatus::Blocked
            };
            transaction.execute(
                "INSERT INTO tasks(session_id, task_id, assigned_agent_id, title, description, complexity, specialty, priority, status, dependencies_json, input_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)",
                params![
                    id,
                    task.id,
                    agent,
                    task.title,
                    task.description,
                    task.complexity.as_str(),
                    task.specialty,
                    serde_json::to_value(task.priority)?.as_str().unwrap_or("normal"),
                    status.as_str(),
                    serde_json::to_string(&task.dependencies)?,
                    serde_json::to_string(task)?,
                    time
                ],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn tasks(&self, session_id: &str) -> Result<Vec<TaskRow>> {
        let mut statement = self.connection.prepare(
            "SELECT task_id, status, assigned_agent_id, attempt, detail, input_json, output_json FROM tasks
             WHERE session_id = ?1 ORDER BY created_at, rowid",
        )?;
        let rows = statement.query_map([session_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                task_status(row.get(1)?)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, u32>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
            ))
        })?;
        let mut tasks = Vec::new();
        for row in rows {
            let (task_id, status, assigned_agent_id, attempt, detail, input, output) = row?;
            let input = input
                .ok_or_else(|| StoreError::Invalid(format!("task {task_id} has no plan entry")))?;
            tasks.push(TaskRow {
                session_id: session_id.to_string(),
                task_id,
                status,
                assigned_agent_id,
                attempt,
                detail,
                task: serde_json::from_str(&input)?,
                output: output.map(|text| serde_json::from_str(&text)).transpose()?,
            });
        }
        Ok(tasks)
    }

    /// Moves a task to `to` if the state machine allows it and nobody moved it meanwhile.
    pub fn move_task(
        &self,
        session_id: &str,
        task_id: &str,
        to: TaskStatus,
        detail: Option<&str>,
    ) -> Result<TaskStatus> {
        let from: TaskStatus = self
            .connection
            .query_row(
                "SELECT status FROM tasks WHERE session_id = ?1 AND task_id = ?2",
                params![session_id, task_id],
                |row| task_status(row.get(0)?),
            )
            .optional()?
            .ok_or_else(|| StoreError::Invalid(format!("task {task_id} does not exist")))?;
        from.transition(to)
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        let time = now();
        let changed = self.connection.execute(
            "UPDATE tasks SET status = ?1, detail = COALESCE(?2, detail), updated_at = ?3,
               started_at = CASE WHEN ?1 = 'running' AND started_at IS NULL THEN ?3 ELSE started_at END,
               completed_at = CASE WHEN ?1 IN ('completed', 'failed', 'skipped', 'cancelled') THEN ?3 ELSE completed_at END
             WHERE session_id = ?4 AND task_id = ?5 AND status = ?6",
            params![to.as_str(), detail, time, session_id, task_id, from.as_str()],
        )?;
        if changed != 1 {
            return Err(StoreError::Invalid(format!(
                "task {task_id} changed while it was being updated"
            )));
        }
        Ok(from)
    }

    /// "Retry" on a finished task: back to the queue with a fresh attempt count. Completed tasks are
    /// never reopened. Tasks with dependencies wait as `blocked` until those finish again.
    pub fn reopen_task(&self, session_id: &str, task_id: &str) -> Result<()> {
        let task = self
            .tasks(session_id)?
            .into_iter()
            .find(|task| task.task_id == task_id)
            .ok_or_else(|| StoreError::Invalid(format!("task {task_id} does not exist")))?;
        if !task.status.can_reopen() {
            return Err(StoreError::Invalid(format!(
                "task {task_id} is {} and cannot be retried",
                task.status.as_str()
            )));
        }
        let to = if task.task.dependencies.is_empty() {
            TaskStatus::Ready
        } else {
            TaskStatus::Blocked
        };
        self.connection.execute(
            "UPDATE tasks SET status = ?1, attempt = 0, detail = '', completed_at = NULL, updated_at = ?2
             WHERE session_id = ?3 AND task_id = ?4 AND status = ?5",
            params![to.as_str(), now(), session_id, task_id, task.status.as_str()],
        )?;
        Ok(())
    }

    /// "Retry" on a failed run: it becomes paused, so resuming runs its reopened tasks.
    pub fn reopen_session(&self, id: &str) -> Result<()> {
        let status = self
            .session(id)?
            .ok_or_else(|| StoreError::Invalid(format!("run {id} does not exist")))?
            .status;
        if !status.can_reopen() {
            return Err(StoreError::Invalid(format!(
                "run {id} is {} and cannot be retried",
                status.as_str()
            )));
        }
        self.connection.execute(
            "UPDATE sessions SET status = 'paused', updated_at = ?1 WHERE id = ?2 AND status = ?3",
            params![now(), id, status.as_str()],
        )?;
        Ok(())
    }

    pub fn set_task_agent(&self, session_id: &str, task_id: &str, agent_id: &str) -> Result<()> {
        self.connection.execute(
            "UPDATE tasks SET assigned_agent_id = ?1, updated_at = ?2 WHERE session_id = ?3 AND task_id = ?4",
            params![agent_id, now(), session_id, task_id],
        )?;
        Ok(())
    }

    pub fn set_task_output(
        &self,
        session_id: &str,
        task_id: &str,
        output: &serde_json::Value,
    ) -> Result<()> {
        self.connection.execute(
            "UPDATE tasks SET output_json = ?1, updated_at = ?2 WHERE session_id = ?3 AND task_id = ?4",
            params![output.to_string(), now(), session_id, task_id],
        )?;
        Ok(())
    }

    /// Starts the next attempt of a task and returns its number. Refuses when an attempt is still
    /// open, which is what stops the same task from running twice at once. Attempt numbers keep
    /// counting across retries; `tasks.attempt` counts the attempts since the last reopen.
    pub fn begin_attempt(
        &mut self,
        session_id: &str,
        task_id: &str,
        agent_id: &str,
        base_commit: &str,
        worktree: Option<&str>,
    ) -> Result<u32> {
        let transaction = self.connection.transaction()?;
        let open: i64 = transaction.query_row(
            "SELECT COUNT(*) FROM task_attempts WHERE session_id = ?1 AND task_id = ?2 AND finished_at IS NULL",
            params![session_id, task_id],
            |row| row.get(0),
        )?;
        if open > 0 {
            return Err(StoreError::Invalid(format!(
                "task {task_id} is already running"
            )));
        }
        let number: u32 = transaction.query_row(
            "SELECT COALESCE(MAX(attempt), 0) + 1 FROM task_attempts WHERE session_id = ?1 AND task_id = ?2",
            params![session_id, task_id],
            |row| row.get(0),
        )?;
        transaction.execute(
            "INSERT INTO task_attempts(session_id, task_id, attempt, agent_id, started_at, base_commit, worktree) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![session_id, task_id, number, agent_id, now(), base_commit, worktree],
        )?;
        transaction.execute(
            "UPDATE tasks SET attempt = attempt + 1, updated_at = ?1 WHERE session_id = ?2 AND task_id = ?3",
            params![now(), session_id, task_id],
        )?;
        transaction.commit()?;
        Ok(number)
    }

    pub fn finish_attempt(
        &self,
        session_id: &str,
        task_id: &str,
        attempt: u32,
        outcome: &str,
        detail: &str,
    ) -> Result<()> {
        self.connection.execute(
            "UPDATE task_attempts SET finished_at = ?1, outcome = ?2, detail = ?3 WHERE session_id = ?4 AND task_id = ?5 AND attempt = ?6",
            params![now(), outcome, detail, session_id, task_id, attempt],
        )?;
        Ok(())
    }

    /// Gives an attempt back without counting it (the user paused, or NOAH was closed mid-task).
    pub fn return_attempt(&mut self, session_id: &str, task_id: &str, attempt: u32) -> Result<()> {
        let transaction = self.connection.transaction()?;
        transaction.execute(
            "DELETE FROM task_attempts WHERE session_id = ?1 AND task_id = ?2 AND attempt = ?3",
            params![session_id, task_id, attempt],
        )?;
        transaction.execute(
            "UPDATE tasks SET attempt = MAX(attempt - 1, 0) WHERE session_id = ?1 AND task_id = ?2",
            params![session_id, task_id],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn open_attempts(&self, session_id: &str) -> Result<Vec<OpenAttempt>> {
        let mut statement = self.connection.prepare(
            "SELECT task_id, attempt, base_commit, worktree FROM task_attempts WHERE session_id = ?1 AND finished_at IS NULL ORDER BY started_at",
        )?;
        let rows = statement.query_map([session_id], |row| {
            Ok(OpenAttempt {
                task_id: row.get(0)?,
                attempt: row.get(1)?,
                base_commit: row.get(2)?,
                worktree: row.get(3)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Runs that were busy when NOAH last stopped.
    pub fn unfinished_sessions(&self) -> Result<Vec<String>> {
        let mut statement = self
            .connection
            .prepare("SELECT id FROM sessions WHERE status IN ('planning', 'executing', 'integrating', 'verifying') AND source = 'noah'")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn add_event(
        &self,
        session_id: &str,
        kind: &str,
        payload: &serde_json::Value,
    ) -> Result<StoredEvent> {
        let id = event_id();
        let timestamp = now();
        self.connection.execute(
            "INSERT INTO events(id, session_id, type, timestamp, payload_json) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, session_id, kind, timestamp, payload.to_string()],
        )?;
        Ok(StoredEvent {
            sequence: self.connection.last_insert_rowid(),
            id,
            session_id: session_id.to_string(),
            kind: kind.to_string(),
            timestamp,
            payload: payload.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use noah_core::agents::AgentGroup;
    use noah_core::results::{Priority, Verification};

    fn task(id: &str, dependencies: &[&str]) -> PlannedTask {
        PlannedTask {
            id: id.into(),
            title: id.into(),
            description: "d".into(),
            specialty: "frontend".into(),
            complexity: AgentGroup::Easy,
            team: None,
            needs_commands: false,
            priority: Priority::Normal,
            dependencies: dependencies.iter().map(|dep| dep.to_string()).collect(),
            allowed_paths: vec!["**".into()],
            acceptance_criteria: vec!["ok".into()],
            verification: vec![Verification::GitDiffNonempty],
        }
    }

    fn store_with_run() -> Store {
        let mut store = Store::open_in_memory().unwrap();
        store
            .create_session(&NewSession {
                id: "r1",
                project_path: "C:/p",
                requirement: "do it",
                workflow_name: None,
                workflow: None,
            })
            .unwrap();
        let plan = PlanResult {
            notes: Vec::new(),
            goal: "g".into(),
            tasks: vec![task("t1", &[]), task("t2", &["t1"])],
        };
        store
            .save_plan("r1", &plan, &[("t1".into(), "a1".into())])
            .unwrap();
        store
    }

    #[test]
    fn plan_tasks_start_ready_or_blocked() {
        let store = store_with_run();
        let tasks = store.tasks("r1").unwrap();
        assert_eq!(tasks[0].status, TaskStatus::Ready);
        assert_eq!(tasks[0].assigned_agent_id.as_deref(), Some("a1"));
        assert_eq!(tasks[1].status, TaskStatus::Blocked);
        assert_eq!(tasks[1].task.dependencies, vec!["t1".to_string()]);
    }

    #[test]
    fn status_changes_follow_the_state_machine() {
        let store = store_with_run();
        assert!(
            store
                .move_task("r1", "t1", TaskStatus::Completed, None)
                .is_err()
        );
        store
            .move_task("r1", "t1", TaskStatus::Assigned, None)
            .unwrap();
        store
            .move_task("r1", "t1", TaskStatus::Running, Some("working"))
            .unwrap();
        assert_eq!(store.tasks("r1").unwrap()[0].detail, "working");
        store.move_session("r1", SessionStatus::Planning).unwrap();
        assert!(store.move_session("r1", SessionStatus::Completed).is_err());
    }

    #[test]
    fn one_open_attempt_per_task() {
        let mut store = store_with_run();
        assert_eq!(
            store.begin_attempt("r1", "t1", "a1", "abc", None).unwrap(),
            1
        );
        assert!(
            store.begin_attempt("r1", "t1", "a1", "abc", None).is_err(),
            "a second run of the same task"
        );
        let open = &store.open_attempts("r1").unwrap()[0];
        assert_eq!(open.base_commit.as_deref(), Some("abc"));
        assert_eq!(open.worktree, None);
        store.return_attempt("r1", "t1", 1).unwrap();
        assert_eq!(store.tasks("r1").unwrap()[0].attempt, 0);
        assert_eq!(
            store
                .begin_attempt("r1", "t1", "a1", "abc", Some("C:/lanes/one"))
                .unwrap(),
            1
        );
        assert_eq!(
            store.open_attempts("r1").unwrap()[0].worktree.as_deref(),
            Some("C:/lanes/one")
        );
        store.finish_attempt("r1", "t1", 1, "failed", "x").unwrap();
        assert_eq!(
            store.begin_attempt("r1", "t1", "a1", "abc", None).unwrap(),
            2
        );
        assert_eq!(store.tasks("r1").unwrap()[0].attempt, 2);
    }

    #[test]
    fn retry_reopens_failed_work_only() {
        let mut store = store_with_run();
        assert!(
            store.reopen_task("r1", "t1").is_err(),
            "a ready task is not finished"
        );
        for to in [
            TaskStatus::Assigned,
            TaskStatus::Running,
            TaskStatus::Failed,
        ] {
            store.move_task("r1", "t1", to, None).unwrap();
        }
        store.begin_attempt("r1", "t1", "a1", "abc", None).unwrap();
        store.finish_attempt("r1", "t1", 1, "failed", "x").unwrap();
        store.reopen_task("r1", "t1").unwrap();
        let task = &store.tasks("r1").unwrap()[0];
        assert_eq!((task.status, task.attempt), (TaskStatus::Ready, 0));
        // The next attempt gets a new number; history is kept.
        assert_eq!(
            store.begin_attempt("r1", "t1", "a1", "abc", None).unwrap(),
            2
        );

        assert!(
            store.reopen_session("r1").is_err(),
            "an idle run is not failed"
        );
        for to in [
            SessionStatus::Planning,
            SessionStatus::Executing,
            SessionStatus::Failed,
        ] {
            store.move_session("r1", to).unwrap();
        }
        store.reopen_session("r1").unwrap();
        assert_eq!(
            store.session("r1").unwrap().unwrap().status,
            SessionStatus::Paused
        );
    }

    #[test]
    fn unfinished_runs_and_events() {
        let store = store_with_run();
        store.move_session("r1", SessionStatus::Planning).unwrap();
        store.move_session("r1", SessionStatus::Executing).unwrap();
        assert_eq!(store.unfinished_sessions().unwrap(), vec!["r1".to_string()]);
        let first = store
            .add_event("r1", "task.started", &serde_json::json!({ "taskId": "t1" }))
            .unwrap();
        let second = store
            .add_event("r1", "task.completed", &serde_json::json!({}))
            .unwrap();
        assert!(second.sequence > first.sequence && first.id != second.id);
        assert_eq!(store.events("r1").unwrap().len(), 2);
    }

    #[test]
    fn the_agents_steps_are_left_out_before_the_statuses() {
        let store = store_with_run();
        for kind in [
            "task.status",
            "agent.event",
            "agent.event",
            "task.status",
            "agent.event",
        ] {
            store.add_event("r1", kind, &serde_json::json!({})).unwrap();
        }
        let all: Vec<i64> = (store.events("r1").unwrap().iter())
            .map(|event| event.sequence)
            .collect();
        let recent = |limit: usize| {
            let (events, older) = store.recent_events("r1", limit).unwrap();
            (
                events
                    .iter()
                    .map(|event| event.sequence)
                    .collect::<Vec<_>>(),
                older,
            )
        };
        assert_eq!(recent(5), (all.clone(), 0));
        assert_eq!(recent(4), (vec![all[0], all[2], all[3], all[4]], 1));
        assert_eq!(recent(3), (vec![all[0], all[3], all[4]], 2));
        assert_eq!(recent(2), (vec![all[0], all[3]], 3));
        assert_eq!(recent(1), (vec![all[3]], 4));
    }
}
