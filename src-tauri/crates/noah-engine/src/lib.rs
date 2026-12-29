//! NOAH's task engine. It owns every decision about a run: which agent does which task, when a
//! task may start, whether its work is accepted, how often it is retried, and how changes are put
//! back. Agent output is untrusted: what an agent changed is read from Git, not from its words.
//!
//! A run goes: checkpoint the project, ask the Orchestrator for a plan, then for each task in
//! dependency order: snapshot, let the agent edit the project, list what changed, put back anything
//! outside the task's paths, run the task's checks, have a reviewer (and for hard work the
//! Orchestrator) approve it. Failed attempts are undone before the next one.
//!
//! Tasks whose dependencies are done run side by side, up to each group's concurrency. When more than
//! one task works at a time, each attempt works in its own Git worktree, checked out from the project
//! as it is when the attempt starts; accepted work is then copied into the project folder, unless
//! another task changed the same files first, in which case the attempt is tried again on the new
//! version. A task that is the only one able to run works in the project folder itself. Runs that
//! let agents run commands work one task at a time, in the project folder, because a worktree lacks
//! ignored files such as installed packages.
//!
//! A run can have a setup the user made for the project: which projects in the folder may change,
//! which accounts plan and work, and whether the Orchestrator checks the finished work as a whole
//! and plans what is still missing.
//!
//! A workflow run skips the Orchestrator: the user's drawn steps are the plan. Each Agent step runs
//! as its own agent; a Review step followed by a Decision picks a route, and the steps on the other
//! route are skipped.

mod accounts;
mod caller;
mod shared;
mod verify;

pub use accounts::{RunAccount, RunAccounts};
use accounts::{Seat, Tried};
pub use caller::{AccountHomes, AgentCaller, CallRequest, CliCaller, Login};
pub use shared::{digest as shared_digest, sort_out as sort_shared_notes};

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use futures_util::stream::FuturesUnordered;

use noah_core::agents::ProviderId;
use noah_core::agents::{AUTO_MODEL, AgentDefinition, AgentGroup, GroupPolicy, OutputKind};
use noah_core::project_key;
use noah_core::results::{
    AgentResult, CriterionResult, InvocationKind, PlanResult, Priority, Verdict,
};
use noah_core::routing::{call_kind, can_run_commands, pick_reviewer, pick_worker, team_for};
use noah_core::setup::RunSetup;
use noah_core::shared::NoteDraft;
use noah_core::status::{SessionStatus, TaskStatus};
use noah_core::workflow::{self, Outcome, Step, WorkflowDefinition};
use noah_gitops::{Change, Git, GitError, Repo};
use noah_providers::fallback::{self, PriorityEntry};
use noah_providers::runner::Cancel;
use noah_providers::{ProviderError, ProviderEvent};
use noah_store::{NewSession, SessionRow, SharedNote, Store, StoreError, TaskRow};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use ts_rs::TS;

#[derive(Debug, thiserror::Error)]
pub enum EngineError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Git(#[from] GitError),
    #[error("this run is already in progress")]
    AlreadyRunning,
    #[error("{0}")]
    Invalid(String),
}

pub type Result<T> = std::result::Result<T, EngineError>;

/// What the engine reports while it works. The UI shows these live; all but text streaming are
/// also saved as the run's history.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export)]
pub enum EngineEvent {
    RunStatus {
        session_id: String,
        status: SessionStatus,
        detail: String,
    },
    TaskStatus {
        session_id: String,
        task_id: String,
        status: TaskStatus,
        agent_id: Option<String>,
        detail: String,
    },
    Agent {
        session_id: String,
        task_id: Option<String>,
        agent_id: String,
        event: ProviderEvent,
    },
    FilesRestored {
        session_id: String,
        task_id: Option<String>,
        paths: Vec<String>,
        reason: String,
    },
    Plan {
        session_id: String,
        plan: PlanResult,
    },
    /// A CLI could not be used, so the work went to the next CLI in the user's backup order.
    Switched {
        session_id: String,
        task_id: Option<String>,
        from: ProviderId,
        to: ProviderId,
        reason: String,
        /// The names of the accounts, in a run whose accounts the user chose.
        #[serde(default)]
        from_account: Option<String>,
        #[serde(default)]
        to_account: Option<String>,
    },
    /// The account an agent's call goes to, in a run whose accounts the user chose.
    Account {
        session_id: String,
        task_id: Option<String>,
        agent_id: String,
        provider: ProviderId,
        account: String,
    },
}

impl EngineEvent {
    fn session_id(&self) -> &str {
        match self {
            Self::RunStatus { session_id, .. }
            | Self::TaskStatus { session_id, .. }
            | Self::Agent { session_id, .. }
            | Self::FilesRestored { session_id, .. }
            | Self::Plan { session_id, .. }
            | Self::Switched { session_id, .. }
            | Self::Account { session_id, .. } => session_id,
        }
    }

    fn kind(&self) -> &'static str {
        match self {
            Self::RunStatus { .. } => "run.status",
            Self::TaskStatus { .. } => "task.status",
            Self::Agent { .. } => "agent.event",
            Self::FilesRestored { .. } => "files.restored",
            Self::Plan { .. } => "run.plan",
            Self::Switched { .. } => "agent.switched",
            Self::Account { .. } => "agent.account",
        }
    }
}

/// Choices for one run.
#[derive(Debug, Clone)]
pub struct RunOptions {
    /// The user allowed agents with the shell tool to run commands in this run.
    pub allow_shell: bool,
    /// Plans the work and signs off hard tasks.
    pub orchestrator: AgentDefinition,
    pub policies: Vec<GroupPolicy>,
    /// The CLIs to move to, in order, when an agent's CLI cannot be used. Empty: no backup.
    pub backup_order: Vec<PriorityEntry>,
    /// Notes the user keeps for the project, sent to agents set to use project memory.
    pub project_memory: String,
    /// The teams the user chose for this run. Only their agents take work. Empty: no limit (runs
    /// that choose no team, such as chat or tests).
    pub teams: Vec<String>,
    /// What the user settled for the project: the goal, and which projects in the folder may change.
    pub setup: RunSetup,
    /// The accounts the user chose for the run. `None`: the active account of each CLI.
    pub accounts: Option<RunAccounts>,
}

/// How often one start of a run plans again what the check of the whole found missing.
const MORE_ROUNDS: u32 = 2;

impl RunOptions {
    pub fn new(orchestrator: AgentDefinition) -> Self {
        Self {
            allow_shell: false,
            orchestrator,
            policies: AgentGroup::ALL
                .into_iter()
                .map(GroupPolicy::default_for)
                .collect(),
            backup_order: Vec::new(),
            project_memory: String::new(),
            teams: Vec::new(),
            setup: RunSetup::default(),
            accounts: None,
        }
    }

    /// What agents are told about the project; `null` when the user settled nothing.
    fn project_data(&self) -> Value {
        let setup = &self.setup;
        let projects: Vec<Value> = setup
            .projects
            .iter()
            .map(|project| {
                json!({
                    "path": if project.path.is_empty() { "." } else { project.path.as_str() },
                    "name": project.name,
                    "ownRepository": project.own_git,
                    "mayChange": project.may_change,
                })
            })
            .collect();
        if projects.is_empty()
            && setup.keep_out.is_empty()
            && setup.about.trim().is_empty()
            && setup.done_when.trim().is_empty()
        {
            return Value::Null;
        }
        json!({
            "about": setup.about.trim(),
            "doneWhen": setup.done_when.trim(),
            "projects": projects,
            "neverChange": setup.keep_out,
        })
    }

    /// Whether the run may change a file, by its path in the project folder.
    fn may_change(&self, path: &str) -> bool {
        self.setup.may_change(path) && !noah_gitops::scope::allowed(&self.setup.keep_out, path)
    }

    /// The agents and teams a run may use: only the chosen teams and their members.
    pub fn scope(
        &self,
        agents: Vec<AgentDefinition>,
        teams: Vec<noah_core::teams::Team>,
    ) -> (Vec<AgentDefinition>, Vec<noah_core::teams::Team>) {
        if self.teams.is_empty() {
            return (agents, teams);
        }
        let teams: Vec<_> = teams
            .into_iter()
            .filter(|team| self.teams.contains(&team.id))
            .collect();
        let agents = agents
            .into_iter()
            .filter(|agent| {
                teams
                    .iter()
                    .any(|team| team.enabled && team.holds(&agent.id))
            })
            .collect();
        (agents, teams)
    }

    /// The next CLI to try for work whose CLI could not be used, skipping CLIs already tried.
    fn backup_after(&self, failed: ProviderId, tried: &[ProviderId]) -> Option<PriorityEntry> {
        fallback::after(&self.backup_order, failed)
            .into_iter()
            .find(|entry| !tried.contains(&entry.provider_id))
    }

    fn policy(&self, group: AgentGroup) -> GroupPolicy {
        self.policies
            .iter()
            .find(|policy| policy.group == group)
            .cloned()
            .unwrap_or_else(|| GroupPolicy::default_for(group))
    }
}

/// The same agent, working through another CLI. Effort levels differ between CLIs, so the backup
/// CLI uses its own default.
fn on_backup(agent: &AgentDefinition, entry: &PriorityEntry) -> AgentDefinition {
    AgentDefinition {
        provider_id: entry.provider_id,
        model_id: entry.model_id.clone(),
        effort: None,
        ..agent.clone()
    }
}

#[derive(Default)]
struct Control {
    /// The project that is being put back, when this is an undo and not a run.
    undoing: Option<String>,
    pause: AtomicBool,
    /// "Pause now": calls in progress are stopped, and so is any call that starts afterwards.
    now: AtomicBool,
    calls: Mutex<HashMap<u64, Cancel>>,
    next_call: AtomicU64,
    accounts: accounts::Usage,
}

impl Control {
    fn stop_calls(&self) {
        if let Ok(calls) = self.calls.lock() {
            for cancel in calls.values() {
                cancel.cancel();
            }
        }
    }
}

/// Runs work that blocks (Git, reading files) on a thread of its own. The tasks of a run share one
/// async task, so blocking there would hold up every other task's CLI.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| EngineError::Invalid(format!("NOAH's own work stopped: {error}")))
}

/// A working folder (the project's, or an attempt's worktree) and its Git.
#[derive(Clone)]
struct Folder {
    repo: Arc<Repo>,
    /// Whoever works on the folder holds this, so one task never sees another's half-written work.
    turn: Arc<tokio::sync::Mutex<()>>,
}

impl Folder {
    fn new(repo: Repo) -> Self {
        Self {
            repo: Arc::new(repo),
            turn: Arc::default(),
        }
    }

    /// Does Git work on this folder. All of `work` is one turn: no other task's work on the folder
    /// comes in between.
    async fn git<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Repo) -> noah_gitops::Result<T> + Send + 'static,
    ) -> Result<T> {
        let repo = self.repo.clone();
        // The turn goes along, so it lasts until the work is done even if nobody waits for it.
        let turn = self.turn.clone().lock_owned().await;
        Ok(blocking(move || {
            let _turn = turn;
            work(&repo)
        })
        .await??)
    }

    async fn changes_since(&self, base: &str, message: &str) -> Result<(String, Vec<Change>)> {
        let (base, message) = (base.to_string(), message.to_string());
        self.git(move |repo| repo.changes_since(&base, &message))
            .await
    }
}

/// The worktree one attempt works in. [`Lane::close`] removes it when the attempt ends; one that is
/// dropped without that is removed all the same.
struct Lane {
    main: Folder,
    dir: PathBuf,
    folder: Folder,
    closed: bool,
}

impl Lane {
    async fn close(mut self) {
        self.closed = true;
        let dir = self.dir.clone();
        // Best effort: a folder that could not be removed must not fail the task.
        let _ = self.main.git(move |repo| repo.remove_worktree(&dir)).await;
    }
}

impl Drop for Lane {
    fn drop(&mut self) {
        if !self.closed {
            let _ = self.main.repo.remove_worktree(&self.dir);
        }
    }
}

/// What the checks made of an attempt's work.
enum Acceptance {
    /// The work as it was checked: the snapshot and the files it changed.
    Accepted {
        after: String,
        changes: Vec<Change>,
        /// What the last reviewer said about each point of the task; empty without a review.
        criteria: Vec<CriterionResult>,
    },
    Rejected(String),
}

/// What the scheduler does next.
enum Next {
    Finished(SessionStatus, &'static str),
    Start { tasks: Vec<TaskRow>, isolated: bool },
}

type Sink = Arc<dyn Fn(&EngineEvent) + Send + Sync>;

pub struct Engine<C: AgentCaller> {
    store: Arc<Mutex<Store>>,
    git: Arc<Git>,
    caller: C,
    sink: Sink,
    running: Mutex<HashMap<String, Arc<Control>>>,
    /// Where worktrees for tasks running side by side are made. Never inside a project.
    worktrees: PathBuf,
    lanes: AtomicU64,
}

enum TaskEnd {
    Completed,
    Failed,
    Paused,
}

/// Removes a run from the running list however `run` returns.
struct RunningGuard<'a> {
    running: &'a Mutex<HashMap<String, Arc<Control>>>,
    id: String,
}

impl Drop for RunningGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut running) = self.running.lock() {
            running.remove(&self.id);
        }
    }
}

fn run_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|time| time.as_nanos())
        .unwrap_or_default();
    format!("run-{nanos:x}")
}

fn checked_requirement(requirement: &str) -> Result<&str> {
    let requirement = requirement.trim();
    if requirement.is_empty() || requirement.chars().count() > 20_000 {
        return Err(EngineError::Invalid(
            "describe the work in 1 to 20,000 characters".into(),
        ));
    }
    Ok(requirement)
}

fn priority_rank(priority: Priority) -> u8 {
    match priority {
        Priority::Urgent => 0,
        Priority::High => 1,
        Priority::Normal => 2,
        Priority::Low => 3,
    }
}

impl<C: AgentCaller> Engine<C> {
    pub fn new(store: Arc<Mutex<Store>>, git: Arc<Git>, caller: C, sink: Sink) -> Self {
        Self {
            store,
            git,
            caller,
            sink,
            running: Mutex::new(HashMap::new()),
            worktrees: std::env::temp_dir().join("noah-worktrees"),
            lanes: AtomicU64::new(0),
        }
    }

    /// Makes worktrees in `dir` (the app uses a folder in its data folder).
    pub fn with_worktrees(mut self, dir: PathBuf) -> Self {
        self.worktrees = dir;
        self
    }

    fn lane_dir(&self) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|time| time.as_nanos())
            .unwrap_or_default();
        let count = self.lanes.fetch_add(1, Ordering::SeqCst);
        self.worktrees
            .join(format!("wt-{:x}-{nanos:x}-{count}", std::process::id()))
    }

    fn db<T>(
        &self,
        work: impl FnOnce(&mut Store) -> std::result::Result<T, StoreError>,
    ) -> Result<T> {
        let mut store = self
            .store
            .lock()
            .map_err(|_| EngineError::Invalid("the local store is unavailable".into()))?;
        Ok(work(&mut store)?)
    }

    fn emit(&self, event: EngineEvent) {
        // Text as it is written and tools as they start are only shown; the rest is history.
        let only_live = matches!(
            &event,
            EngineEvent::Agent {
                event: ProviderEvent::Text { .. } | ProviderEvent::Working { .. },
                ..
            }
        );
        if !only_live {
            // History is best effort: a full disk must not stop the run halfway.
            let payload = serde_json::to_value(&event).unwrap_or(Value::Null);
            let _ = self.db(|store| store.add_event(event.session_id(), event.kind(), &payload));
        }
        (self.sink)(&event);
    }

    fn set_run(&self, id: &str, to: SessionStatus, detail: &str) -> Result<()> {
        self.db(|store| store.move_session(id, to))?;
        self.emit(EngineEvent::RunStatus {
            session_id: id.into(),
            status: to,
            detail: detail.into(),
        });
        Ok(())
    }

    fn set_task(
        &self,
        row: &TaskRow,
        to: TaskStatus,
        agent: Option<&str>,
        detail: &str,
    ) -> Result<()> {
        self.db(|store| store.move_task(&row.session_id, &row.task_id, to, Some(detail)))?;
        self.emit(EngineEvent::TaskStatus {
            session_id: row.session_id.clone(),
            task_id: row.task_id.clone(),
            status: to,
            agent_id: agent
                .map(String::from)
                .or_else(|| row.assigned_agent_id.clone()),
            detail: detail.into(),
        });
        Ok(())
    }

    /// Records a new run. Nothing starts until [`Engine::run`].
    pub fn create_run(&self, project: &Path, requirement: &str) -> Result<String> {
        let requirement = checked_requirement(requirement)?;
        let id = run_id();
        let project_path = project.display().to_string();
        self.db(|store| {
            store.add_project(&project_path)?;
            store.create_session(&NewSession {
                id: &id,
                project_path: &project_path,
                requirement,
                workflow_name: None,
                workflow: None,
            })
        })?;
        Ok(id)
    }

    /// Records a run that follows `workflow`. Its plan is the workflow's steps, saved now; nothing
    /// starts until [`Engine::run`]. The run keeps its own copy of the workflow.
    pub fn create_workflow_run(
        &self,
        project: &Path,
        requirement: &str,
        workflow: &WorkflowDefinition,
    ) -> Result<String> {
        let requirement = checked_requirement(requirement)?;
        let plan = workflow::plan(workflow, requirement).map_err(EngineError::Invalid)?;
        let assigned: Vec<(String, String)> = plan
            .tasks
            .iter()
            .map(|task| (task.id.clone(), workflow::step_agent_id(&task.id)))
            .collect();
        let id = run_id();
        let project_path = project.display().to_string();
        self.db(|store| {
            store.add_project(&project_path)?;
            store.create_session(&NewSession {
                id: &id,
                project_path: &project_path,
                requirement,
                workflow_name: Some(&workflow.name),
                workflow: Some(workflow),
            })?;
            store.save_plan(&id, &plan, &assigned)
        })?;
        self.emit(EngineEvent::Plan {
            session_id: id.clone(),
            plan,
        });
        Ok(id)
    }

    /// Stops a run after its current task, or at once (`now`), giving the current task back to the
    /// queue with its changes undone.
    pub fn pause(&self, id: &str, now: bool) -> bool {
        let Ok(running) = self.running.lock() else {
            return false;
        };
        let Some(control) = running.get(id) else {
            return false;
        };
        control.pause.store(true, Ordering::SeqCst);
        if now {
            control.now.store(true, Ordering::SeqCst);
            control.stop_calls();
        }
        true
    }

    /// Whether any run is working now.
    pub fn anything_running(&self) -> bool {
        self.running
            .lock()
            .map(|running| !running.is_empty())
            .unwrap_or(true)
    }

    pub fn is_running(&self, id: &str) -> bool {
        self.running
            .lock()
            .map(|running| running.contains_key(id))
            .unwrap_or(false)
    }

    /// Marks a run as working until the guard is dropped, so nothing else starts on it meanwhile.
    /// `undoing` is the project when the work is an undo.
    fn claim(&self, id: &str, undoing: Option<String>) -> Result<(Arc<Control>, RunningGuard<'_>)> {
        let control = Arc::new(Control {
            undoing,
            ..Control::default()
        });
        let mut running = self
            .running
            .lock()
            .map_err(|_| EngineError::Invalid("engine state unavailable".into()))?;
        if running.contains_key(id) {
            return Err(EngineError::AlreadyRunning);
        }
        running.insert(id.to_string(), control.clone());
        let guard = RunningGuard {
            running: &self.running,
            id: id.to_string(),
        };
        Ok((control, guard))
    }

    /// Whether a run of this project is being undone now.
    fn being_undone(&self, project: &str) -> bool {
        self.running.lock().is_ok_and(|running| {
            running
                .values()
                .any(|control| control.undoing.as_deref() == Some(project))
        })
    }

    /// Runs (or resumes) a run until it completes, fails or is paused. It waits first while the
    /// project is being put back by an undo.
    pub async fn run(&self, id: &str, options: &RunOptions) -> Result<SessionStatus> {
        let (control, _guard) = self.claim(id, None)?;

        let session = self
            .db(|store| store.session(id))?
            .ok_or_else(|| EngineError::Invalid(format!("run {id} does not exist")))?;
        if !matches!(
            session.status,
            SessionStatus::Idle | SessionStatus::Paused | SessionStatus::Blocked
        ) {
            return Err(EngineError::Invalid(format!(
                "run {id} is {} and cannot start",
                session.status.as_str()
            )));
        }
        let key = project_key(&session.project_path);
        while self.being_undone(&key) {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let project = PathBuf::from(&session.project_path);
        let git = self.git.clone();
        let kept = session.checkpoint_ref.clone();
        let repo = blocking(move || match kept {
            Some(reference) => git.open_holding(&project, &reference),
            None => git.open(&project, true),
        });
        let repo = Folder::new(repo.await??);
        if session.checkpoint_ref.is_none() {
            let run = id.to_string();
            let reference = repo
                .git(move |repo| {
                    let snapshot = repo.snapshot(&format!("NOAH checkpoint before run {run}"))?;
                    repo.keep(&format!("checkpoints/{run}"), &snapshot)
                })
                .await?;
            self.db(|store| store.set_checkpoint(id, &reference))?;
        }

        if session.plan.is_none() {
            match self.plan(&session, options, &control, None).await? {
                Some(()) => {}
                None => return Ok(SessionStatus::Paused),
            }
        } else {
            self.set_run(id, SessionStatus::Executing, "")?;
        }

        let mut running = FuturesUnordered::new();
        // Task id, group, and whether it works in a worktree.
        let mut active: Vec<(String, AgentGroup, bool)> = Vec::new();
        let mut failure: Option<EngineError> = None;
        let mut rounds = 0;
        loop {
            let stopping = failure.is_some() || control.pause.load(Ordering::SeqCst);
            // A task working in the project folder has it to itself.
            let folder_busy = active.iter().any(|(_, _, isolated)| !isolated);
            if !stopping && !folder_busy {
                match self.next(id, options, &active) {
                    Ok(Next::Finished(SessionStatus::Completed, detail))
                        if options.setup.until_done && session.workflow.is_none() =>
                    {
                        let whole = self
                            .check_whole(&session, options, &repo, &control, detail, &mut rounds)
                            .await;
                        match whole {
                            Ok(Some(status)) => return Ok(status),
                            Ok(None) => continue,
                            Err(error) => {
                                // Unless planning the rest already ended the run, it can be resumed.
                                let _ = self.set_run(id, SessionStatus::Paused, &error.to_string());
                                return Err(error);
                            }
                        }
                    }
                    Ok(Next::Finished(status, detail)) => {
                        self.set_run(id, status, detail)?;
                        return Ok(status);
                    }
                    Ok(Next::Start { tasks, isolated }) => {
                        for task in tasks {
                            active.push((task.task_id.clone(), task.task.complexity, isolated));
                            running.push(
                                self.run_lane(task, &session, options, &repo, &control, isolated),
                            );
                        }
                    }
                    Err(error) => {
                        failure = Some(error);
                        control.pause.store(true, Ordering::SeqCst);
                        control.now.store(true, Ordering::SeqCst);
                        control.stop_calls();
                    }
                }
            }
            if active.is_empty() {
                return match failure {
                    Some(error) => {
                        let _ = self.set_run(id, SessionStatus::Paused, &error.to_string());
                        Err(error)
                    }
                    None => {
                        self.set_run(id, SessionStatus::Paused, "Paused")?;
                        Ok(SessionStatus::Paused)
                    }
                };
            }
            let Some((task_id, end)) = running.next().await else {
                continue;
            };
            active.retain(|(id, _, _)| *id != task_id);
            if let Err(error) = end {
                // Stop the others, give their tasks back, then report.
                failure.get_or_insert(error);
                control.pause.store(true, Ordering::SeqCst);
                control.now.store(true, Ordering::SeqCst);
                control.stop_calls();
            }
        }
    }

    /// Which ready tasks start now, or how the run ended when nothing is left to do. Tasks start in
    /// priority order while their group has room. They work in worktrees when more than one task
    /// works at a time. In a run that lets agents run commands, a task that needs them waits until
    /// nothing else works and then has the project folder to itself: a worktree has no installed
    /// packages or other ignored files.
    fn next(
        &self,
        id: &str,
        options: &RunOptions,
        active: &[(String, AgentGroup, bool)],
    ) -> Result<Next> {
        let tasks = self.db(|store| store.tasks(id))?;
        self.unblock(&tasks, active)?;
        let tasks = self.db(|store| store.tasks(id))?;
        let mut ready: Vec<&TaskRow> = tasks
            .iter()
            .filter(|task| task.status == TaskStatus::Ready)
            .filter(|task| !active.iter().any(|(id, _, _)| *id == task.task_id))
            .collect();
        ready.sort_by_key(|task| priority_rank(task.task.priority));
        if ready.is_empty() && active.is_empty() {
            let all_done = tasks.iter().all(|task| task.status.lets_others_start());
            let stuck = tasks.iter().any(|task| !task.status.is_terminal());
            return Ok(if all_done {
                Next::Finished(SessionStatus::Completed, "All tasks completed")
            } else if stuck {
                Next::Finished(SessionStatus::Failed, "Some tasks could not start")
            } else {
                Next::Finished(SessionStatus::Failed, "Some tasks did not finish")
            });
        }
        let mut start: Vec<TaskRow> = Vec::new();
        for task in ready {
            if options.allow_shell && task.task.needs_commands {
                if active.is_empty() && start.is_empty() {
                    start.push(task.clone());
                    break;
                }
                continue;
            }
            let group = task.task.complexity;
            let limit = options.policy(group).concurrency.max(1) as usize;
            let busy = active
                .iter()
                .filter(|(_, other, _)| *other == group)
                .count()
                + start
                    .iter()
                    .filter(|other| other.task.complexity == group)
                    .count();
            if busy < limit {
                start.push(task.clone());
            }
        }
        let isolated = !active.is_empty() || start.len() > 1;
        Ok(Next::Start {
            tasks: start,
            isolated,
        })
    }

    async fn run_lane(
        &self,
        row: TaskRow,
        session: &SessionRow,
        options: &RunOptions,
        repo: &Folder,
        control: &Control,
        isolated: bool,
    ) -> (String, Result<TaskEnd>) {
        let mut lane = None;
        let end = self
            .run_task(&row, session, options, repo, control, isolated, &mut lane)
            .await;
        if let Some(lane) = lane {
            lane.close().await;
        }
        (row.task_id, end)
    }

    /// The Orchestrator looks at everything the run did and says whether the request is met. When
    /// something is missing, it plans the rest, and `None` lets the run go on with the new tasks.
    /// Otherwise the run is over (or paused) and this is how.
    async fn check_whole(
        &self,
        session: &SessionRow,
        options: &RunOptions,
        repo: &Folder,
        control: &Control,
        done: &str,
        rounds: &mut u32,
    ) -> Result<Option<SessionStatus>> {
        let id = session.id.as_str();
        self.set_run(id, SessionStatus::Verifying, "Checking the whole result")?;
        let end = |status: SessionStatus, detail: &str| {
            self.set_run(id, status, detail)?;
            Ok(Some(status))
        };
        let checkpoint = self
            .db(|store| store.session(id))?
            .and_then(|stored| stored.checkpoint_ref)
            .ok_or_else(|| EngineError::Invalid("the run has no checkpoint".into()))?;
        let (changed, diff) = repo
            .git(move |repo| changes_since_start(repo, &checkpoint))
            .await?;
        let tasks = self.db(|store| store.tasks(id))?;
        let finished: Vec<Value> = tasks
            .iter()
            .map(|task| {
                let summary = task.output.as_ref().map(|output| &output["summary"]);
                json!({ "title": task.task.title, "status": task.status, "summary": summary })
            })
            .collect();
        let mut criteria = vec!["Everything the request asks for is done and works together"];
        let done_when = options.setup.done_when.trim();
        if !done_when.is_empty() {
            criteria.push(done_when);
        }
        let data = json!({
            "task": {
                "title": "The whole request",
                "description": session.requirement,
                "acceptanceCriteria": criteria,
            },
            "project": options.project_data(),
            "finishedTasks": finished,
            "changedFiles": changed,
            "diff": diff,
            "reviewRule": format!("{WHOLE_RULE} {}", review_rule(options.allow_shell)),
        });
        let project = PathBuf::from(&session.project_path);
        let result = self
            .call(
                &options.orchestrator,
                InvocationKind::Review,
                data,
                &project,
                false,
                control,
                id,
                None,
                options,
                None,
            )
            .await;
        let review = match result {
            Err(_) if control.pause.load(Ordering::SeqCst) => {
                return end(SessionStatus::Paused, "Paused");
            }
            Ok(AgentResult::Review(review)) => review,
            // The work itself is done and was checked task by task: it is not lost over this.
            Ok(_) => {
                return end(
                    SessionStatus::Completed,
                    "All tasks completed; the check of the whole answered in the wrong format",
                );
            }
            Err(error) => {
                let detail = format!(
                    "All tasks completed; the check of the whole could not finish: {error}"
                );
                return end(SessionStatus::Completed, &detail);
            }
        };
        if review.verdict == Verdict::Pass {
            return end(SessionStatus::Completed, done);
        }
        if *rounds >= MORE_ROUNDS {
            let detail = format!("Something is still missing: {}", review.summary);
            return end(SessionStatus::Failed, &detail);
        }
        *rounds += 1;
        let missing = json!({
            "summary": review.summary,
            "findings": review.findings,
            "finishedTasks": finished,
        });
        match self.plan(session, options, control, Some(missing)).await? {
            Some(()) => Ok(None),
            None => Ok(Some(SessionStatus::Paused)),
        }
    }

    /// The shared notes of the project that still hold. The others are forgotten.
    async fn notes(&self, session: &SessionRow) -> Result<Vec<SharedNote>> {
        let project = session.project_path.as_str();
        let all = self.db(|store| store.shared_notes(project))?;
        let folder = PathBuf::from(project);
        let (good, old) = blocking(move || shared::sort_out(&folder, all)).await?;
        if !old.is_empty() {
            self.db(|store| store.delete_shared_notes(project, &old))?;
        }
        Ok(good)
    }

    /// Keeps what an agent learned for the ones after it.
    async fn share(
        &self,
        session: &SessionRow,
        task: Option<&str>,
        source: &str,
        drafts: &[NoteDraft],
    ) -> Result<()> {
        let drafts = noah_core::shared::tidy(drafts);
        if drafts.is_empty() {
            return Ok(());
        }
        let folder = PathBuf::from(&session.project_path);
        let notes = blocking(move || shared::with_files(&folder, drafts)).await?;
        self.db(|store| {
            store.add_shared_notes(&session.project_path, &session.id, task, source, &notes)
        })
    }

    /// Asks the Orchestrator for a plan. `missing` is what the check of the whole found: the plan is
    /// then only for that, and is added to the one the run has. `None` when the run was paused
    /// meanwhile.
    async fn plan(
        &self,
        session: &SessionRow,
        options: &RunOptions,
        control: &Control,
        missing: Option<Value>,
    ) -> Result<Option<()>> {
        let id = session.id.as_str();
        let detail = match &missing {
            Some(missing) => format!(
                "Planning what is still missing: {}",
                missing["summary"].as_str().unwrap_or_default()
            ),
            None => "Planning".to_string(),
        };
        self.set_run(id, SessionStatus::Planning, &detail)?;
        let (agents, teams) = options.scope(
            self.db(|store| store.agents())?,
            self.db(|store| store.teams())?,
        );
        let team: Vec<Value> = agents
            .iter()
            .filter(|agent| agent.enabled && agent.output_kind != OutputKind::Review)
            .map(|agent| {
                json!({ "specialty": agent.specialty, "group": agent.group, "edits": agent.output_kind == OutputKind::Edit, "runsCommands": options.allow_shell && can_run_commands(agent), "description": agent.description })
            })
            .collect();
        let commands_possible = options.allow_shell
            && agents
                .iter()
                .any(|agent| agent.enabled && can_run_commands(agent));
        let team_list: Vec<Value> = teams
            .iter()
            .filter(|team| team.enabled)
            .map(|team| {
                let members: Vec<Value> = agents
                    .iter()
                    .filter(|agent| agent.enabled && team.holds(&agent.id))
                    .map(|agent| json!({ "specialty": agent.specialty, "group": agent.group }))
                    .collect();
                json!({ "id": team.id, "name": team.name, "description": team.description, "agents": members })
            })
            .collect();
        let mut data = json!({
            "request": session.requirement,
            "teams": team_list,
            "teamRule": "Set each task's team to the id of the team that should do it, or null to let NOAH choose. The team then picks its own agent.",
            "specialists": team,
            "complexity": "easy: small and clear; medium: several files or some design; hard: architecture, security or risky changes",
            "commands": commands_rule(commands_possible),
            "atOnce": {
                "easy": options.policy(AgentGroup::Easy).concurrency,
                "medium": options.policy(AgentGroup::Medium).concurrency,
                "hard": options.policy(AgentGroup::Hard).concurrency,
            },
        });
        data["shared"] = json!({ "notes": shared::choose(&self.notes(session).await?, id, None) });
        let project = options.project_data();
        if !project.is_null() {
            data["project"] = project;
            data["projectRule"] = json!(PROJECT_RULE);
        }
        let follows = missing.is_some();
        if let Some(missing) = missing {
            data["stillMissing"] = missing;
            data["stillMissingRule"] = json!(MISSING_RULE);
        }
        let outcome = self
            .call(
                &options.orchestrator,
                InvocationKind::Plan,
                data,
                &PathBuf::from(&session.project_path),
                false,
                control,
                id,
                None,
                options,
                None,
            )
            .await;
        let plan = match outcome {
            Ok(AgentResult::Plan(plan)) => plan,
            Err(ProviderError::Cancelled) if control.pause.load(Ordering::SeqCst) => {
                self.set_run(
                    id,
                    SessionStatus::Paused,
                    "Paused before the plan was ready",
                )?;
                return Ok(None);
            }
            Ok(_) => {
                self.set_run(
                    id,
                    SessionStatus::Failed,
                    "The Orchestrator did not return a plan",
                )?;
                return Err(EngineError::Invalid(
                    "the Orchestrator did not return a plan".into(),
                ));
            }
            Err(error) => {
                let detail = format!("Planning failed: {error}");
                self.set_run(id, SessionStatus::Failed, &detail)?;
                return Err(EngineError::Invalid(detail));
            }
        };
        // Each task gets the agent its team picks. The team kept on the task is one that holds that
        // agent, so a wrong team id from the Orchestrator never shows up in the tree.
        let mut plan = plan;
        if follows {
            // Ids that no task of the run has yet.
            let taken = self.db(|store| store.tasks(id))?;
            let round = (2..)
                .find(|round| {
                    let start = format!("r{round}-");
                    !taken.iter().any(|task| task.task_id.starts_with(&start))
                })
                .unwrap_or(2);
            for task in &mut plan.tasks {
                task.id = format!("r{round}-{}", task.id);
                for needed in &mut task.dependencies {
                    *needed = format!("r{round}-{needed}");
                }
            }
        }
        let mut assigned: Vec<(String, String)> = Vec::new();
        for task in &mut plan.tasks {
            if let Some(agent) = pick_worker(&agents, &teams, task) {
                task.team = team_for(&teams, task.team.as_deref(), &agent.id);
                assigned.push((task.id.clone(), agent.id.clone()));
            } else {
                task.team = None;
            }
        }
        self.db(|store| store.save_plan(id, &plan, &assigned))?;
        self.share(session, None, "Plan", &plan.notes).await?;
        self.emit(EngineEvent::Plan {
            session_id: id.into(),
            plan,
        });
        self.set_run(id, SessionStatus::Executing, "")?;
        Ok(Some(()))
    }

    /// Opens tasks whose dependencies finished, and cancels tasks whose dependencies failed. A
    /// dependency still in `active` is not finished yet: its worktree is being cleared.
    fn unblock(&self, tasks: &[TaskRow], active: &[(String, AgentGroup, bool)]) -> Result<()> {
        let status_of = |id: &str| {
            tasks
                .iter()
                .find(|task| task.task_id == id)
                .map(|task| task.status)
        };
        for task in tasks
            .iter()
            .filter(|task| task.status == TaskStatus::Blocked)
            .filter(|task| {
                let needs = &task.task.dependencies;
                !active.iter().any(|(id, _, _)| needs.contains(id))
            })
        {
            let deps: Vec<Option<TaskStatus>> = task
                .task
                .dependencies
                .iter()
                .map(|dep| status_of(dep))
                .collect();
            if deps
                .iter()
                .all(|status| status.is_some_and(TaskStatus::lets_others_start))
            {
                self.set_task(task, TaskStatus::Ready, None, "")?;
            } else if let Some(position) = deps.iter().position(|status| {
                status.is_none_or(|status| status.is_terminal() && !status.lets_others_start())
            }) {
                // The title, because this is shown to the user; a missing task has only its id.
                let needed = &task.task.dependencies[position];
                let name = tasks
                    .iter()
                    .find(|other| &other.task_id == needed)
                    .map_or(needed.as_str(), |other| other.task.title.as_str());
                let detail = format!("Needs task '{name}', which did not finish");
                self.set_task(task, TaskStatus::Cancelled, None, &detail)?;
            }
        }
        Ok(())
    }

    /// Calls an agent. A call that does not edit files moves to the next CLI in the backup order
    /// when its CLI cannot be used; editing work moves in [`Engine::run_task`], after its attempt
    /// is undone.
    #[allow(clippy::too_many_arguments)]
    async fn call(
        &self,
        agent: &AgentDefinition,
        kind: InvocationKind,
        data: Value,
        workdir: &Path,
        allow_shell: bool,
        control: &Control,
        session_id: &str,
        task_id: Option<&str>,
        options: &RunOptions,
        seat: Option<&Seat>,
    ) -> std::result::Result<AgentResult, ProviderError> {
        let mut data = data;
        if agent.use_project_memory
            && !options.project_memory.trim().is_empty()
            && let Value::Object(fields) = &mut data
        {
            fields.insert(
                "projectMemory".into(),
                Value::String(options.project_memory.clone()),
            );
        }
        if let Some(accounts) = &options.accounts
            && seat.is_none()
        {
            return self
                .call_an_account(
                    accounts, agent, kind, data, workdir, control, session_id, task_id, options,
                )
                .await;
        }
        let mut current = agent.clone();
        let mut tried = vec![agent.provider_id];
        loop {
            let result = self
                .call_once(
                    &current,
                    seat,
                    kind,
                    data.clone(),
                    workdir,
                    allow_shell,
                    control,
                    session_id,
                    task_id,
                )
                .await;
            if let Err(error) = &result
                && !kind.edits_files()
                && error.cli_unusable()
                && seat.is_none()
                && let Some(next) = options.backup_after(current.provider_id, &tried)
            {
                self.emit(EngineEvent::Switched {
                    session_id: session_id.into(),
                    task_id: task_id.map(String::from),
                    from: current.provider_id,
                    to: next.provider_id,
                    reason: error.to_string(),
                    from_account: None,
                    to_account: None,
                });
                tried.push(next.provider_id);
                current = on_backup(&current, &next);
                continue;
            }
            return result;
        }
    }

    /// A call that edits nothing, made with the accounts the user chose for the run. It moves to the
    /// next account when one cannot be used.
    #[allow(clippy::too_many_arguments)]
    async fn call_an_account(
        &self,
        accounts: &RunAccounts,
        agent: &AgentDefinition,
        kind: InvocationKind,
        data: Value,
        workdir: &Path,
        control: &Control,
        session_id: &str,
        task_id: Option<&str>,
        options: &RunOptions,
    ) -> std::result::Result<AgentResult, ProviderError> {
        let manages = agent.id == options.orchestrator.id;
        let mut tried = Tried::default();
        let mut last: Option<(ProviderError, RunAccount)> = None;
        loop {
            let next =
                control
                    .accounts
                    .pick(accounts, agent, manages, &options.backup_order, &tried);
            let Some((worker, seat)) = next else {
                return Err(match last {
                    Some((error, _)) => error,
                    None => ProviderError::Setup(NO_ACCOUNT.into()),
                });
            };
            if let Some((error, before)) = &last {
                self.moved(session_id, task_id, before, &seat.account, error);
            }
            let result = self
                .call_once(
                    &worker,
                    Some(&seat),
                    kind,
                    data.clone(),
                    workdir,
                    false,
                    control,
                    session_id,
                    task_id,
                )
                .await;
            match result {
                Err(error) if error.cli_unusable() => {
                    control.accounts.failed(&seat.account, &error, &mut tried);
                    last = Some((error, seat.account.clone()));
                }
                other => return other,
            }
        }
    }

    /// Notes that work went from one account to another.
    fn moved(
        &self,
        session_id: &str,
        task_id: Option<&str>,
        from: &RunAccount,
        to: &RunAccount,
        error: &ProviderError,
    ) {
        self.emit(EngineEvent::Switched {
            session_id: session_id.into(),
            task_id: task_id.map(String::from),
            from: from.provider_id,
            to: to.provider_id,
            reason: error.to_string(),
            from_account: Some(from.name.clone()),
            to_account: Some(to.name.clone()),
        });
    }

    #[allow(clippy::too_many_arguments)]
    async fn call_once(
        &self,
        agent: &AgentDefinition,
        seat: Option<&Seat>,
        kind: InvocationKind,
        data: Value,
        workdir: &Path,
        allow_shell: bool,
        control: &Control,
        session_id: &str,
        task_id: Option<&str>,
    ) -> std::result::Result<AgentResult, ProviderError> {
        let cancel = Cancel::new();
        let key = control.next_call.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut calls) = control.calls.lock() {
            calls.insert(key, cancel.clone());
        }
        if control.now.load(Ordering::SeqCst) {
            cancel.cancel();
        }
        if let Some(seat) = seat {
            self.emit(EngineEvent::Account {
                session_id: session_id.into(),
                task_id: task_id.map(String::from),
                agent_id: agent.id.clone(),
                provider: seat.account.provider_id,
                account: seat.account.name.clone(),
            });
        }
        let request = CallRequest {
            agent: agent.clone(),
            login: seat.map_or(Login::Active, |seat| seat.account.login.clone()),
            kind,
            data,
            workdir: workdir.to_path_buf(),
            allow_shell: allow_shell && kind.edits_files() && can_run_commands(agent),
            model: (agent.model_id != AUTO_MODEL).then(|| agent.model_id.clone()),
            cancel,
        };
        let on_event = |event: ProviderEvent| {
            self.emit(EngineEvent::Agent {
                session_id: session_id.into(),
                task_id: task_id.map(String::from),
                agent_id: agent.id.clone(),
                event,
            });
        };
        let result = self.caller.call(request, &on_event).await;
        if let Ok(mut calls) = control.calls.lock() {
            calls.remove(&key);
        }
        result.map(|outcome| outcome.result)
    }

    async fn restore(
        &self,
        folder: &Folder,
        base: &str,
        changes: &[Change],
        session: &str,
        task: Option<&str>,
        reason: &str,
    ) -> Result<()> {
        if changes.is_empty() {
            return Ok(());
        }
        let (snapshot, files) = (base.to_string(), changes.to_vec());
        folder
            .git(move |repo| repo.restore(&snapshot, &files))
            .await?;
        self.restored(session, task, changes, reason);
        Ok(())
    }

    fn restored(&self, session: &str, task: Option<&str>, changes: &[Change], reason: &str) {
        self.emit(EngineEvent::FilesRestored {
            session_id: session.into(),
            task_id: task.map(String::from),
            paths: changes.iter().map(|change| change.path.clone()).collect(),
            reason: reason.into(),
        });
    }

    /// Works one task until it is done, out of attempts, or paused. `repo` is the project folder;
    /// with `isolated`, each attempt works in its own worktree and accepted work is copied in. The
    /// worktree of the last attempt is left in `lane` for the caller to close.
    #[allow(clippy::too_many_arguments)]
    async fn run_task(
        &self,
        row: &TaskRow,
        session: &SessionRow,
        options: &RunOptions,
        repo: &Folder,
        control: &Control,
        isolated: bool,
        lane: &mut Option<Lane>,
    ) -> Result<TaskEnd> {
        let id = session.id.as_str();
        let task_id = row.task_id.as_str();
        let task = &row.task;
        let step = session
            .workflow
            .as_ref()
            .and_then(|workflow| workflow::steps(workflow).remove(task_id));
        // Beside other tasks it works in a worktree, where commands would miss installed packages.
        let commands = options.allow_shell && !isolated;
        // A workflow step is checked by the steps the user drew, not by the group's reviewers.
        let policy = match &step {
            Some(step) => GroupPolicy {
                max_attempts: step.agent.max_attempts,
                review: false,
                orchestrator_signoff: false,
                ..options.policy(task.complexity)
            },
            None => options.policy(task.complexity),
        };
        let mut status;
        let mut attempts_used = row.attempt;
        let mut feedback: Option<String> = None;
        // CLIs that could not be used for this task, and the backup CLI it moved to.
        let mut tried: Vec<ProviderId> = Vec::new();
        let mut backup: Option<PriorityEntry> = None;
        // The same for a run whose accounts the user chose.
        let mut tried_accounts = Tried::default();

        loop {
            let chosen = match &step {
                Some(step) => step.agent.clone(),
                None => {
                    let (agents, teams) = options.scope(
                        self.db(|store| store.agents())?,
                        self.db(|store| store.teams())?,
                    );
                    let Some(agent) = pick_worker(&agents, &teams, task).cloned() else {
                        let detail = "No enabled agent can take this task. Enable one on the Agents page, then retry.";
                        self.set_task(row, TaskStatus::Failed, None, detail)?;
                        return Ok(TaskEnd::Failed);
                    };
                    // Trying anyway would only use quota: the agent could not do what is asked.
                    if task.needs_commands && !(options.allow_shell && can_run_commands(&agent)) {
                        let detail = commands_missing(options.allow_shell);
                        self.set_task(row, TaskStatus::Failed, Some(&agent.id), detail)?;
                        return Ok(TaskEnd::Failed);
                    }
                    agent.following(&options.orchestrator)
                }
            };
            if tried.is_empty() {
                tried.push(chosen.provider_id);
            }
            // A drawn step names its own CLI, so it only works through an account of that CLI.
            let accounts = options.accounts.as_ref().filter(|accounts| {
                let own = |account: &RunAccount| account.provider_id == chosen.provider_id;
                step.is_none() || own(&accounts.manager) || accounts.helpers.iter().any(own)
            });
            let mut seat: Option<Seat> = None;
            let agent = match (&accounts, &backup) {
                (Some(accounts), _) => {
                    let Some((agent, taken)) = control.accounts.pick(
                        accounts,
                        &chosen,
                        false,
                        &options.backup_order,
                        &tried_accounts,
                    ) else {
                        self.set_task(row, TaskStatus::Failed, Some(&chosen.id), NO_ACCOUNT)?;
                        return Ok(TaskEnd::Failed);
                    };
                    seat = Some(taken);
                    agent
                }
                (None, Some(entry)) => on_backup(&chosen, entry),
                (None, None) => chosen.clone(),
            };
            if attempts_used >= policy.max_attempts {
                self.set_task(
                    row,
                    TaskStatus::Failed,
                    Some(&agent.id),
                    feedback.as_deref().unwrap_or("No attempts left"),
                )?;
                return Ok(TaskEnd::Failed);
            }
            self.set_task(row, TaskStatus::Assigned, Some(&agent.id), "")?;
            self.db(|store| store.set_task_agent(id, task_id, &agent.id))?;
            if let Some(last) = lane.take() {
                last.close().await;
            }
            let before = format!("NOAH before {task_id} in {id}");
            let base = if isolated {
                let dir = self.lane_dir();
                let target = dir.clone();
                let (base, work) = repo
                    .git(move |repo| {
                        let base = repo.snapshot(&before)?;
                        let work = repo.add_worktree(&target, &base)?;
                        Ok((base, work))
                    })
                    .await?;
                *lane = Some(Lane {
                    main: repo.clone(),
                    dir,
                    folder: Folder::new(work),
                    closed: false,
                });
                base
            } else {
                repo.git(move |repo| repo.snapshot(&before)).await?
            };
            // Where the agent works: the project folder, or this attempt's worktree.
            let work = lane.as_ref().map_or(repo, |lane| &lane.folder);
            let workdir = match lane.as_ref() {
                Some(lane) => lane.folder.repo.project_dir(),
                None => PathBuf::from(&session.project_path),
            };
            let worktree = lane.as_ref().map(|lane| lane.dir.display().to_string());
            let number = self.db(|store| {
                store.begin_attempt(id, task_id, &agent.id, &base, worktree.as_deref())
            })?;
            attempts_used += 1;
            let mut detail = format!("Attempt {attempts_used} of {}", policy.max_attempts);
            if commands && call_kind(&agent).edits_files() && !can_run_commands(&agent) {
                detail.push_str(
                    " · This agent cannot run commands: turn on Run commands in its tools",
                );
            }
            self.set_task(row, TaskStatus::Running, Some(&agent.id), &detail)?;
            status = TaskStatus::Running;

            let reviewing = step.as_ref().is_some_and(|step| step.review);
            let kind = if reviewing {
                InvocationKind::Review
            } else {
                call_kind(&agent)
            };
            let data = match &step {
                Some(step) => {
                    self.step_data(session, row, step, work, attempts_used, &feedback)
                        .await?
                }
                None => {
                    json!({ "task": task, "attempt": attempts_used, "feedback": feedback, "projectFolder": "." })
                }
            };
            let mut data = data;
            if !reviewing {
                let tasks = self.db(|store| store.tasks(id))?;
                data["shared"] = json!({
                    "notes": shared::choose(&self.notes(session).await?, id, Some(task)),
                    "go": shared::go(&tasks, task_id),
                });
            }
            let project = options.project_data();
            if !project.is_null() {
                data["project"] = project;
            }
            let result = self
                .call(
                    &agent,
                    kind,
                    data,
                    &workdir,
                    commands,
                    control,
                    id,
                    Some(task_id),
                    options,
                    seat.as_ref(),
                )
                .await;

            if matches!(result, Err(ProviderError::Cancelled))
                && control.pause.load(Ordering::SeqCst)
            {
                return self
                    .give_back(row, &agent.id, number, &base, repo, lane.is_some())
                    .await;
            }
            // Where the work goes when its CLI, or the account, cannot be used.
            let mut next = None;
            if let Err(error) = &result
                && error.cli_unusable()
            {
                if let (Some(accounts), Some(seat)) = (accounts, &seat) {
                    control
                        .accounts
                        .failed(&seat.account, error, &mut tried_accounts);
                    next = control
                        .accounts
                        .pick(
                            accounts,
                            &chosen,
                            false,
                            &options.backup_order,
                            &tried_accounts,
                        )
                        .map(|(agent, seat)| (agent.provider_id, Some(seat.account.clone())));
                } else if kind.edits_files() {
                    next = options
                        .backup_after(agent.provider_id, &tried)
                        .map(|entry| {
                            let to = entry.provider_id;
                            tried.push(to);
                            backup = Some(entry);
                            (to, None)
                        });
                }
            }
            if let (Err(error), Some((to, account))) = (&result, next) {
                // This CLI cannot do the work: undo what it may have done, give the attempt back,
                // and let the next CLI in the backup order try.
                if lane.is_none() {
                    let (_, changes) = repo.changes_since(&base, "NOAH: switching CLI").await?;
                    self.restore(
                        repo,
                        &base,
                        &changes,
                        id,
                        Some(task_id),
                        "The CLI could not be used; its changes were undone",
                    )
                    .await?;
                }
                self.db(|store| store.return_attempt(id, task_id, number))?;
                attempts_used -= 1;
                self.set_task(
                    row,
                    TaskStatus::Interrupted,
                    Some(&agent.id),
                    &error.to_string(),
                )?;
                self.set_task(
                    row,
                    TaskStatus::Ready,
                    Some(&agent.id),
                    &format!("Moving to {}", noah_providers::adapter::name(to)),
                )?;
                match (&seat, account) {
                    (Some(seat), Some(account)) => {
                        self.moved(id, Some(task_id), &seat.account, &account, error);
                    }
                    _ => self.emit(EngineEvent::Switched {
                        session_id: id.into(),
                        task_id: Some(task_id.into()),
                        from: agent.provider_id,
                        to,
                        reason: error.to_string(),
                        from_account: None,
                        to_account: None,
                    }),
                }
                continue;
            }

            let failure = match result {
                Err(error) => Some(error.to_string()),
                Ok(AgentResult::Review(review)) if reviewing => {
                    // A Review step only reads; anything it changed is put back.
                    let (_, changes) = work.changes_since(&base, "NOAH: after review step").await?;
                    self.restore(
                        work,
                        &base,
                        &changes,
                        id,
                        Some(task_id),
                        "A review step may not change files",
                    )
                    .await?;
                    let decides = session
                        .workflow
                        .as_ref()
                        .is_some_and(|workflow| workflow::decides(workflow, task_id));
                    let passed = review.verdict == Verdict::Pass;
                    let output = json!({
                        "verdict": review.verdict,
                        "summary": review.summary,
                        "findings": review.findings,
                        "agentId": agent.id,
                    });
                    self.db(|store| {
                        store.set_task_output(id, task_id, &output)?;
                        store.finish_attempt(
                            id,
                            task_id,
                            number,
                            if passed || decides {
                                "completed"
                            } else {
                                "failed"
                            },
                            &review.summary,
                        )
                    })?;
                    if !passed && !decides {
                        // Nothing after this step is drawn for a failed review: the run stops.
                        let detail = format!("The review did not pass: {}", review.summary);
                        self.set_task(row, TaskStatus::Failed, Some(&agent.id), &detail)?;
                        return Ok(TaskEnd::Failed);
                    }
                    self.set_task(
                        row,
                        TaskStatus::Verifying,
                        Some(&agent.id),
                        "Reading the verdict",
                    )?;
                    let detail = match (decides, passed) {
                        (false, _) => "Passed".to_string(),
                        (true, true) => format!("Approved: {}", review.summary),
                        (true, false) => format!("Needs changes: {}", review.summary),
                    };
                    self.set_task(row, TaskStatus::Completed, Some(&agent.id), &detail)?;
                    if decides && let Some(workflow) = &session.workflow {
                        let outcome = if passed {
                            Outcome::Approved
                        } else {
                            Outcome::NeedsChanges
                        };
                        self.skip_route(id, workflow, task_id, outcome)?;
                    }
                    return Ok(TaskEnd::Completed);
                }
                Ok(AgentResult::Execute(worker)) => {
                    let acceptance = self
                        .accept(
                            row,
                            &agent,
                            &worker.summary,
                            kind,
                            &base,
                            session,
                            &policy,
                            commands,
                            options,
                            work,
                            &workdir,
                            control,
                            &mut status,
                        )
                        .await?;
                    let mut met = Vec::new();
                    let review = match acceptance {
                        Acceptance::Rejected(reason) => Some(reason),
                        Acceptance::Accepted {
                            after,
                            changes,
                            criteria,
                        } => {
                            met = criteria;
                            // Work done in a worktree goes into the project folder now.
                            if lane.is_some() {
                                self.merge(repo, &base, &after, changes).await?
                            } else {
                                None
                            }
                        }
                    };
                    if review.is_none() {
                        self.db(|store| {
                            store.set_task_output(
                                id,
                                task_id,
                                &json!({ "summary": worker.summary, "agentId": agent.id, "criteria": met }),
                            )?;
                            store.finish_attempt(id, task_id, number, "completed", "")
                        })?;
                        self.share(session, Some(task_id), &task.title, &worker.notes)
                            .await?;
                        self.set_task(row, TaskStatus::Completed, Some(&agent.id), "")?;
                        return Ok(TaskEnd::Completed);
                    }
                    review
                }
                Ok(_) => Some("The agent answered in the wrong format".into()),
            };
            if control.now.load(Ordering::SeqCst) {
                // "Pause now" stopped a check of this attempt: the attempt does not count.
                return self
                    .give_back(row, &agent.id, number, &base, repo, lane.is_some())
                    .await;
            }
            let detail = failure.unwrap_or_default();
            self.db(|store| store.finish_attempt(id, task_id, number, "failed", &detail))?;
            // Each new attempt starts from the project as it was before this one. A worktree is
            // simply removed; the project folder never saw its changes.
            if lane.is_none() {
                let (_, changes) = repo.changes_since(&base, "NOAH: failed attempt").await?;
                self.restore(
                    repo,
                    &base,
                    &changes,
                    id,
                    Some(task_id),
                    "The attempt failed; its changes were undone",
                )
                .await?;
            }
            if attempts_used >= policy.max_attempts {
                self.set_task(row, TaskStatus::Failed, Some(&agent.id), &detail)?;
                return Ok(TaskEnd::Failed);
            }
            if status != TaskStatus::ChangesRequested {
                self.set_task(row, TaskStatus::ChangesRequested, Some(&agent.id), &detail)?;
            }
            self.set_task(row, TaskStatus::Retrying, Some(&agent.id), &detail)?;
            feedback = Some(detail);
            if control.pause.load(Ordering::SeqCst) {
                self.set_task(row, TaskStatus::Interrupted, Some(&agent.id), "Paused")?;
                self.set_task(row, TaskStatus::Ready, Some(&agent.id), "Waiting to resume")?;
                return Ok(TaskEnd::Paused);
            }
        }
    }

    /// Gives a paused attempt back: its changes are undone (a worktree is just removed), the attempt
    /// is not counted, and the task waits to resume.
    async fn give_back(
        &self,
        row: &TaskRow,
        agent: &str,
        number: u32,
        base: &str,
        repo: &Folder,
        isolated: bool,
    ) -> Result<TaskEnd> {
        let (id, task_id) = (row.session_id.as_str(), row.task_id.as_str());
        if !isolated {
            let (_, changes) = repo.changes_since(base, "NOAH: paused task").await?;
            self.restore(
                repo,
                base,
                &changes,
                id,
                Some(task_id),
                "The task was paused before it finished",
            )
            .await?;
        }
        self.db(|store| store.return_attempt(id, task_id, number))?;
        self.set_task(row, TaskStatus::Interrupted, Some(agent), "Paused")?;
        self.set_task(row, TaskStatus::Ready, Some(agent), "Waiting to resume")?;
        Ok(TaskEnd::Paused)
    }

    /// Copies accepted work from a worktree into the project folder. When the project folder
    /// changed any of the same files since the attempt started (another task finished first), it
    /// copies nothing and returns why, so the attempt is tried again on the new version. Looking and
    /// copying are one turn, so two tasks can never both find the same file unchanged.
    async fn merge(
        &self,
        repo: &Folder,
        base: &str,
        after: &str,
        changes: Vec<Change>,
    ) -> Result<Option<String>> {
        let (base, after) = (base.to_string(), after.to_string());
        repo.git(move |repo| {
            let (_, meanwhile) =
                repo.changes_since(&base, "NOAH: project before adding a task's work")?;
            let clashes: Vec<&str> = changes
                .iter()
                .filter(|change| meanwhile.iter().any(|other| other.path == change.path))
                .map(|change| change.path.as_str())
                .take(10)
                .collect();
            if !clashes.is_empty() {
                return Ok(Some(format!(
                    "Another task changed the same files first ({}); trying again on the new version",
                    clashes.join(", ")
                )));
            }
            repo.apply(&after, &changes)?;
            Ok(None)
        })
        .await
    }

    /// Checks finished work in `repo` (the project folder or the attempt's worktree).
    #[allow(clippy::too_many_arguments)]
    async fn accept(
        &self,
        row: &TaskRow,
        agent: &AgentDefinition,
        summary: &str,
        kind: InvocationKind,
        base: &str,
        session: &SessionRow,
        policy: &GroupPolicy,
        commands: bool,
        options: &RunOptions,
        repo: &Folder,
        workdir: &Path,
        control: &Control,
        status: &mut TaskStatus,
    ) -> Result<Acceptance> {
        let id = session.id.as_str();
        let task = &row.task;
        let (after, changes) = repo.changes_since(base, "NOAH: after task").await?;
        // A writing-only agent may change nothing; an editor may change only what both the task
        // and the agent's own permissions allow.
        let scopes_ok = |path: &str| {
            kind.edits_files()
                && noah_gitops::scope::allowed(&task.allowed_paths, path)
                && noah_gitops::scope::allowed(&agent.path_permissions, path)
                && options.may_change(path)
        };
        let outside: Vec<Change> = changes
            .iter()
            .filter(|change| !repo.repo.project_path(&change.path).is_some_and(scopes_ok))
            .cloned()
            .collect();
        if !outside.is_empty() {
            self.restore(
                repo,
                base,
                &outside,
                id,
                Some(&row.task_id),
                "Changed outside the task's allowed paths",
            )
            .await?;
            let paths: Vec<&str> = outside
                .iter()
                .map(|change| change.path.as_str())
                .take(10)
                .collect();
            return Ok(Acceptance::Rejected(format!(
                "Changed files outside the allowed paths ({}); those changes were undone",
                paths.join(", ")
            )));
        }

        self.set_task(
            row,
            TaskStatus::Verifying,
            Some(&agent.id),
            "Checking the result",
        )?;
        *status = TaskStatus::Verifying;
        let (place, checked, count) = (workdir.to_path_buf(), task.clone(), changes.len());
        let edits = kind.edits_files();
        if let Err(problem) = blocking(move || verify::run(&place, &checked, count, edits)).await? {
            return Ok(Acceptance::Rejected(problem));
        }
        if !policy.review && !policy.orchestrator_signoff {
            return Ok(Acceptance::Accepted {
                after,
                changes,
                criteria: Vec::new(),
            });
        }

        let changed: Vec<String> = changes.iter().map(|change| change.path.clone()).collect();
        let (from, to, paths) = (base.to_string(), after.clone(), changed.clone());
        let diff = repo
            .git(move |repo| repo.diff(&from, &to, &paths, 200_000))
            .await?;
        let worker_ran = commands && kind.edits_files() && can_run_commands(agent);
        let mut evidence = json!({ "task": task, "workerSummary": summary, "changedFiles": changed, "diff": diff, "reviewRule": review_rule(worker_ran) });
        let project = options.project_data();
        if !project.is_null() {
            evidence["project"] = project;
        }
        let agents = self.db(|store| store.agents())?;
        let teams = self.db(|store| store.teams())?;
        let mut reviewers: Vec<(AgentDefinition, &str)> = Vec::new();
        if policy.review {
            match pick_reviewer(&agents, &teams, task.team.as_deref(), task.complexity) {
                Some(reviewer) => {
                    reviewers.push((reviewer.clone().following(&options.orchestrator), "review"))
                }
                None => {
                    return Ok(Acceptance::Rejected(
                        "This group requires a review, but no review agent is enabled".into(),
                    ));
                }
            }
        }
        if policy.orchestrator_signoff {
            reviewers.push((options.orchestrator.clone(), "sign-off"));
        }
        self.set_task(row, TaskStatus::Reviewing, Some(&agent.id), "Under review")?;
        *status = TaskStatus::Reviewing;
        let mut criteria = Vec::new();
        for (reviewer, step) in reviewers {
            let result = self
                .call(
                    &reviewer,
                    InvocationKind::Review,
                    evidence.clone(),
                    workdir,
                    false,
                    control,
                    id,
                    Some(&row.task_id),
                    options,
                    None,
                )
                .await;
            if let Ok(AgentResult::Review(review)) = &result
                && !review.acceptance_criteria.is_empty()
            {
                criteria = review.acceptance_criteria.clone();
            }
            match result {
                Ok(AgentResult::Review(review)) if review.verdict == Verdict::Pass => {}
                Ok(AgentResult::Review(review)) => {
                    let findings: Vec<String> = review
                        .findings
                        .iter()
                        .take(10)
                        .map(|finding| {
                            format!("{} {}", finding.description, finding.required_correction)
                        })
                        .collect();
                    self.set_task(
                        row,
                        TaskStatus::ChangesRequested,
                        Some(&agent.id),
                        &review.summary,
                    )?;
                    *status = TaskStatus::ChangesRequested;
                    // The window shows which points are still open.
                    let output = json!({ "criteria": criteria });
                    self.db(|store| store.set_task_output(id, &row.task_id, &output))?;
                    return Ok(Acceptance::Rejected(format!(
                        "The {step} asked for changes: {} {}",
                        review.summary,
                        findings.join(" ")
                    )));
                }
                Ok(_) => {
                    return Ok(Acceptance::Rejected(format!(
                        "The {step} answered in the wrong format"
                    )));
                }
                Err(error) => {
                    return Ok(Acceptance::Rejected(format!(
                        "The {step} could not finish: {error}"
                    )));
                }
            }
        }
        Ok(Acceptance::Accepted {
            after,
            changes,
            criteria,
        })
    }

    /// What a workflow step is given: the run's request, its own task, and (if the step wants them)
    /// the results of the steps before it. A Review step also gets everything the run has changed.
    async fn step_data(
        &self,
        session: &SessionRow,
        row: &TaskRow,
        step: &Step,
        repo: &Folder,
        attempt: u32,
        feedback: &Option<String>,
    ) -> Result<Value> {
        let tasks = self.db(|store| store.tasks(&session.id))?;
        let previous: Vec<Value> = if step.include_previous_output {
            step.previous
                .iter()
                .filter_map(|id| tasks.iter().find(|task| &task.task_id == id))
                .map(|task| json!({ "step": task.task.title, "status": task.status, "output": task.output }))
                .collect()
        } else {
            Vec::new()
        };
        let mut data = json!({
            "request": session.requirement,
            "task": row.task,
            "attempt": attempt,
            "feedback": feedback,
            "previousSteps": previous,
            "projectFolder": ".",
        });
        if step.review {
            let checkpoint = self
                .db(|store| store.session(&session.id))?
                .and_then(|stored| stored.checkpoint_ref)
                .ok_or_else(|| EngineError::Invalid("the run has no checkpoint".into()))?;
            let (changed, diff) = repo
                .git(move |repo| changes_since_start(repo, &checkpoint))
                .await?;
            data["changedFiles"] = json!(changed);
            data["diff"] = json!(diff);
        }
        Ok(data)
    }

    /// Skips the steps on the route a Decision did not take.
    fn skip_route(
        &self,
        session_id: &str,
        workflow: &WorkflowDefinition,
        review_step: &str,
        outcome: Outcome,
    ) -> Result<()> {
        let skipped = workflow::skipped_by(workflow, review_step, outcome);
        for task in self.db(|store| store.tasks(session_id))? {
            if skipped.contains(&task.task_id) && task.status.can_become(TaskStatus::Skipped) {
                self.set_task(
                    &task,
                    TaskStatus::Skipped,
                    None,
                    "Not on the route the review chose",
                )?;
            }
        }
        Ok(())
    }

    /// "Retry" on a failed run: failed and cancelled tasks go back to the queue; completed ones stay.
    pub fn retry(&self, id: &str) -> Result<()> {
        if self.is_running(id) {
            return Err(EngineError::AlreadyRunning);
        }
        self.db(|store| {
            for task in store.tasks(id)? {
                if task.status.can_reopen() {
                    store.reopen_task(id, &task.task_id)?;
                }
            }
            store.reopen_session(id)
        })?;
        self.emit(EngineEvent::RunStatus {
            session_id: id.into(),
            status: SessionStatus::Paused,
            detail: "Ready to retry".into(),
        });
        Ok(())
    }

    /// "Stop": ends a run that is not working right now (pause it first). Unfinished tasks are
    /// cancelled; finished work and the project's files stay as they are (use Undo to go back).
    pub fn cancel(&self, id: &str) -> Result<()> {
        if self.is_running(id) {
            return Err(EngineError::AlreadyRunning);
        }
        let session = self
            .db(|store| store.session(id))?
            .ok_or_else(|| EngineError::Invalid(format!("run {id} does not exist")))?;
        if session.status.is_terminal() {
            return Ok(());
        }
        for task in self.db(|store| store.tasks(id))? {
            if task.status.can_become(TaskStatus::Cancelled) {
                self.set_task(&task, TaskStatus::Cancelled, None, "Stopped by the user")?;
            }
        }
        self.set_run(id, SessionStatus::Cancelled, "Stopped by the user")
    }

    /// Puts the project back as it was before the run. What the project looked like just before
    /// the undo is kept under `refs/noah/undone/<run>`, so the undo itself can be reversed in Git.
    pub fn undo(&self, id: &str) -> Result<Vec<Change>> {
        let session = self
            .db(|store| store.session(id))?
            .ok_or_else(|| EngineError::Invalid(format!("run {id} does not exist")))?;
        let (_, _guard) = self.claim(id, Some(project_key(&session.project_path)))?;
        let reference = session.checkpoint_ref.ok_or_else(|| {
            EngineError::Invalid("this run has no checkpoint to go back to".into())
        })?;
        let repo = self
            .git
            .open_holding(Path::new(&session.project_path), &reference)?;
        let checkpoint = repo.resolve(&reference)?;
        let before_undo = repo.snapshot(&format!("NOAH: project before undoing {id}"))?;
        repo.keep(&format!("undone/{id}"), &before_undo)?;
        let changes = repo.undo_to(&checkpoint)?;
        self.db(|store| store.forget_run_notes(id))?;
        self.emit(EngineEvent::FilesRestored {
            session_id: id.into(),
            task_id: None,
            paths: changes.iter().map(|change| change.path.clone()).collect(),
            reason: "Undo: the project is back to how it was before this run".into(),
        });
        Ok(changes)
    }

    /// After NOAH was closed mid-run: undoes the half-finished attempt of each interrupted task,
    /// puts the task back in the queue and pauses the run, so the user can resume it. The project
    /// as found is kept under `refs/noah/recovered/<run>` first, so nothing is lost.
    pub fn recover(&self) -> Result<Vec<String>> {
        let ids = self.db(|store| store.unfinished_sessions())?;
        for id in &ids {
            let Some(session) = self.db(|store| store.session(id))? else {
                continue;
            };
            let open = self.db(|store| store.open_attempts(id))?;
            let project = Path::new(&session.project_path);
            let repo = match &session.checkpoint_ref {
                Some(reference) => self.git.open_holding(project, reference),
                None => self.git.open(project, false),
            };
            if let Ok(repo) = repo {
                if !open.is_empty() {
                    let found =
                        repo.snapshot(&format!("NOAH: project found after {id} was interrupted"))?;
                    repo.keep(&format!("recovered/{id}"), &found)?;
                }
                for attempt in &open {
                    if let Some(dir) = &attempt.worktree {
                        // It worked beside other tasks: the project folder never saw its changes.
                        let _ = repo.remove_worktree(Path::new(dir));
                        continue;
                    }
                    if let Some(base) = &attempt.base_commit {
                        let changes = repo.changes(base, &repo.snapshot("NOAH: recovery")?)?;
                        if !changes.is_empty() {
                            repo.restore(base, &changes)?;
                            self.restored(
                                id,
                                Some(&attempt.task_id),
                                &changes,
                                "NOAH was closed before the task finished",
                            );
                        }
                    }
                }
            }
            for attempt in &open {
                self.db(|store| store.return_attempt(id, &attempt.task_id, attempt.attempt))?;
            }
            for task in self.db(|store| store.tasks(id))? {
                if task.status.can_become(TaskStatus::Interrupted) {
                    self.set_task(&task, TaskStatus::Interrupted, None, "NOAH was closed")?;
                    self.set_task(&task, TaskStatus::Ready, None, "Waiting to resume")?;
                }
            }
            let detail = "NOAH was closed while this run was working. Resume to continue.";
            if self.set_run(id, SessionStatus::Paused, detail).is_err() {
                self.set_run(id, SessionStatus::Failed, detail)?;
            }
        }
        Ok(ids)
    }
}

/// The files a run changed so far, and how.
fn changes_since_start(
    repo: &Repo,
    checkpoint: &str,
) -> noah_gitops::Result<(Vec<String>, String)> {
    let start = repo.resolve(checkpoint)?;
    let (now, changes) = repo.changes_since(&start, "NOAH: work to review")?;
    let changed: Vec<String> = changes.into_iter().map(|change| change.path).collect();
    let diff = repo.diff(&start, &now, &changed, 200_000)?;
    Ok((changed, diff))
}

const NO_ACCOUNT: &str = "None of the accounts chosen for this project can be used now. Choose another in Project setup, then retry.";

/// What the Orchestrator is told about the user's setup of the project.
const PROJECT_RULE: &str = "The user set up the project: about says what it is and doneWhen when the work counts as finished. The folder can hold several projects; allowed paths start at the folder, so a task in one of them names its path first, such as shop/src/**. Only projects with mayChange true may be changed, and nothing in neverChange: NOAH undoes every other change. Give work in different projects to separate tasks. Decide what is unclear yourself, in the way that fits the project best; the user is not asked again.";

const MISSING_RULE: &str = "The request was worked on already and the tasks in finishedTasks are done. Plan only what stillMissing says is not right yet. Do not repeat finished work.";

const WHOLE_RULE: &str = "This is the check of everything together, after each task was checked on its own. Read the changed files where the diff is cut short. Answer FAIL only for something the request or the criteria ask for that is missing or wrong, never for extra wishes, and name the file and what to do in the findings.";

/// Why a task that needs commands cannot start. Shown to the user, so it says what to turn on.
fn commands_missing(allowed: bool) -> &'static str {
    if allowed {
        "This task needs to run commands, but none of the agents for this run has “Run commands” in its tools. Turn it on for one on the Agents page, then retry."
    } else {
        "This task needs to run commands, but “Let agents run commands” is off for this run. Turn it on, then retry."
    }
}

/// What the Orchestrator is told about commands, so it does not ask for checks nobody can run.
/// `possible`: the run allows commands and at least one of its agents can run them.
fn commands_rule(possible: bool) -> &'static str {
    if possible {
        "Only the specialists with runsCommands true may run commands in this run, such as a build or the tests. Set needsCommands to true on a task that cannot be finished without running a command, and give it the specialty of one of them. Set it to false on every other task, and write its acceptance criteria so they can be judged by reading the changed files and the diff. Tasks with needsCommands work alone, one after another; the others work side by side and cannot run commands meanwhile. So do not ask for a build or tests in each of them: when the result should be built or tested, add one last task with needsCommands that depends on them, may change the same files, and fixes what fails."
    } else {
        "No agent can run any command in this run: no build, tests, server or browser. Write acceptance criteria and verification that can be judged by reading the changed files and the diff. Do not ask for a build, test run or visual check, and set needsCommands to false. Only when the request itself asks for the result of a command, put that part in a task of its own with needsCommands true: NOAH then stops at that task and tells the user what to turn on."
    }
}

/// What a reviewer is told about checks it cannot see run. Reviewers never run commands.
fn review_rule(worker_ran_commands: bool) -> &'static str {
    if worker_ran_commands {
        "You cannot run commands. The worker could; if the task asks for a build or tests, the worker's summary should report the result. Ask for changes for problems you can see in the diff, or when a required check is missing from the summary."
    } else {
        "Nobody could run commands for this task: no build, tests or browser. Judge the change by reading it. Do not ask for changes only because a build, test or visual check was not run; ask for changes only for problems you can see in the code or the diff."
    }
}
