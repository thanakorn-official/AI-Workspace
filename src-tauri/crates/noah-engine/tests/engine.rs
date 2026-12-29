//! The engine on temporary Git repositories and temporary SQLite files, with a scripted caller that
//! edits files the way a CLI would. No real account is used.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use noah_core::agents::{AgentDefinition, ProviderId, default_agents};
use noah_core::results::{AgentResult, InvocationKind};
use noah_core::setup::{RunProject, RunSetup};
use noah_core::status::{SessionStatus, TaskStatus};
use noah_core::workflow::WorkflowDefinition;
use noah_engine::{
    AgentCaller, CallRequest, Engine, EngineError, EngineEvent, Login, RunAccount, RunAccounts,
    RunOptions,
};
use noah_gitops::Git;
use noah_providers::fallback::PriorityEntry;
use noah_providers::{Outcome, ProviderError, ProviderEvent};
use noah_store::Store;
use serde_json::{Value, json};

// ---------------------------------------------------------------------------------------------
// Scripted caller

enum Reply {
    Answer(Value),
    Error(ProviderError),
    /// Wait until the engine cancels the call (pause), like a CLI still working.
    Hang,
    /// Work until this is true (30 seconds at most), then answer. How long the engine kept the call
    /// from working in between is noted in `held_up`.
    Until(Value, Box<dyn Fn() -> bool + Send>),
}

struct Action {
    writes: Vec<(&'static str, &'static str)>,
    reply: Reply,
}

fn answer(value: Value) -> Action {
    Action {
        writes: vec![],
        reply: Reply::Answer(value),
    }
}

fn edit(writes: Vec<(&'static str, &'static str)>, summary: &str) -> Action {
    Action {
        writes,
        reply: Reply::Answer(json!({ "summary": summary })),
    }
}

#[derive(Clone, Debug)]
struct Call {
    agent: String,
    kind: InvocationKind,
    data: Value,
    /// The folder the agent was told to work in.
    workdir: PathBuf,
    provider: ProviderId,
    model: Option<String>,
    /// Whether this call may run commands.
    commands: bool,
    login: Login,
}

type Handler = dyn Fn(&Call, usize) -> Action + Send + Sync;

struct Scripted {
    calls: Arc<Mutex<Vec<Call>>>,
    handler: Box<Handler>,
    /// Calls working right now, and the most there ever were at once.
    busy: Arc<AtomicUsize>,
    most_busy: Arc<AtomicUsize>,
    /// The longest a [`Reply::Until`] call was kept from working, in milliseconds.
    held_up: Arc<AtomicU64>,
}

/// Counts a call as working until it is dropped.
struct Busy(Arc<AtomicUsize>);

impl Drop for Busy {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl AgentCaller for Scripted {
    async fn call(
        &self,
        request: CallRequest,
        on_event: &(dyn Fn(ProviderEvent) + Send + Sync),
    ) -> Result<Outcome, ProviderError> {
        let call = Call {
            agent: request.agent.id.clone(),
            kind: request.kind,
            data: request.data.clone(),
            workdir: request.workdir.clone(),
            provider: request.agent.provider_id,
            model: request.model.clone(),
            commands: request.allow_shell,
            login: request.login.clone(),
        };
        let now = self.busy.fetch_add(1, Ordering::SeqCst) + 1;
        self.most_busy.fetch_max(now, Ordering::SeqCst);
        let _busy = Busy(self.busy.clone());
        let index = {
            let mut calls = self.calls.lock().unwrap();
            calls.push(call.clone());
            calls.len() - 1
        };
        let action = (self.handler)(&call, index);
        for (path, text) in action.writes {
            let full = request.workdir.join(path);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, text).unwrap();
        }
        on_event(ProviderEvent::Text {
            text: "working".into(),
        });
        match action.reply {
            Reply::Until(value, ready) => {
                let start = Instant::now();
                let mut last = start;
                while !ready() && start.elapsed() < Duration::from_secs(30) {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    let gap = last.elapsed().as_millis() as u64;
                    self.held_up.fetch_max(gap, Ordering::SeqCst);
                    last = Instant::now();
                }
                let result = AgentResult::parse(request.kind, value)
                    .map_err(|error| ProviderError::Setup(error.to_string()))?;
                Ok(Outcome {
                    result,
                    session: None,
                })
            }
            Reply::Answer(value) => {
                let result = AgentResult::parse(request.kind, value)
                    .map_err(|error| ProviderError::Setup(error.to_string()))?;
                Ok(Outcome {
                    result,
                    session: None,
                })
            }
            Reply::Error(error) => Err(error),
            Reply::Hang => {
                while !request.cancel.is_cancelled() {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Err(ProviderError::Cancelled)
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Fixtures

struct World {
    project: tempfile::TempDir,
    _data: tempfile::TempDir,
    /// Where the engine makes worktrees.
    lanes: tempfile::TempDir,
    busy: Arc<AtomicUsize>,
    most_busy: Arc<AtomicUsize>,
    held_up: Arc<AtomicU64>,
    store: Arc<Mutex<Store>>,
    git: Arc<Git>,
    calls: Arc<Mutex<Vec<Call>>>,
    events: Arc<Mutex<Vec<EngineEvent>>>,
}

/// Waits until `ready`, 30 seconds at most.
async fn until(ready: impl Fn() -> bool) {
    let start = Instant::now();
    while !ready() {
        assert!(start.elapsed() < Duration::from_secs(30), "waited too long");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn raw_git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(output.status.success(), "git {args:?}");
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn world() -> World {
    let project = tempfile::tempdir().unwrap();
    raw_git(project.path(), &["init", "-q"]);
    std::fs::write(project.path().join("README.md"), "# demo\n").unwrap();
    std::fs::create_dir_all(project.path().join("site")).unwrap();
    std::fs::write(project.path().join("site/index.html"), "<h1>home</h1>\n").unwrap();
    raw_git(project.path(), &["add", "-A"]);
    raw_git(project.path(), &["commit", "-q", "-m", "init"]);
    let data = tempfile::tempdir().unwrap();
    let store = Store::open(&data.path().join("noah.sqlite")).unwrap();
    World {
        project,
        lanes: tempfile::tempdir().unwrap(),
        busy: Arc::new(AtomicUsize::new(0)),
        most_busy: Arc::new(AtomicUsize::new(0)),
        held_up: Arc::new(AtomicU64::new(0)),
        store: Arc::new(Mutex::new(store)),
        git: Arc::new(
            Git::find(std::env::var("PATH").ok().as_deref())
                .unwrap()
                .with_stores(data.path().join("snapshots")),
        ),
        calls: Arc::new(Mutex::new(Vec::new())),
        events: Arc::new(Mutex::new(Vec::new())),
        _data: data,
    }
}

impl World {
    fn engine(
        &self,
        handler: impl Fn(&Call, usize) -> Action + Send + Sync + 'static,
    ) -> Engine<Scripted> {
        let events = self.events.clone();
        Engine::new(
            self.store.clone(),
            self.git.clone(),
            Scripted {
                calls: self.calls.clone(),
                handler: Box::new(handler),
                busy: self.busy.clone(),
                most_busy: self.most_busy.clone(),
                held_up: self.held_up.clone(),
            },
            Arc::new(move |event: &EngineEvent| events.lock().unwrap().push(event.clone())),
        )
        .with_worktrees(self.lanes.path().join("worktrees"))
    }

    /// Worktrees still on disk, and still known to Git besides the project itself.
    fn leftover_worktrees(&self) -> (usize, usize) {
        let on_disk = std::fs::read_dir(self.lanes.path().join("worktrees"))
            .map(|entries| entries.count())
            .unwrap_or(0);
        let listed = raw_git(self.project.path(), &["worktree", "list", "--porcelain"])
            .matches("worktree ")
            .count();
        (on_disk, listed - 1)
    }

    fn in_project(&self, call: &Call) -> bool {
        std::fs::canonicalize(&call.workdir).ok() == std::fs::canonicalize(self.project.path()).ok()
    }

    fn workers(&self, task: &str) -> Vec<Call> {
        self.calls()
            .into_iter()
            .filter(|call| call.kind == InvocationKind::Execute && call.data["task"]["id"] == task)
            .collect()
    }

    fn read(&self, path: &str) -> Option<String> {
        std::fs::read_to_string(self.project.path().join(path)).ok()
    }

    fn tasks(&self, id: &str) -> Vec<(String, TaskStatus, Option<String>)> {
        self.store
            .lock()
            .unwrap()
            .tasks(id)
            .unwrap()
            .into_iter()
            .map(|task| (task.task_id, task.status, task.assigned_agent_id))
            .collect()
    }

    fn calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().clone()
    }

    fn execute_calls(&self, task: &str) -> usize {
        self.calls()
            .iter()
            .filter(|call| call.kind == InvocationKind::Execute && call.data["task"]["id"] == task)
            .count()
    }

    fn session_status(&self, id: &str) -> SessionStatus {
        self.store
            .lock()
            .unwrap()
            .session(id)
            .unwrap()
            .unwrap()
            .status
    }
}

fn orchestrator() -> AgentDefinition {
    let mut agent = default_agents()
        .into_iter()
        .find(|agent| agent.id == "multi-agent-management")
        .unwrap();
    agent.id = "orchestrator".into();
    agent.name = "Orchestrator".into();
    agent
}

fn task(
    id: &str,
    specialty: &str,
    complexity: &str,
    paths: &[&str],
    deps: &[&str],
    checks: Value,
) -> Value {
    json!({
        "id": id, "title": id, "description": format!("do {id}"), "specialty": specialty,
        "complexity": complexity, "priority": "normal", "dependencies": deps,
        "allowedPaths": paths, "acceptanceCriteria": ["done"], "verification": checks
    })
}

fn plan(tasks: Vec<Value>) -> Value {
    json!({ "goal": "demo", "tasks": tasks })
}

fn pass() -> Value {
    json!({ "verdict": "PASS", "summary": "looks good", "findings": [], "acceptanceCriteria": [{ "criterion": "done", "passed": true }] })
}

// ---------------------------------------------------------------------------------------------
// Tests

#[tokio::test(flavor = "multi_thread")]
async fn plans_routes_by_group_checks_and_completes() {
    let w = world();
    let the_plan = plan(vec![
        task(
            "footer",
            "text-processing",
            "easy",
            &["site/**"],
            &[],
            json!([{ "type": "file_exists", "path": "site/footer.html" }]),
        ),
        task(
            "api",
            "development",
            "medium",
            &["src/**"],
            &["footer"],
            json!([{ "type": "file_contains", "path": "src/api.ts", "text": "export" }]),
        ),
    ]);
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        InvocationKind::Review => answer(pass()),
        _ if call.data["task"]["id"] == "footer" => {
            edit(vec![("site/footer.html", "<footer/>")], "footer added")
        }
        _ => edit(vec![("src/api.ts", "export const api = 1;\n")], "api added"),
    });
    let id = engine
        .create_run(w.project.path(), "Add a footer and an API")
        .unwrap();
    let status = engine
        .run(&id, &RunOptions::new(orchestrator()))
        .await
        .unwrap();
    assert_eq!(status, SessionStatus::Completed);

    let tasks = w.tasks(&id);
    assert_eq!(
        tasks[0],
        (
            "footer".into(),
            TaskStatus::Completed,
            Some("text-processing".into())
        )
    );
    assert_eq!(
        tasks[1],
        (
            "api".into(),
            TaskStatus::Completed,
            Some("development".into())
        )
    );
    // Medium work was reviewed by the Medium reviewer; easy work was not reviewed.
    let reviews: Vec<String> = w
        .calls()
        .iter()
        .filter(|call| call.kind == InvocationKind::Review)
        .map(|call| call.agent.clone())
        .collect();
    assert_eq!(reviews, vec!["quality-control".to_string()]);
    assert_eq!(
        w.read("src/api.ts").as_deref(),
        Some("export const api = 1;\n")
    );
    // The dependency ran first, and the history was saved.
    let order: Vec<String> = w
        .calls()
        .iter()
        .filter(|call| call.kind == InvocationKind::Execute)
        .map(|call| call.data["task"]["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(order, vec!["footer", "api"]);
    let history = w.store.lock().unwrap().events(&id).unwrap();
    assert!(history.iter().any(|event| event.kind == "run.plan"));
    assert!(
        history
            .iter()
            .all(|event| event.payload["event"]["type"] != "text"),
        "streamed text is not stored"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn disabled_agents_are_skipped_and_hard_work_is_signed_off() {
    let w = world();
    {
        let store = w.store.lock().unwrap();
        let mut agent = store
            .agents()
            .unwrap()
            .into_iter()
            .find(|agent| agent.id == "system-architecture")
            .unwrap();
        agent.enabled = false;
        store.save_agent(&agent).unwrap();
    }
    let the_plan = plan(vec![task(
        "core",
        "system-architecture",
        "hard",
        &["**"],
        &[],
        json!([{ "type": "git_diff_nonempty" }]),
    )]);
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        InvocationKind::Review => answer(pass()),
        _ => edit(vec![("core.rs", "fn main() {}\n")], "done"),
    });
    let id = engine.create_run(w.project.path(), "Hard work").unwrap();
    assert_eq!(
        engine
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Completed
    );
    let assigned = w.tasks(&id)[0].2.clone().unwrap();
    assert_ne!(assigned, "system-architecture", "a disabled agent got work");
    assert!(
        assigned == "advanced-development" || assigned == "advanced-optimization",
        "{assigned}"
    );
    let reviewers: Vec<String> = w
        .calls()
        .iter()
        .filter(|call| call.kind == InvocationKind::Review)
        .map(|call| call.agent.clone())
        .collect();
    assert_eq!(
        reviewers,
        vec!["security-risk".to_string(), "orchestrator".to_string()]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn changes_outside_the_allowed_paths_are_undone_and_the_task_retried() {
    let w = world();
    let the_plan = plan(vec![task(
        "page",
        "text-processing",
        "easy",
        &["site/**"],
        &[],
        json!([{ "type": "git_diff_nonempty" }]),
    )]);
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        _ if call.data["attempt"] == 1 => edit(
            vec![("site/about.html", "about"), ("README.md", "hijacked\n")],
            "first",
        ),
        _ => edit(vec![("site/about.html", "about v2")], "second"),
    });
    let id = engine.create_run(w.project.path(), "About page").unwrap();
    assert_eq!(
        engine
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Completed
    );
    assert_eq!(
        w.read("README.md").as_deref(),
        Some("# demo\n"),
        "the out-of-scope edit was undone"
    );
    assert_eq!(w.read("site/about.html").as_deref(), Some("about v2"));
    assert_eq!(w.execute_calls("page"), 2);
    let second = w
        .calls()
        .into_iter()
        .filter(|call| call.kind == InvocationKind::Execute)
        .nth(1)
        .unwrap();
    assert!(
        second.data["feedback"]
            .as_str()
            .unwrap()
            .contains("README.md"),
        "the retry was told why"
    );
    let restored = w.events.lock().unwrap().iter().any(|event| matches!(event, EngineEvent::FilesRestored { paths, .. } if paths.contains(&"README.md".to_string())));
    assert!(restored);
}

#[tokio::test(flavor = "multi_thread")]
async fn failing_work_stops_after_the_group_limit_and_retry_runs_only_failed_tasks() {
    let w = world();
    let fixed = Arc::new(Mutex::new(false));
    let fixed_in_script = fixed.clone();
    let mut the_plan = plan(vec![
        task(
            "good",
            "text-processing",
            "easy",
            &["a/**"],
            &[],
            json!([{ "type": "git_diff_nonempty" }]),
        ),
        task(
            "bad",
            "basic-data",
            "easy",
            &["b/**"],
            &[],
            json!([{ "type": "file_exists", "path": "b/data.json" }]),
        ),
        task(
            "after",
            "simple-tasks",
            "easy",
            &["c/**"],
            &["bad"],
            json!([]),
        ),
    ]);
    the_plan["tasks"][1]["title"] = json!("Make the data");
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        _ if call.data["task"]["id"] == "good" => edit(vec![("a/x.txt", "x")], "ok"),
        _ if call.data["task"]["id"] == "bad" && !*fixed_in_script.lock().unwrap() => {
            edit(vec![("b/wrong.json", "{}")], "wrong file")
        }
        _ if call.data["task"]["id"] == "bad" => edit(vec![("b/data.json", "{}")], "right file"),
        _ => edit(vec![("c/y.txt", "y")], "ok"),
    });
    let id = engine.create_run(w.project.path(), "Data").unwrap();
    assert_eq!(
        engine
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Failed
    );
    let tasks = w.tasks(&id);
    assert_eq!(tasks[1].1, TaskStatus::Failed);
    assert_eq!(
        tasks[2].1,
        TaskStatus::Cancelled,
        "a task waiting on a failed one does not run"
    );
    assert_eq!(
        w.store.lock().unwrap().tasks(&id).unwrap()[2].detail,
        "Needs task 'Make the data', which did not finish",
        "it names the task by its title"
    );
    assert_eq!(w.execute_calls("bad"), 2, "easy work gets one retry");
    assert!(
        w.read("b/wrong.json").is_none(),
        "failed attempts are undone"
    );

    *fixed.lock().unwrap() = true;
    engine.retry(&id).unwrap();
    assert_eq!(
        engine
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Completed
    );
    assert_eq!(
        w.execute_calls("good"),
        1,
        "completed work never runs again"
    );
    assert_eq!(w.execute_calls("bad"), 3);
    assert_eq!(w.execute_calls("after"), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn pause_now_undoes_the_current_task_and_resume_finishes() {
    let w = world();
    let the_plan = plan(vec![task(
        "slow",
        "text-processing",
        "easy",
        &["**"],
        &[],
        json!([]),
    )]);
    let engine = Arc::new(w.engine(move |call, index| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        // The first execution writes a file and keeps working until paused.
        _ if index == 1 => Action {
            writes: vec![("half.txt", "half done")],
            reply: Reply::Hang,
        },
        _ => edit(vec![("done.txt", "done")], "finished"),
    }));
    let id = engine.create_run(w.project.path(), "Slow work").unwrap();
    let runner = engine.clone();
    let run_id = id.clone();
    let handle =
        tokio::spawn(async move { runner.run(&run_id, &RunOptions::new(orchestrator())).await });
    // Wait for the task to start, then pause at once.
    for _ in 0..500 {
        if w.read("half.txt").is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        matches!(
            engine.run(&id, &RunOptions::new(orchestrator())).await,
            Err(noah_engine::EngineError::AlreadyRunning)
        ),
        "the same run cannot run twice at once"
    );
    assert!(engine.pause(&id, true));
    assert_eq!(handle.await.unwrap().unwrap(), SessionStatus::Paused);
    assert!(
        w.read("half.txt").is_none(),
        "the unfinished task's changes were undone"
    );
    assert_eq!(w.tasks(&id)[0].1, TaskStatus::Ready);

    assert_eq!(
        engine
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Completed
    );
    assert_eq!(w.read("done.txt").as_deref(), Some("done"));
    // The paused attempt was given back, so the task still had its full attempts.
    let attempts = w.store.lock().unwrap().tasks(&id).unwrap()[0].attempt;
    assert_eq!(attempts, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn reviewer_rejection_is_sent_back_with_its_findings() {
    let w = world();
    let the_plan = plan(vec![task(
        "form",
        "content-design",
        "medium",
        &["**"],
        &[],
        json!([]),
    )]);
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        InvocationKind::Review if call.data["workerSummary"] == "v1" => answer(json!({
            "verdict": "FAIL", "summary": "Missing label",
            "acceptanceCriteria": [{ "criterion": "done", "passed": false }],
            "findings": [{ "severity": "high", "file": "form.html", "description": "No label.", "requiredCorrection": "Add a label." }]
        })),
        InvocationKind::Review => answer(pass()),
        _ if call.data["attempt"] == 1 => edit(vec![("form.html", "<input>")], "v1"),
        _ => edit(vec![("form.html", "<label>Name<input></label>")], "v2"),
    });
    let id = engine.create_run(w.project.path(), "Form").unwrap();
    assert_eq!(
        engine
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Completed
    );
    // The window ticks what the reviewer let through.
    assert_eq!(
        w.store.lock().unwrap().tasks(&id).unwrap()[0].output,
        Some(json!({ "summary": "v2", "agentId": "content-design",
                     "criteria": [{ "criterion": "done", "passed": true }] }))
    );
    let retry = w
        .calls()
        .into_iter()
        .filter(|call| call.kind == InvocationKind::Execute)
        .nth(1)
        .unwrap();
    assert!(
        retry.data["feedback"]
            .as_str()
            .unwrap()
            .contains("Add a label.")
    );
    assert_eq!(
        w.read("form.html").as_deref(),
        Some("<label>Name<input></label>")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn undo_returns_the_project_to_the_checkpoint() {
    let w = world();
    // The user's own uncommitted edit before the run must survive the undo.
    std::fs::write(w.project.path().join("README.md"), "# demo\nuser edit\n").unwrap();
    let the_plan = plan(vec![task(
        "t",
        "text-processing",
        "easy",
        &["**"],
        &[],
        json!([]),
    )]);
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        _ => edit(
            vec![("new.txt", "new"), ("site/index.html", "<h1>changed</h1>")],
            "done",
        ),
    });
    let id = engine
        .create_run(w.project.path(), "Change things")
        .unwrap();
    engine
        .run(&id, &RunOptions::new(orchestrator()))
        .await
        .unwrap();
    assert_eq!(w.read("new.txt").as_deref(), Some("new"));
    let undone = engine.undo(&id).unwrap();
    assert_eq!(undone.len(), 2);
    assert!(w.read("new.txt").is_none());
    assert_eq!(
        w.read("site/index.html").as_deref(),
        Some("<h1>home</h1>\n")
    );
    assert_eq!(w.read("README.md").as_deref(), Some("# demo\nuser edit\n"));
    // The state before the undo is kept in Git.
    let kept = raw_git(
        w.project.path(),
        &["show", &format!("refs/noah/undone/{id}:new.txt")],
    );
    assert_eq!(kept, "new");
}

#[tokio::test(flavor = "multi_thread")]
async fn after_a_crash_the_run_is_recovered_and_finishes() {
    let w = world();
    let the_plan = plan(vec![
        task("one", "text-processing", "easy", &["**"], &[], json!([])),
        task("two", "simple-tasks", "easy", &["**"], &["one"], json!([])),
    ]);
    let crash_plan = the_plan.clone();
    let crashing = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(crash_plan.clone()),
        _ if call.data["task"]["id"] == "one" => edit(vec![("one.txt", "1")], "one"),
        _ => Action {
            writes: vec![("partial.txt", "half")],
            reply: Reply::Hang,
        },
    });
    let id = crashing.create_run(w.project.path(), "Two steps").unwrap();
    // NOAH stops while task "two" is working: the run future is dropped mid-task.
    let options = RunOptions::new(orchestrator());
    tokio::select! {
        _ = crashing.run(&id, &options) => panic!("the run should still have been working"),
        () = until(|| w.read("partial.txt").is_some()) => {}
    }
    drop(crashing);
    assert_eq!(w.session_status(&id), SessionStatus::Executing);
    assert_eq!(w.read("partial.txt").as_deref(), Some("half"));

    // NOAH starts again.
    let restarted = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        _ => edit(vec![("two.txt", "2")], "two"),
    });
    assert_eq!(restarted.recover().unwrap(), vec![id.clone()]);
    assert_eq!(w.session_status(&id), SessionStatus::Paused);
    assert!(
        w.read("partial.txt").is_none(),
        "the interrupted attempt was undone"
    );
    assert_eq!(
        w.read("one.txt").as_deref(),
        Some("1"),
        "finished work is kept"
    );
    let found = raw_git(
        w.project.path(),
        &["show", &format!("refs/noah/recovered/{id}:partial.txt")],
    );
    assert_eq!(found, "half", "what was found is kept in Git");

    assert_eq!(
        restarted
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Completed
    );
    assert_eq!(
        w.execute_calls("one"),
        1,
        "the finished task did not run again"
    );
    assert_eq!(w.read("two.txt").as_deref(), Some("2"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_plan_fails_the_run_with_the_reason() {
    let w = world();
    let engine = w.engine(|_, _| Action {
        writes: vec![],
        reply: Reply::Error(ProviderError::QuotaReached(
            noah_core::agents::ProviderId::ClaudeCode,
        )),
    });
    let id = engine.create_run(w.project.path(), "Anything").unwrap();
    let error = engine
        .run(&id, &RunOptions::new(orchestrator()))
        .await
        .unwrap_err();
    assert!(error.to_string().contains("usage limit"), "{error}");
    assert_eq!(w.session_status(&id), SessionStatus::Failed);
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_cancels_unfinished_tasks_and_keeps_finished_work() {
    let w = world();
    let the_plan = plan(vec![
        task("first", "text-processing", "easy", &["**"], &[], json!([])),
        task(
            "second",
            "simple-tasks",
            "easy",
            &["**"],
            &["first"],
            json!([]),
        ),
    ]);
    let engine = Arc::new(w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        _ if call.data["task"]["id"] == "first" => edit(vec![("first.txt", "1")], "first"),
        _ => Action {
            writes: vec![],
            reply: Reply::Hang,
        },
    }));
    let id = engine.create_run(w.project.path(), "Two steps").unwrap();
    let runner = engine.clone();
    let run_id = id.clone();
    let handle =
        tokio::spawn(async move { runner.run(&run_id, &RunOptions::new(orchestrator())).await });
    for _ in 0..500 {
        if w.execute_calls("second") == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        matches!(
            engine.cancel(&id),
            Err(noah_engine::EngineError::AlreadyRunning)
        ),
        "a working run must be paused before it is stopped"
    );
    engine.pause(&id, true);
    assert_eq!(handle.await.unwrap().unwrap(), SessionStatus::Paused);
    engine.cancel(&id).unwrap();
    assert_eq!(w.session_status(&id), SessionStatus::Cancelled);
    let tasks = w.tasks(&id);
    assert_eq!(tasks[0].1, TaskStatus::Completed);
    assert_eq!(tasks[1].1, TaskStatus::Cancelled);
    assert_eq!(
        w.read("first.txt").as_deref(),
        Some("1"),
        "finished work stays"
    );
    assert!(
        engine
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .is_err()
    );
    // Stopping twice changes nothing.
    engine.cancel(&id).unwrap();
}

// ---------------------------------------------------------------------------------------------
// Workflows

fn fail_review(summary: &str) -> Value {
    json!({
        "verdict": "FAIL", "summary": summary, "acceptanceCriteria": [],
        "findings": [{ "severity": "high", "file": null, "description": summary, "requiredCorrection": "Fix it." }]
    })
}

/// start → build → check (review) → decide → approved: done / needs changes: fix → fixed.
/// Without `decision`: start → build → check → done.
fn review_workflow(decision: bool) -> WorkflowDefinition {
    let at = json!({ "x": 0, "y": 0 });
    let agent = |id: &str, mode: &str, provider: &str| {
        json!({ "id": id, "type": "agent", "name": id, "position": at, "mode": mode,
                "providerId": provider, "modelId": "auto", "instruction": format!("Please {id}."),
                "includePreviousOutput": true })
    };
    let edge = |source: &str, target: &str, outcome: Value| json!({ "id": format!("{source}-{target}"), "source": source, "target": target, "outcome": outcome, "label": null });
    let mut nodes = vec![
        json!({ "id": "start", "type": "start", "name": "Start", "position": at }),
        agent("build", "implement", "codex_cli"),
        agent("check", "review", "claude_code"),
        json!({ "id": "done", "type": "end", "name": "Done", "position": at, "summary": "ok" }),
    ];
    let mut edges = vec![
        edge("start", "build", Value::Null),
        edge("build", "check", Value::Null),
    ];
    if decision {
        nodes.push(json!({ "id": "decide", "type": "decision", "name": "Decide", "position": at,
                           "routeLabels": { "approved": "approved", "needs_changes": "needs changes" } }));
        nodes.push(agent("fix", "implement", "codex_cli"));
        nodes.push(json!({ "id": "fixed", "type": "end", "name": "Fixed", "position": at, "summary": "fixed" }));
        edges.push(edge("check", "decide", Value::Null));
        edges.push(edge("decide", "done", json!("approved")));
        edges.push(edge("decide", "fix", json!("needs_changes")));
        edges.push(edge("fix", "fixed", Value::Null));
    } else {
        edges.push(edge("check", "done", Value::Null));
    }
    serde_json::from_value(
        json!({ "id": "build-and-check", "name": "Build and check", "version": 1,
        "nodes": nodes, "edges": edges, "viewport": { "x": 0, "y": 0, "zoom": 1 } }),
    )
    .unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_workflow_runs_its_own_steps_and_skips_the_route_not_taken() {
    let w = world();
    let engine = w.engine(|call, _| match call.kind {
        InvocationKind::Review => answer(pass()),
        _ => edit(
            vec![("site/about.html", "<h1>about</h1>")],
            "about page added",
        ),
    });
    let id = engine
        .create_workflow_run(
            w.project.path(),
            "Add an about page",
            &review_workflow(true),
        )
        .unwrap();
    let status = engine
        .run(&id, &RunOptions::new(orchestrator()))
        .await
        .unwrap();
    assert_eq!(status, SessionStatus::Completed);
    assert_eq!(
        w.tasks(&id),
        vec![
            (
                "build".into(),
                TaskStatus::Completed,
                Some("wf-build".into())
            ),
            (
                "check".into(),
                TaskStatus::Completed,
                Some("wf-check".into())
            ),
            ("fix".into(), TaskStatus::Skipped, Some("wf-fix".into())),
        ]
    );
    let calls = w.calls();
    // No Orchestrator plan and no group reviewer: only the two drawn steps ran.
    assert_eq!(
        calls
            .iter()
            .map(|call| call.agent.as_str())
            .collect::<Vec<_>>(),
        vec!["wf-build", "wf-check"]
    );
    let review = &calls[1];
    assert_eq!(review.kind, InvocationKind::Review);
    assert_eq!(review.data["request"], "Add an about page");
    assert_eq!(review.data["changedFiles"], json!(["site/about.html"]));
    assert!(review.data["diff"].as_str().unwrap().contains("about"));
    assert_eq!(
        review.data["previousSteps"][0]["output"]["summary"],
        "about page added"
    );
    assert_eq!(w.read("site/about.html").as_deref(), Some("<h1>about</h1>"));
    // The run keeps its own copy of the workflow.
    let session = w.store.lock().unwrap().session(&id).unwrap().unwrap();
    assert_eq!(session.workflow_name.as_deref(), Some("Build and check"));
    assert_eq!(session.workflow.unwrap().id, "build-and-check");
}

#[tokio::test(flavor = "multi_thread")]
async fn needs_changes_takes_the_other_route_with_the_findings() {
    let w = world();
    let engine = w.engine(|call, _| match call.kind {
        InvocationKind::Review => {
            // A review step that edits anyway has its change put back.
            Action {
                writes: vec![("site/index.html", "<h1>changed by the reviewer</h1>")],
                reply: Reply::Answer(fail_review("The page has no title")),
            }
        }
        _ if call.agent == "wf-build" => edit(vec![("site/about.html", "<h1></h1>")], "empty page"),
        _ => edit(vec![("site/about.html", "<h1>About</h1>")], "title added"),
    });
    let id = engine
        .create_workflow_run(w.project.path(), "About page", &review_workflow(true))
        .unwrap();
    let status = engine
        .run(&id, &RunOptions::new(orchestrator()))
        .await
        .unwrap();
    assert_eq!(status, SessionStatus::Completed);
    let statuses: Vec<TaskStatus> = w.tasks(&id).into_iter().map(|task| task.1).collect();
    assert_eq!(statuses, vec![TaskStatus::Completed; 3]);
    let fix = w
        .calls()
        .into_iter()
        .find(|call| call.agent == "wf-fix")
        .unwrap();
    assert_eq!(fix.data["previousSteps"][0]["output"]["verdict"], "FAIL");
    assert_eq!(w.read("site/about.html").as_deref(), Some("<h1>About</h1>"));
    assert_eq!(
        w.read("site/index.html").as_deref(),
        Some("<h1>home</h1>\n")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_review_without_a_decision_fails_the_run_and_retry_keeps_the_work() {
    let w = world();
    let reviews = Arc::new(Mutex::new(0));
    let count = reviews.clone();
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Review => {
            let mut seen = count.lock().unwrap();
            *seen += 1;
            if *seen == 1 {
                answer(fail_review("Not good enough"))
            } else {
                answer(pass())
            }
        }
        _ => edit(vec![("site/about.html", "<h1>About</h1>")], "done"),
    });
    let id = engine
        .create_workflow_run(w.project.path(), "About page", &review_workflow(false))
        .unwrap();
    let options = RunOptions::new(orchestrator());
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Failed
    );
    let tasks = w.tasks(&id);
    assert_eq!(tasks[0].1, TaskStatus::Completed);
    assert_eq!(tasks[1].1, TaskStatus::Failed);
    // A failed verdict is final: the review was not asked twice.
    assert_eq!(*reviews.lock().unwrap(), 1);

    engine.retry(&id).unwrap();
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Completed
    );
    assert_eq!(w.execute_calls("build"), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_broken_workflow_is_refused_before_anything_is_saved() {
    let w = world();
    let engine = w.engine(|_, _| answer(pass()));
    let mut broken = review_workflow(true);
    broken.edges.retain(|edge| edge.target != "fix");
    let error = engine
        .create_workflow_run(w.project.path(), "About page", &broken)
        .unwrap_err();
    assert!(
        error.to_string().contains("connection coming in"),
        "{error}"
    );
    assert!(
        w.store
            .lock()
            .unwrap()
            .sessions(None, 10)
            .unwrap()
            .is_empty()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_workflow_step_paused_now_starts_over_on_resume() {
    let w = world();
    let builds = Arc::new(Mutex::new(0));
    let count = builds.clone();
    let engine = Arc::new(w.engine(move |call, _| match call.kind {
        InvocationKind::Review => answer(pass()),
        _ if call.agent == "wf-build" => {
            let mut seen = count.lock().unwrap();
            *seen += 1;
            if *seen == 1 {
                Action {
                    writes: vec![("site/half.html", "half")],
                    reply: Reply::Hang,
                }
            } else {
                edit(vec![("site/about.html", "<h1>About</h1>")], "about page")
            }
        }
        _ => edit(vec![("site/fixed.html", "x")], "fixed"),
    }));
    let id = engine
        .create_workflow_run(w.project.path(), "About page", &review_workflow(true))
        .unwrap();
    let runner = engine.clone();
    let run_id = id.clone();
    let handle =
        tokio::spawn(async move { runner.run(&run_id, &RunOptions::new(orchestrator())).await });
    for _ in 0..500 {
        if w.read("site/half.html").is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(engine.pause(&id, true));
    assert_eq!(handle.await.unwrap().unwrap(), SessionStatus::Paused);
    assert!(
        w.read("site/half.html").is_none(),
        "the paused step's change was undone"
    );
    let tasks = w.tasks(&id);
    assert_eq!(tasks[0].1, TaskStatus::Ready);
    assert_eq!(tasks[1].1, TaskStatus::Blocked, "later steps still wait");

    assert_eq!(
        engine
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Completed
    );
    let statuses: Vec<TaskStatus> = w.tasks(&id).into_iter().map(|task| task.1).collect();
    assert_eq!(
        statuses,
        vec![
            TaskStatus::Completed,
            TaskStatus::Completed,
            TaskStatus::Skipped
        ]
    );
    assert_eq!(w.read("site/about.html").as_deref(), Some("<h1>About</h1>"));
    assert!(w.read("site/fixed.html").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_workflow_run_cut_off_by_a_crash_is_recovered() {
    let w = world();
    let crashing = w.engine(|call, _| match call.kind {
        InvocationKind::Review => Action {
            writes: vec![],
            reply: Reply::Hang,
        },
        _ => edit(vec![("site/about.html", "<h1>About</h1>")], "about page"),
    });
    let id = crashing
        .create_workflow_run(w.project.path(), "About page", &review_workflow(true))
        .unwrap();
    // NOAH stops while the review step is working.
    let options = RunOptions::new(orchestrator());
    tokio::select! {
        _ = crashing.run(&id, &options) => panic!("the run should still have been working"),
        () = until(|| w.calls().iter().any(|call| call.kind == InvocationKind::Review)) => {}
    }
    drop(crashing);

    let restarted = w.engine(|call, _| match call.kind {
        InvocationKind::Review => answer(fail_review("No title")),
        _ => edit(
            vec![("site/about.html", "<h1>About us</h1>")],
            "title fixed",
        ),
    });
    assert_eq!(restarted.recover().unwrap(), vec![id.clone()]);
    assert_eq!(w.session_status(&id), SessionStatus::Paused);
    // The run still follows its own workflow after the restart.
    assert_eq!(
        restarted
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Completed
    );
    assert_eq!(
        w.execute_calls("build"),
        1,
        "the finished step did not run again"
    );
    let statuses: Vec<TaskStatus> = w.tasks(&id).into_iter().map(|task| task.1).collect();
    assert_eq!(statuses, vec![TaskStatus::Completed; 3]);
    assert_eq!(
        w.read("site/about.html").as_deref(),
        Some("<h1>About us</h1>")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_review_step_whose_cli_fails_is_asked_again() {
    let w = world();
    let reviews = Arc::new(Mutex::new(0));
    let count = reviews.clone();
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Review => {
            let mut seen = count.lock().unwrap();
            *seen += 1;
            if *seen == 1 {
                Action {
                    writes: vec![],
                    reply: Reply::Error(ProviderError::Failed {
                        provider: noah_core::agents::ProviderId::ClaudeCode,
                        exit_code: Some(1),
                        detail: "network went away".into(),
                    }),
                }
            } else {
                answer(pass())
            }
        }
        _ => edit(vec![("site/about.html", "<h1>About</h1>")], "about page"),
    });
    let id = engine
        .create_workflow_run(w.project.path(), "About page", &review_workflow(true))
        .unwrap();
    assert_eq!(
        engine
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Completed
    );
    // A CLI that broke down is not a verdict: the review was asked again and its PASS decided.
    assert_eq!(*reviews.lock().unwrap(), 2);
    let statuses: Vec<TaskStatus> = w.tasks(&id).into_iter().map(|task| task.1).collect();
    assert_eq!(
        statuses,
        vec![
            TaskStatus::Completed,
            TaskStatus::Completed,
            TaskStatus::Skipped
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_step_told_to_leave_out_earlier_output_does_not_get_it() {
    let w = world();
    let mut workflow = review_workflow(false);
    for node in &mut workflow.nodes {
        if let noah_core::workflow::WorkflowNode::Agent {
            id,
            include_previous_output,
            ..
        } = node
            && id == "check"
        {
            *include_previous_output = false;
        }
    }
    let engine = w.engine(|call, _| match call.kind {
        InvocationKind::Review => answer(pass()),
        _ => edit(
            vec![("site/about.html", "<h1>About</h1>")],
            "secret summary",
        ),
    });
    let id = engine
        .create_workflow_run(w.project.path(), "About page", &workflow)
        .unwrap();
    assert_eq!(
        engine
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Completed
    );
    let review = w
        .calls()
        .into_iter()
        .find(|call| call.kind == InvocationKind::Review)
        .unwrap();
    assert_eq!(review.data["previousSteps"], json!([]));
    assert!(!review.data.to_string().contains("secret summary"));
    // It still sees the work itself.
    assert_eq!(review.data["changedFiles"], json!(["site/about.html"]));
}

// ---------------------------------------------------------------------------------------------
// Tasks side by side

fn easy(id: &str, deps: &[&str]) -> Value {
    task(id, "text-processing", "easy", &["site/**"], deps, json!([]))
}

#[tokio::test(flavor = "multi_thread")]
async fn independent_tasks_work_side_by_side_in_worktrees_and_their_work_reaches_the_project() {
    let w = world();
    let the_plan = plan(vec![
        easy("a", &[]),
        easy("b", &[]),
        easy("c", &[]),
        easy("last", &["a", "b", "c"]),
    ]);
    let most_busy = w.most_busy.clone();
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        _ => {
            let id = call.data["task"]["id"].as_str().unwrap();
            let most_busy = most_busy.clone();
            let path: &'static str = match id {
                "a" => "site/a.html",
                "b" => "site/b.html",
                "c" => "site/c.html",
                _ => "site/last.html",
            };
            Action {
                writes: vec![(path, "written")],
                reply: Reply::Until(
                    json!({ "summary": format!("wrote {id}") }),
                    Box::new(move || most_busy.load(Ordering::SeqCst) == 3),
                ),
            }
        }
    });
    let head = raw_git(w.project.path(), &["rev-parse", "HEAD"]);
    let id = engine
        .create_run(w.project.path(), "Three pages, then one more")
        .unwrap();
    let status = engine
        .run(&id, &RunOptions::new(orchestrator()))
        .await
        .unwrap();
    assert_eq!(status, SessionStatus::Completed);
    assert_eq!(
        w.most_busy.load(Ordering::SeqCst),
        3,
        "easy work runs three at a time"
    );
    for page in ["a", "b", "c", "last"] {
        assert_eq!(
            w.read(&format!("site/{page}.html")).as_deref(),
            Some("written")
        );
    }
    // The three side by side worked in worktrees; the last one, alone, in the project folder.
    for page in ["a", "b", "c"] {
        let call = &w.workers(page)[0];
        assert!(
            !w.in_project(call),
            "{page} worked in {}",
            call.workdir.display()
        );
    }
    assert!(w.in_project(&w.workers("last")[0]));
    assert_eq!(w.leftover_worktrees(), (0, 0), "every worktree was removed");
    assert_eq!(raw_git(w.project.path(), &["rev-parse", "HEAD"]), head);
    // Undo still returns the whole project to the checkpoint.
    engine.undo(&id).unwrap();
    assert!(w.read("site/a.html").is_none() && w.read("site/last.html").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn group_limits_and_commands_decide_how_many_work_at_once() {
    let w = world();
    let the_plan = plan(vec![
        easy("a", &[]),
        easy("b", &[]),
        easy("c", &[]),
        easy("d", &[]),
    ]);
    // Each call waits for as many others as may work with it, then leaves time for one too many.
    let most_busy = w.most_busy.clone();
    let script = move |at_once: usize| {
        let (the_plan, most_busy) = (the_plan.clone(), most_busy.clone());
        move |call: &Call, _: usize| match call.kind {
            InvocationKind::Plan => answer(the_plan.clone()),
            _ => Action {
                writes: vec![],
                reply: Reply::Until(json!({ "summary": "nothing to change" }), {
                    let (most_busy, began) = (most_busy.clone(), Instant::now());
                    Box::new(move || {
                        most_busy.load(Ordering::SeqCst) >= at_once
                            && began.elapsed() > Duration::from_millis(800)
                    })
                }),
            },
        }
    };
    let engine = w.engine(script(2));
    let mut options = RunOptions::new(orchestrator());
    for policy in &mut options.policies {
        policy.concurrency = 2;
    }
    let id = engine
        .create_run(w.project.path(), "Four small things")
        .unwrap();
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Completed
    );
    assert_eq!(w.most_busy.load(Ordering::SeqCst), 2);
}

/// Letting agents run commands does not make the whole run wait in line: tasks that need none work
/// side by side without commands, and those that need them have the project folder to themselves.
#[tokio::test(flavor = "multi_thread")]
async fn only_tasks_that_need_commands_work_alone() {
    let w = world();
    let mut agent = w
        .store
        .lock()
        .unwrap()
        .agents()
        .unwrap()
        .into_iter()
        .find(|agent| agent.id == "text-processing")
        .unwrap();
    agent.tools.push("shell".into());
    w.store.lock().unwrap().save_agent(&agent).unwrap();
    let mut build = easy("build", &[]);
    build["needsCommands"] = json!(true);
    let mut test = easy("test", &[]);
    test["needsCommands"] = json!(true);
    let the_plan = plan(vec![easy("a", &[]), build, easy("b", &[]), test]);
    let (busy, most_busy) = (w.busy.clone(), w.most_busy.clone());
    let alone = Arc::new(Mutex::new(Vec::new()));
    let seen = alone.clone();
    let engine = w.engine(move |call, _| {
        let id = call.data["task"]["id"].as_str().unwrap_or("").to_string();
        match call.kind {
            InvocationKind::Plan => answer(the_plan.clone()),
            _ if id == "build" || id == "test" => {
                let (busy, seen, began) = (busy.clone(), seen.clone(), Instant::now());
                Action {
                    writes: vec![],
                    reply: Reply::Until(
                        json!({ "summary": "ran it" }),
                        Box::new(move || {
                            seen.lock().unwrap().push(busy.load(Ordering::SeqCst));
                            began.elapsed() > Duration::from_millis(400)
                        }),
                    ),
                }
            }
            _ => {
                let most_busy = most_busy.clone();
                Action {
                    writes: vec![],
                    reply: Reply::Until(
                        json!({ "summary": "read it" }),
                        Box::new(move || most_busy.load(Ordering::SeqCst) >= 2),
                    ),
                }
            }
        }
    });
    let mut options = RunOptions::new(orchestrator());
    options.allow_shell = true;
    let id = engine
        .create_run(w.project.path(), "Two edits and two commands")
        .unwrap();
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Completed
    );
    assert_eq!(w.most_busy.load(Ordering::SeqCst), 2);
    assert!(alone.lock().unwrap().iter().all(|busy| *busy == 1));
    for call in w
        .calls()
        .iter()
        .filter(|call| call.kind == InvocationKind::Execute)
    {
        let id = call.data["task"]["id"].as_str().unwrap();
        let alone = id == "build" || id == "test";
        assert_eq!(call.commands, alone, "{id}");
        assert_eq!(w.in_project(call), alone, "{id}");
    }
}

/// An agent set to follow the Orchestrator uses its CLI and model, whatever they are when the task
/// starts; its own choice is kept for when it stops following. Reviewers follow too.
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_can_follow_the_orchestrators_cli_and_model() {
    let w = world();
    let agents = w.store.lock().unwrap().agents().unwrap();
    for mut agent in agents {
        if agent.id == "development" || agent.id == "quality-control" {
            agent.follow_orchestrator = true;
            w.store.lock().unwrap().save_agent(&agent).unwrap();
        }
    }
    let the_plan = plan(vec![
        task("api", "development", "medium", &["api/**"], &[], json!([])),
        task(
            "text",
            "text-processing",
            "easy",
            &["text/**"],
            &[],
            json!([]),
        ),
    ]);
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        InvocationKind::Review => answer(pass()),
        _ if call.data["task"]["id"] == "api" => edit(vec![("api/a.ts", "a")], "api"),
        _ => edit(vec![("text/a.md", "a")], "text"),
    });
    let mut lead = orchestrator();
    lead.provider_id = ProviderId::CodexCli;
    lead.model_id = "gpt-lead".into();
    let id = engine.create_run(w.project.path(), "Do both").unwrap();
    assert_eq!(
        engine.run(&id, &RunOptions::new(lead)).await.unwrap(),
        SessionStatus::Completed
    );
    let by = |agent: &str| {
        let call = w.calls().into_iter().find(|call| call.agent == agent);
        let call = call.unwrap();
        (call.provider, call.model)
    };
    let lead = (ProviderId::CodexCli, Some("gpt-lead".to_string()));
    assert_eq!(by("development"), lead);
    assert_eq!(by("quality-control"), lead);
    assert_eq!(by("text-processing"), (ProviderId::ClaudeCode, None));
    let kept = w.store.lock().unwrap().agents().unwrap();
    let kept = kept.iter().find(|agent| agent.id == "development").unwrap();
    assert_eq!(kept.provider_id, ProviderId::ClaudeCode);
}

/// Git that takes three seconds over its next command in a folder that holds a file `slow-git`, as
/// it may in a large project.
#[cfg(windows)]
fn slow_git(dir: &Path) -> Git {
    let program = dir.join("slow-git.cmd");
    let script = "@echo off\r\nif exist slow-git (del slow-git & %SystemRoot%\\System32\\ping.exe -n 4 127.0.0.1 >nul)\r\ngit %*\r\n";
    std::fs::write(&program, script).unwrap();
    Git::new(program).unwrap()
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn slow_git_for_one_task_does_not_hold_up_the_others() {
    let mut w = world();
    w.git = Arc::new(slow_git(w.lanes.path()));
    let the_plan = plan(vec![easy("heavy", &[]), easy("other", &[])]);
    let busy = w.busy.clone();
    let events = w.events.clone();
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        // Git is slow in this task's worktree once both tasks are working.
        _ if call.data["task"]["id"] == "heavy" => Action {
            writes: vec![("site/heavy.html", "written"), ("slow-git", "")],
            reply: Reply::Until(json!({ "summary": "heavy" }), {
                let busy = busy.clone();
                Box::new(move || busy.load(Ordering::SeqCst) == 2)
            }),
        },
        // Works until the first task's work is in, so all through its slow Git call.
        _ => Action {
            writes: vec![("site/other.html", "written")],
            reply: Reply::Until(json!({ "summary": "other" }), {
                let events = events.clone();
                Box::new(move || {
                    events.lock().unwrap().iter().any(|event| {
                        matches!(event, EngineEvent::TaskStatus { task_id, status: TaskStatus::Completed, .. } if task_id == "heavy")
                    })
                })
            }),
        },
    });
    let id = engine
        .create_run(w.project.path(), "Two pages in a large project")
        .unwrap();
    let start = Instant::now();
    assert_eq!(
        engine
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Completed
    );
    assert!(
        start.elapsed() > Duration::from_millis(2500),
        "Git was not slow, so this proves nothing"
    );
    let held_up = w.held_up.load(Ordering::SeqCst);
    assert!(
        held_up < 1500,
        "the other task was held up for {held_up} ms by Git work that is not its own"
    );
    assert_eq!(w.read("site/heavy.html").as_deref(), Some("written"));
    assert_eq!(w.read("site/other.html").as_deref(), Some("written"));
    assert_eq!(w.leftover_worktrees(), (0, 0));
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn a_run_cannot_start_again_while_it_is_being_undone() {
    let mut w = world();
    w.git = Arc::new(slow_git(w.lanes.path()));
    let the_plan = plan(vec![easy("page", &[])]);
    let engine = Arc::new(w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        _ => edit(vec![("site/page.html", "written")], "page"),
    }));
    let id = engine.create_run(w.project.path(), "One page").unwrap();
    let options = RunOptions::new(orchestrator());
    engine.run(&id, &options).await.unwrap();
    std::fs::write(w.project.path().join("slow-git"), "").unwrap();

    let undo = tokio::task::spawn_blocking({
        let (engine, id) = (engine.clone(), id.clone());
        move || engine.undo(&id)
    });
    // Git took the file, so the undo is at work now, for three more seconds.
    until(|| w.read("slow-git").is_none()).await;
    assert!(matches!(
        engine.retry(&id),
        Err(EngineError::AlreadyRunning)
    ));
    assert!(matches!(
        engine.run(&id, &options).await,
        Err(EngineError::AlreadyRunning)
    ));
    assert!(matches!(engine.undo(&id), Err(EngineError::AlreadyRunning)));

    undo.await.unwrap().unwrap();
    assert!(w.read("site/page.html").is_none());
    assert!(!engine.is_running(&id));
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn a_new_run_waits_until_the_project_is_put_back() {
    let mut w = world();
    w.git = Arc::new(slow_git(w.lanes.path()));
    let the_plan = plan(vec![easy("page", &[])]);
    let page = w.project.path().join("site/page.html");
    let engine = Arc::new(w.engine(move |call, _| match call.kind {
        // The second run must not start from work that is just being undone.
        InvocationKind::Plan if call.data["request"] == "Second" => {
            assert!(!page.exists(), "the undo was still at work");
            answer(the_plan.clone())
        }
        InvocationKind::Plan => answer(the_plan.clone()),
        _ => edit(vec![("site/page.html", "written")], "page"),
    }));
    let options = RunOptions::new(orchestrator());
    let first = engine.create_run(w.project.path(), "First").unwrap();
    engine.run(&first, &options).await.unwrap();
    let second = engine.create_run(w.project.path(), "Second").unwrap();
    std::fs::write(w.project.path().join("slow-git"), "").unwrap();

    let undo = tokio::task::spawn_blocking({
        let engine = engine.clone();
        move || engine.undo(&first)
    });
    until(|| w.read("slow-git").is_none()).await;
    assert_eq!(
        engine.run(&second, &options).await.unwrap(),
        SessionStatus::Completed
    );
    undo.await.unwrap().unwrap();
    assert_eq!(w.read("site/page.html").as_deref(), Some("written"));
}

#[tokio::test(flavor = "multi_thread")]
async fn work_on_files_another_task_changed_first_is_tried_again_on_the_new_version() {
    let w = world();
    let the_plan = plan(vec![easy("quick", &[]), easy("slow", &[])]);
    let busy = w.busy.clone();
    let home = w.project.path().join("site/index.html");
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        // Both start from the same version; the quick one finishes first.
        _ if call.data["task"]["id"] == "quick" => Action {
            writes: vec![("site/index.html", "<h1>quick</h1>\n")],
            reply: Reply::Until(json!({ "summary": "quick" }), {
                let busy = busy.clone();
                Box::new(move || busy.load(Ordering::SeqCst) == 2)
            }),
        },
        _ => Action {
            writes: vec![("site/index.html", "<h1>slow</h1>\n")],
            reply: Reply::Until(json!({ "summary": "slow" }), {
                let home = home.clone();
                Box::new(move || {
                    std::fs::read_to_string(&home).is_ok_and(|text| text.contains("quick"))
                })
            }),
        },
    });
    let id = engine
        .create_run(w.project.path(), "Both edit the home page")
        .unwrap();
    assert_eq!(
        engine
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Completed
    );
    let slow = w.workers("slow");
    assert_eq!(slow.len(), 2, "the clashing attempt was tried again");
    let feedback = slow[1].data["feedback"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    assert!(
        feedback.contains("Another task changed the same files first (site/index.html)"),
        "{feedback}"
    );
    // The second try started from the project with the quick task's work in it. It stays in a
    // worktree: other tasks could start meanwhile and add their work to the project folder.
    assert!(!w.in_project(&slow[1]));
    assert_eq!(
        w.read("site/index.html").as_deref(),
        Some("<h1>slow</h1>\n")
    );
    assert_eq!(w.leftover_worktrees(), (0, 0));
}

#[tokio::test(flavor = "multi_thread")]
async fn pause_now_stops_every_task_working_side_by_side() {
    let w = world();
    let the_plan = plan(vec![easy("a", &[]), easy("b", &[])]);
    let resumed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let resumed_flag = resumed.clone();
    let engine = Arc::new(w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        _ if !resumed_flag.load(Ordering::SeqCst) => Action {
            writes: vec![("site/half.html", "half")],
            reply: Reply::Hang,
        },
        _ => {
            let page: &'static str = if call.data["task"]["id"] == "a" {
                "site/a.html"
            } else {
                "site/b.html"
            };
            edit(vec![(page, "done")], "done")
        }
    }));
    let id = engine.create_run(w.project.path(), "Two at once").unwrap();
    let runner = engine.clone();
    let run_id = id.clone();
    let handle =
        tokio::spawn(async move { runner.run(&run_id, &RunOptions::new(orchestrator())).await });
    for _ in 0..3_000 {
        if w.busy.load(Ordering::SeqCst) == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(w.busy.load(Ordering::SeqCst), 2, "both tasks are working");
    assert!(
        w.read("site/half.html").is_none(),
        "worktree work stays out of the project"
    );
    assert!(engine.pause(&id, true));
    assert_eq!(handle.await.unwrap().unwrap(), SessionStatus::Paused);
    let tasks = w.tasks(&id);
    assert!(
        tasks.iter().all(|task| task.1 == TaskStatus::Ready),
        "{tasks:?}"
    );
    assert_eq!(w.leftover_worktrees(), (0, 0));
    let attempts: Vec<u32> = w
        .store
        .lock()
        .unwrap()
        .tasks(&id)
        .unwrap()
        .iter()
        .map(|task| task.attempt)
        .collect();
    assert_eq!(attempts, vec![0, 0], "paused attempts are given back");

    resumed.store(true, Ordering::SeqCst);
    assert_eq!(
        engine
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Completed
    );
    assert_eq!(w.read("site/a.html").as_deref(), Some("done"));
    assert_eq!(w.read("site/b.html").as_deref(), Some("done"));
    assert!(w.read("site/half.html").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn after_a_crash_worktrees_are_cleared_and_the_project_folder_is_left_alone() {
    let w = world();
    let the_plan = plan(vec![easy("a", &[]), easy("b", &[])]);
    let crash_plan = the_plan.clone();
    let crashing = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(crash_plan.clone()),
        _ => Action {
            writes: vec![("site/half.html", "half")],
            reply: Reply::Hang,
        },
    });
    let id = crashing
        .create_run(w.project.path(), "Two at once")
        .unwrap();
    // NOAH is killed while both work: nothing gets to clean up.
    let options = RunOptions::new(orchestrator());
    let mut run = Box::pin(crashing.run(&id, &options));
    for _ in 0..3_000 {
        let _ = tokio::time::timeout(Duration::from_millis(10), &mut run).await;
        if w.busy.load(Ordering::SeqCst) == 2 {
            break;
        }
    }
    assert_eq!(w.busy.load(Ordering::SeqCst), 2);
    std::mem::forget(run);
    assert_eq!(w.leftover_worktrees(), (2, 2));
    // The user edits the project while NOAH is closed.
    std::fs::write(w.project.path().join("site/mine.html"), "mine").unwrap();

    let restarted = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        _ => edit(vec![], "nothing left to do"),
    });
    assert_eq!(restarted.recover().unwrap(), vec![id.clone()]);
    assert_eq!(w.session_status(&id), SessionStatus::Paused);
    assert_eq!(w.leftover_worktrees(), (0, 0));
    assert_eq!(
        w.read("site/mine.html").as_deref(),
        Some("mine"),
        "the project folder is left alone"
    );
    assert!(w.read("site/half.html").is_none());
    assert_eq!(
        restarted
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Completed
    );
}

// ---------------------------------------------------------------------------------------------
// Backup CLIs

fn backup_to(provider_id: ProviderId) -> Vec<PriorityEntry> {
    vec![
        PriorityEntry {
            provider_id: ProviderId::ClaudeCode,
            model_id: "auto".into(),
        },
        PriorityEntry {
            provider_id,
            model_id: "auto".into(),
        },
    ]
}

#[tokio::test(flavor = "multi_thread")]
async fn work_moves_to_the_backup_cli_when_a_cli_cannot_be_used() {
    let w = world();
    let the_plan = plan(vec![easy("page", &[])]);
    let engine = w.engine(move |call, _| match (call.kind, call.provider) {
        // Claude Code is out of quota for everything; Codex does the work.
        (_, ProviderId::ClaudeCode) => Action {
            writes: if call.kind == InvocationKind::Execute {
                vec![("site/half.html", "half")]
            } else {
                vec![]
            },
            reply: Reply::Error(ProviderError::QuotaReached(ProviderId::ClaudeCode)),
        },
        (InvocationKind::Plan, _) => answer(the_plan.clone()),
        _ => edit(vec![("site/page.html", "page")], "page written"),
    });
    let mut options = RunOptions::new(orchestrator());
    options.backup_order = backup_to(ProviderId::CodexCli);
    let id = engine.create_run(w.project.path(), "One page").unwrap();
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Completed
    );
    assert_eq!(w.read("site/page.html").as_deref(), Some("page"));
    assert!(
        w.read("site/half.html").is_none(),
        "what the unusable CLI wrote was undone"
    );
    let order: Vec<(InvocationKind, ProviderId)> = w
        .calls()
        .iter()
        .map(|call| (call.kind, call.provider))
        .collect();
    assert_eq!(
        order,
        vec![
            (InvocationKind::Plan, ProviderId::ClaudeCode),
            (InvocationKind::Plan, ProviderId::CodexCli),
            (InvocationKind::Execute, ProviderId::ClaudeCode),
            (InvocationKind::Execute, ProviderId::CodexCli),
        ]
    );
    // The attempt with the unusable CLI did not count, and both moves are in the history.
    assert_eq!(w.store.lock().unwrap().tasks(&id).unwrap()[0].attempt, 1);
    let history = w.store.lock().unwrap().events(&id).unwrap();
    let moves: Vec<_> = history
        .iter()
        .filter(|event| event.kind == "agent.switched")
        .collect();
    assert_eq!(moves.len(), 2);
    assert_eq!(moves[1].payload["to"], "codex_cli");
    assert!(
        moves[1].payload["reason"]
            .as_str()
            .unwrap()
            .contains("usage limit")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_backup_or_for_other_errors_the_cli_is_not_switched() {
    let w = world();
    let the_plan = plan(vec![easy("page", &[])]);
    let script = move |call: &Call, _: usize| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        _ if call.provider == ProviderId::ClaudeCode => Action {
            writes: vec![],
            reply: Reply::Error(ProviderError::Failed {
                provider: ProviderId::ClaudeCode,
                exit_code: Some(1),
                detail: "crashed".into(),
            }),
        },
        _ => edit(vec![("site/page.html", "page")], "page written"),
    };
    let engine = w.engine(script);
    let mut options = RunOptions::new(orchestrator());
    options.backup_order = backup_to(ProviderId::CodexCli);
    let id = engine.create_run(w.project.path(), "One page").unwrap();
    // A CLI that ran and failed is retried on the same CLI, as before, until attempts run out.
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Failed
    );
    assert!(
        w.calls()
            .iter()
            .filter(|call| call.kind == InvocationKind::Execute)
            .all(|call| call.provider == ProviderId::ClaudeCode)
    );
    let history = w.store.lock().unwrap().events(&id).unwrap();
    assert!(!history.iter().any(|event| event.kind == "agent.switched"));
}

#[tokio::test]
async fn project_memory_goes_only_to_agents_set_to_use_it() {
    let w = world();
    let the_plan = plan(vec![easy("page", &[])]);
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        _ => edit(vec![("site/page.html", "page")], "page written"),
    });
    let mut options = RunOptions::new(orchestrator());
    options.orchestrator.use_project_memory = false;
    options.project_memory = "Pages use British spelling.".into();
    let id = engine.create_run(w.project.path(), "One page").unwrap();
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Completed
    );
    let calls = w.calls();
    let plan_call = calls
        .iter()
        .find(|call| call.kind == InvocationKind::Plan)
        .unwrap();
    assert!(plan_call.data.get("projectMemory").is_none());
    let work = calls
        .iter()
        .find(|call| call.kind == InvocationKind::Execute)
        .unwrap();
    assert_eq!(
        work.data["projectMemory"].as_str(),
        Some("Pages use British spelling.")
    );
}

#[tokio::test]
async fn the_orchestrator_names_a_team_and_the_team_picks_the_agent() {
    use noah_core::teams::Team;
    let w = world();
    // An easy task with a specialty nobody in the team has: the team still takes it.
    let mut named = task("page", "development", "easy", &["site/**"], &[], json!([]));
    named["team"] = json!("docs");
    let the_plan = plan(vec![named]);
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        _ => edit(vec![("site/page.html", "page")], "page written"),
    });
    // The team holds one editor, so it takes the task.
    w.store
        .lock()
        .unwrap()
        .save_team(
            &Team {
                id: "docs".into(),
                name: "Docs".into(),
                description: "Writes pages.".into(),
                icon: "file-text".into(),
                enabled: true,
                levels: vec![],
                built_in: false,
            }
            .single_level(vec!["text-processing".into()]),
        )
        .unwrap();
    let id = engine.create_run(w.project.path(), "One page").unwrap();
    assert_eq!(
        engine
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Completed
    );
    let calls = w.calls();
    let plan_call = calls
        .iter()
        .find(|call| call.kind == InvocationKind::Plan)
        .unwrap();
    let teams = plan_call.data["teams"].as_array().unwrap();
    assert!(
        teams
            .iter()
            .any(|team| team["id"] == "docs" && team["description"] == "Writes pages.")
    );
    let work = calls
        .iter()
        .find(|call| call.kind == InvocationKind::Execute)
        .unwrap();
    assert_eq!(work.agent, "text-processing");
    let tasks = w.store.lock().unwrap().tasks(&id).unwrap();
    assert_eq!(tasks[0].task.team.as_deref(), Some("docs"));
}

#[tokio::test]
async fn a_team_id_the_orchestrator_invented_is_dropped_from_the_task() {
    let w = world();
    let mut made_up = easy("page", &[]);
    made_up["team"] = json!("not-a-team");
    let the_plan = plan(vec![made_up]);
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        _ => edit(vec![("site/page.html", "page")], "page written"),
    });
    let id = engine.create_run(w.project.path(), "One page").unwrap();
    engine
        .run(&id, &RunOptions::new(orchestrator()))
        .await
        .unwrap();
    let tasks = w.store.lock().unwrap().tasks(&id).unwrap();
    // No team ships with NOAH, so no team holds the agent that took the task.
    assert_eq!(tasks[0].task.team, None);
}

#[tokio::test]
async fn a_run_uses_only_the_agents_of_the_teams_chosen_for_it() {
    let w = world();
    let the_plan = plan(vec![easy("page", &[])]);
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        _ => edit(vec![("site/page.html", "page")], "page written"),
    });
    for (team, agent) in [("docs", "text-processing"), ("code", "development")] {
        w.store
            .lock()
            .unwrap()
            .save_team(
                &noah_core::teams::Team {
                    id: team.into(),
                    name: team.into(),
                    description: String::new(),
                    icon: "users".into(),
                    enabled: true,
                    levels: vec![],
                    built_in: false,
                }
                .single_level(vec![agent.into()]),
            )
            .unwrap();
    }
    let id = engine.create_run(w.project.path(), "One page").unwrap();
    let mut options = RunOptions::new(orchestrator());
    options.teams = vec!["code".into()];
    engine.run(&id, &options).await.unwrap();
    let calls = w.calls();
    let plan_call = calls
        .iter()
        .find(|call| call.kind == InvocationKind::Plan)
        .unwrap();
    // The Orchestrator hears of the chosen team only, and the "easy" task still goes to its agent.
    let teams = plan_call.data["teams"].as_array().unwrap();
    assert_eq!(teams.len(), 1);
    assert_eq!(teams[0]["id"], "code");
    let work = calls
        .iter()
        .find(|call| call.kind == InvocationKind::Execute)
        .unwrap();
    assert_eq!(work.agent, "development");
}

#[tokio::test(flavor = "multi_thread")]
async fn planner_and_reviewer_are_told_whether_commands_could_run_and_a_worker_without_the_tool_is_flagged()
 {
    let w = world();
    let the_plan = plan(vec![task(
        "api",
        "development",
        "medium",
        &["src/**"],
        &[],
        json!([{ "type": "file_contains", "path": "src/api.ts", "text": "export" }]),
    )]);
    let script = move |call: &Call, _: usize| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        InvocationKind::Review => answer(pass()),
        _ => edit(vec![("src/api.ts", "export const api = 1;\n")], "api added"),
    };

    // Commands off: nobody can run a build, so neither the plan nor the review may hang on one.
    let engine = w.engine(script.clone());
    let id = engine.create_run(w.project.path(), "Add an API").unwrap();
    assert_eq!(
        engine
            .run(&id, &RunOptions::new(orchestrator()))
            .await
            .unwrap(),
        SessionStatus::Completed
    );
    let calls = w.calls();
    let planned = calls
        .iter()
        .find(|call| call.kind == InvocationKind::Plan)
        .unwrap();
    assert!(
        planned.data["commands"]
            .as_str()
            .unwrap()
            .starts_with("No agent can run any command")
    );
    let review = calls
        .iter()
        .find(|call| call.kind == InvocationKind::Review)
        .unwrap();
    assert!(
        review.data["reviewRule"]
            .as_str()
            .unwrap()
            .starts_with("Nobody could run commands")
    );

    // Commands on, but the shipped worker has no shell tool: the attempt says so, and the review still knows.
    w.calls.lock().unwrap().clear();
    let engine = w.engine(script.clone());
    let mut options = RunOptions::new(orchestrator());
    options.allow_shell = true;
    let id = engine
        .create_run(w.project.path(), "Add an API again")
        .unwrap();
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Completed
    );
    let calls = w.calls();
    let planned = calls
        .iter()
        .find(|call| call.kind == InvocationKind::Plan)
        .unwrap();
    assert!(
        planned.data["commands"]
            .as_str()
            .unwrap()
            .starts_with("No agent can run any command"),
        "the option is on, but no agent has the tool"
    );
    let review = calls
        .iter()
        .find(|call| call.kind == InvocationKind::Review)
        .unwrap();
    assert!(
        review.data["reviewRule"]
            .as_str()
            .unwrap()
            .starts_with("Nobody could run commands")
    );
    let flagged = w.events.lock().unwrap().iter().any(|event| matches!(event, EngineEvent::TaskStatus { session_id, detail, .. } if *session_id == id && detail.contains("This agent cannot run commands")));
    assert!(
        flagged,
        "the attempt should say the agent cannot run commands"
    );

    // With the shell tool the worker may run commands, and the reviewer may ask for the result.
    let mut agent = w
        .store
        .lock()
        .unwrap()
        .agents()
        .unwrap()
        .into_iter()
        .find(|agent| agent.id == "development")
        .unwrap();
    agent.tools.push("shell".into());
    w.store.lock().unwrap().save_agent(&agent).unwrap();
    w.calls.lock().unwrap().clear();
    let engine = w.engine(script);
    let id = engine
        .create_run(w.project.path(), "Add an API a third time")
        .unwrap();
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Completed
    );
    let calls = w.calls();
    let planned = calls
        .iter()
        .find(|call| call.kind == InvocationKind::Plan)
        .unwrap();
    assert!(
        planned.data["commands"]
            .as_str()
            .unwrap()
            .starts_with("Only the specialists with runsCommands true")
    );
    let able: Vec<&str> = planned.data["specialists"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|agent| agent["runsCommands"] == true)
        .map(|agent| agent["specialty"].as_str().unwrap())
        .collect();
    assert_eq!(able, ["development"]);
    // It also knows how many tasks of each group can work at the same time.
    assert_eq!(
        planned.data["atOnce"],
        json!({ "easy": 4, "medium": 4, "hard": 2 })
    );
    let review = calls
        .iter()
        .find(|call| call.kind == InvocationKind::Review)
        .unwrap();
    assert!(
        review.data["reviewRule"]
            .as_str()
            .unwrap()
            .starts_with("You cannot run commands. The worker could")
    );
    let flagged = w.events.lock().unwrap().iter().any(|event| matches!(event, EngineEvent::TaskStatus { session_id, detail, .. } if *session_id == id && detail.contains("cannot run commands")));
    assert!(!flagged);
}

/// A task whose result can only come from a command stops at once when nobody may run one: no call
/// is made, no attempt is used, and the reason says what to turn on. Retry then works.
#[tokio::test(flavor = "multi_thread")]
async fn a_task_that_needs_commands_stops_at_once_when_no_agent_may_run_them() {
    let w = world();
    let mut bench = task(
        "bench",
        "text-processing",
        "easy",
        &["bench.md"],
        &[],
        json!([{ "type": "git_diff_nonempty" }]),
    );
    bench["needsCommands"] = json!(true);
    let the_plan = plan(vec![bench]);
    let engine = w.engine(move |call, _| match call.kind {
        InvocationKind::Plan => answer(the_plan.clone()),
        InvocationKind::Review => answer(pass()),
        _ => edit(vec![("bench.md", "42 passes\n")], "ran it"),
    });
    let detail = |id: &str| {
        let task = w.store.lock().unwrap().tasks(id).unwrap().remove(0);
        (task.status, task.attempt, task.detail)
    };

    // Commands are off for the run.
    let id = engine.create_run(w.project.path(), "Run it").unwrap();
    let mut options = RunOptions::new(orchestrator());
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Failed
    );
    assert_eq!(
        detail(&id),
        (
            TaskStatus::Failed,
            0,
            "This task needs to run commands, but “Let agents run commands” is off for this run. Turn it on, then retry.".into()
        )
    );

    // Commands are on, but no agent has the tool.
    engine.retry(&id).unwrap();
    options.allow_shell = true;
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Failed
    );
    assert_eq!(
        detail(&id),
        (
            TaskStatus::Failed,
            0,
            "This task needs to run commands, but none of the agents for this run has “Run commands” in its tools. Turn it on for one on the Agents page, then retry.".into()
        )
    );
    assert_eq!(w.execute_calls("bench"), 0, "no quota was used on it");

    // One agent gets the tool: retry gives it the task.
    let mut agent = w
        .store
        .lock()
        .unwrap()
        .agents()
        .unwrap()
        .into_iter()
        .find(|agent| agent.id == "development")
        .unwrap();
    agent.tools.push("shell".into());
    w.store.lock().unwrap().save_agent(&agent).unwrap();
    engine.retry(&id).unwrap();
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Completed
    );
    assert_eq!(
        w.tasks(&id)[0],
        (
            "bench".into(),
            TaskStatus::Completed,
            Some("development".into())
        )
    );
    assert_eq!(w.execute_calls("bench"), 1);
}

/// With every agent turned off after planning, the task fails with the reason instead of the whole
/// run ending on an internal error.
#[tokio::test(flavor = "multi_thread")]
async fn a_task_nobody_can_take_fails_and_says_why() {
    let w = world();
    let the_plan = plan(vec![task(
        "page",
        "development",
        "easy",
        &["**"],
        &[],
        json!([]),
    )]);
    let store = w.store.clone();
    let engine = w.engine(move |_, _| {
        let store = store.lock().unwrap();
        for mut agent in store.agents().unwrap() {
            agent.enabled = false;
            store.save_agent(&agent).unwrap();
        }
        answer(the_plan.clone())
    });
    let id = engine.create_run(w.project.path(), "Write a page").unwrap();
    let status = engine
        .run(&id, &RunOptions::new(orchestrator()))
        .await
        .unwrap();
    assert_eq!(status, SessionStatus::Failed);
    let task = w.store.lock().unwrap().tasks(&id).unwrap().remove(0);
    assert_eq!(task.status, TaskStatus::Failed);
    assert_eq!(
        task.detail,
        "No enabled agent can take this task. Enable one on the Agents page, then retry."
    );
}

// ---------------------------------------------------------------------------------------------
// What the user settled for the project

/// Makes the project folder one that holds two repositories and one without a commit.
fn with_repositories(world: &World) {
    let folder = world.project.path();
    std::fs::remove_dir_all(folder.join(".git")).unwrap();
    for name in ["shop", "api"] {
        let dir = folder.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        raw_git(&dir, &["init", "-q"]);
        std::fs::write(dir.join("main.txt"), "v1\n").unwrap();
        raw_git(&dir, &["add", "-A"]);
        raw_git(&dir, &["commit", "-q", "-m", "first"]);
    }
    std::fs::create_dir_all(folder.join("fresh")).unwrap();
    raw_git(&folder.join("fresh"), &["init", "-q"]);
}

fn projects(list: &[(&str, bool)]) -> RunSetup {
    RunSetup {
        projects: list
            .iter()
            .map(|(path, may_change)| RunProject {
                path: path.to_string(),
                name: path.to_string(),
                own_git: true,
                may_change: *may_change,
            })
            .collect(),
        ..RunSetup::default()
    }
}

fn account(provider_id: ProviderId, id: &str) -> RunAccount {
    RunAccount {
        provider_id,
        id: id.into(),
        name: format!("{id}@example.invalid"),
        login: Login::Folder(PathBuf::from(id)),
    }
}

fn missing(summary: &str) -> Value {
    json!({
        "verdict": "FAIL", "summary": summary, "acceptanceCriteria": [],
        "findings": [{ "severity": "high", "file": null, "description": summary, "requiredCorrection": "Add it." }]
    })
}

/// Whether a call is the check of the whole request, not of one task.
fn checks_whole(call: &Call) -> bool {
    call.kind == InvocationKind::Review && call.data["task"]["title"] == "The whole request"
}

#[tokio::test]
async fn work_in_several_repositories_runs_side_by_side_and_is_undone_together() {
    let world = world();
    with_repositories(&world);
    let engine = world.engine(|call, _| match call.kind {
        InvocationKind::Plan => answer(plan(vec![
            task(
                "t-shop",
                "text-processing",
                "easy",
                &["shop/**"],
                &[],
                json!([{ "type": "git_diff_nonempty" }]),
            ),
            task(
                "t-api",
                "text-processing",
                "easy",
                &["api/**"],
                &[],
                json!([{ "type": "file_contains", "path": "api/main.txt", "text": "v2" }]),
            ),
            task(
                "t-fresh",
                "text-processing",
                "easy",
                &["fresh/**"],
                &[],
                json!([{ "type": "file_exists", "path": "fresh/new.txt" }]),
            ),
        ])),
        _ => match call.data["task"]["id"].as_str().unwrap() {
            "t-shop" => edit(vec![("shop/main.txt", "v2 shop\n")], "shop"),
            "t-api" => edit(
                vec![("api/main.txt", "v2 api\n"), ("api/more.txt", "more\n")],
                "api",
            ),
            _ => edit(vec![("fresh/new.txt", "new\n")], "fresh"),
        },
    });
    let id = engine
        .create_run(world.project.path(), "all of it")
        .unwrap();
    let status = engine
        .run(&id, &RunOptions::new(orchestrator()))
        .await
        .unwrap();
    assert_eq!(status, SessionStatus::Completed);
    assert_eq!(world.read("shop/main.txt").unwrap(), "v2 shop\n");
    assert_eq!(world.read("api/more.txt").unwrap(), "more\n");
    assert_eq!(world.read("fresh/new.txt").unwrap(), "new\n");
    for task in ["t-shop", "t-api", "t-fresh"] {
        let workers = world.workers(task);
        assert_eq!(workers.len(), 1);
        assert!(
            !world.in_project(&workers[0]),
            "side by side, in a worktree"
        );
        assert!(!workers[0].workdir.exists());
    }
    assert!(!world.project.path().join(".git").exists());

    engine.undo(&id).unwrap();
    assert_eq!(world.read("shop/main.txt").unwrap(), "v1\n");
    assert_eq!(world.read("api/main.txt").unwrap(), "v1\n");
    assert!(world.read("api/more.txt").is_none() && world.read("fresh/new.txt").is_none());
    for name in ["shop", "api"] {
        let dir = world.project.path().join(name);
        assert_eq!(raw_git(&dir, &["status", "--porcelain"]), "");
    }
}

#[tokio::test]
async fn a_crash_in_a_folder_of_repositories_is_recovered() {
    let world = world();
    with_repositories(&world);
    let handler = |call: &Call, _: usize| match call.kind {
        InvocationKind::Plan => answer(plan(vec![task(
            "t",
            "text-processing",
            "easy",
            &["shop/**"],
            &[],
            json!([]),
        )])),
        _ => edit(vec![("shop/main.txt", "half\n")], "x"),
    };
    let engine = world.engine(handler);
    let id = engine.create_run(world.project.path(), "x").unwrap();
    // What a kill in the middle of the attempt leaves behind.
    let repo = world.git.open(world.project.path(), true).unwrap();
    let base = repo.snapshot("base").unwrap();
    let reference = repo.keep(&format!("checkpoints/{id}"), &base).unwrap();
    {
        let mut store = world.store.lock().unwrap();
        store.set_checkpoint(&id, &reference).unwrap();
        store.move_session(&id, SessionStatus::Planning).unwrap();
        let one = plan(vec![task(
            "t",
            "text-processing",
            "easy",
            &["shop/**"],
            &[],
            json!([]),
        )]);
        store
            .save_plan(&id, &serde_json::from_value(one).unwrap(), &[])
            .unwrap();
        store.move_session(&id, SessionStatus::Executing).unwrap();
        store
            .move_task(&id, "t", TaskStatus::Assigned, None)
            .unwrap();
        store.begin_attempt(&id, "t", "a", &base, None).unwrap();
        store
            .move_task(&id, "t", TaskStatus::Running, None)
            .unwrap();
    }
    std::fs::write(world.project.path().join("shop/main.txt"), "half\n").unwrap();
    assert_eq!(engine.recover().unwrap(), vec![id.clone()]);
    assert_eq!(world.read("shop/main.txt").unwrap(), "v1\n");
    assert_eq!(world.session_status(&id), SessionStatus::Paused);
    let status = engine
        .run(&id, &RunOptions::new(orchestrator()))
        .await
        .unwrap();
    assert_eq!(status, SessionStatus::Completed);
    assert_eq!(world.read("shop/main.txt").unwrap(), "half\n");
}

#[tokio::test]
async fn only_the_projects_the_user_chose_may_change() {
    let world = world();
    with_repositories(&world);
    let engine = world.engine(|call, _| match call.kind {
        InvocationKind::Plan => answer(plan(vec![task(
            "t",
            "text-processing",
            "easy",
            &["**"],
            &[],
            json!([]),
        )])),
        _ => match call.data["attempt"].as_u64().unwrap() {
            1 => edit(vec![("shop/a.txt", "a\n"), ("api/b.txt", "b\n")], "both"),
            _ => edit(
                vec![("shop/a.txt", "a\n"), ("shop/docs/c.md", "c\n")],
                "kept out",
            ),
        },
    });
    let mut options = RunOptions::new(orchestrator());
    options.setup = RunSetup {
        about: "A shop".into(),
        done_when: "It sells".into(),
        keep_out: vec!["shop/docs/**".into()],
        ..projects(&[("", false), ("shop", true), ("api", false)])
    };
    let id = engine.create_run(world.project.path(), "x").unwrap();
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Failed
    );
    assert!(
        world.read("shop/a.txt").is_none(),
        "the attempts were undone"
    );
    assert!(world.read("api/b.txt").is_none() && world.read("shop/docs/c.md").is_none());
    let feedback = world.workers("t")[1].data["feedback"].to_string();
    assert!(feedback.contains("api/b.txt") && !feedback.contains("shop/a.txt"));

    // The planner and the workers know what the user settled.
    let calls = world.calls();
    let told = &calls[0].data["project"];
    assert_eq!(told["about"], "A shop");
    assert_eq!(told["projects"][0]["path"], ".");
    assert_eq!(told["projects"][1]["mayChange"], true);
    assert!(
        calls[0].data["projectRule"]
            .as_str()
            .unwrap()
            .contains("mayChange")
    );
    assert_eq!(calls[1].data["project"]["doneWhen"], "It sells");
}

#[tokio::test]
async fn the_chosen_accounts_plan_and_work_and_take_over_from_each_other() {
    let world = world();
    let engine = world.engine(|call, _| match call.kind {
        InvocationKind::Plan => answer(plan(vec![
            task(
                "one",
                "text-processing",
                "easy",
                &["one.txt"],
                &[],
                json!([]),
            ),
            task(
                "two",
                "text-processing",
                "easy",
                &["two.txt"],
                &[],
                json!([]),
            ),
            task(
                "last",
                "text-processing",
                "easy",
                &["last.txt"],
                &["one", "two"],
                json!([]),
            ),
        ])),
        _ if call.login == Login::Folder("b".into()) => Action {
            writes: vec![("two.txt", "half\n")],
            reply: Reply::Error(ProviderError::QuotaReached(ProviderId::ClaudeCode)),
        },
        _ => match call.data["task"]["id"].as_str().unwrap() {
            "one" => edit(vec![("one.txt", "1\n")], "1"),
            "two" => edit(vec![("two.txt", "2\n")], "2"),
            _ => edit(vec![("last.txt", "3\n")], "3"),
        },
    });
    let mut options = RunOptions::new(orchestrator());
    options.accounts = Some(RunAccounts {
        manager: account(options.orchestrator.provider_id, "lead"),
        helpers: vec![
            account(ProviderId::ClaudeCode, "a"),
            account(ProviderId::ClaudeCode, "b"),
        ],
    });
    // The agents in use must be on the CLI of the accounts.
    for mut agent in default_agents() {
        agent.provider_id = ProviderId::ClaudeCode;
        world.store.lock().unwrap().save_agent(&agent).unwrap();
    }
    let id = engine.create_run(world.project.path(), "x").unwrap();
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Completed
    );
    assert_eq!(world.read("two.txt").unwrap(), "2\n");
    let logins: Vec<Login> = world.calls().into_iter().map(|call| call.login).collect();
    let folder = |id: &str| Login::Folder(id.into());
    // Two tasks at once go to two accounts; the one out of quota gets nothing more.
    assert_eq!(
        logins,
        vec![
            folder("lead"),
            folder("a"),
            folder("b"),
            folder("a"),
            folder("a")
        ]
    );
    let two = world.store.lock().unwrap().tasks(&id).unwrap();
    assert!(
        two.iter().all(|task| task.attempt == 1),
        "a move costs no attempt"
    );
    assert!(
        world
            .events
            .lock()
            .unwrap()
            .iter()
            .any(|event| matches!(event,
        EngineEvent::Switched { from_account: Some(from), to_account: Some(to), .. }
            if from == "b@example.invalid" && to == "a@example.invalid"))
    );
}

#[tokio::test]
async fn a_run_stops_when_no_chosen_account_can_be_used() {
    let world = world();
    let engine = world.engine(|call, _| match call.kind {
        InvocationKind::Plan => answer(plan(vec![
            task(
                "one",
                "text-processing",
                "easy",
                &["one.txt"],
                &[],
                json!([]),
            ),
            task(
                "two",
                "text-processing",
                "easy",
                &["two.txt"],
                &["one"],
                json!([]),
            ),
        ])),
        _ => Action {
            writes: vec![],
            reply: Reply::Error(ProviderError::NotSignedIn(call.provider)),
        },
    });
    let mut options = RunOptions::new(orchestrator());
    options.backup_order = backup_to(ProviderId::CodexCli);
    options.accounts = Some(RunAccounts {
        manager: account(ProviderId::ClaudeCode, "lead"),
        helpers: vec![account(ProviderId::Antigravity, "g")],
    });
    let id = engine.create_run(world.project.path(), "x").unwrap();
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Failed
    );
    // The backup CLI was not chosen for this run, so it is not used.
    let calls = world.calls();
    assert!(
        calls[1..]
            .iter()
            .all(|call| call.provider == ProviderId::Antigravity)
    );
    let tasks = world.store.lock().unwrap().tasks(&id).unwrap();
    assert!(
        tasks[0].detail.contains("None of the accounts") || tasks[0].detail.contains("signed in"),
        "{}",
        tasks[0].detail
    );
}

#[tokio::test]
async fn the_whole_result_is_checked_and_what_is_missing_is_done() {
    let world = world();
    let engine = world.engine(|call, _| match call.kind {
        InvocationKind::Plan if call.data["stillMissing"].is_null() => answer(plan(vec![task(
            "t",
            "text-processing",
            "easy",
            &["one.txt"],
            &[],
            json!([]),
        )])),
        InvocationKind::Plan => answer(plan(vec![
            task("t", "text-processing", "easy", &["two.txt"], &[], json!([])),
            task(
                "u",
                "text-processing",
                "easy",
                &["three.txt"],
                &["t"],
                json!([]),
            ),
        ])),
        InvocationKind::Review => {
            let changed = call.data["changedFiles"].to_string();
            answer(if changed.contains("three.txt") {
                pass()
            } else {
                missing("There is no second file.")
            })
        }
        _ => match call.data["task"]["id"].as_str().unwrap() {
            "t" => edit(vec![("one.txt", "1\n")], "1"),
            "r2-t" => edit(vec![("two.txt", "2\n")], "2"),
            _ => edit(vec![("three.txt", "3\n")], "3"),
        },
    });
    let mut options = RunOptions::new(orchestrator());
    options.setup.until_done = true;
    options.setup.done_when = "There are three files".into();
    let id = engine
        .create_run(world.project.path(), "Write files")
        .unwrap();
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Completed
    );
    assert_eq!(world.read("three.txt").unwrap(), "3\n");
    let ids: Vec<String> = world.tasks(&id).into_iter().map(|(id, _, _)| id).collect();
    assert_eq!(ids, vec!["t", "r2-t", "r2-u"]);
    let calls = world.calls();
    let checks: Vec<&Call> = calls.iter().filter(|call| checks_whole(call)).collect();
    assert_eq!(checks.len(), 2);
    assert!(
        checks[0].data["task"]["acceptanceCriteria"]
            .to_string()
            .contains("three files")
    );
    let second = calls
        .iter()
        .filter(|call| call.kind == InvocationKind::Plan)
        .nth(1)
        .unwrap();
    assert_eq!(
        second.data["stillMissing"]["summary"],
        "There is no second file."
    );
    // The run shows the whole plan.
    let plan = world
        .store
        .lock()
        .unwrap()
        .session(&id)
        .unwrap()
        .unwrap()
        .plan
        .unwrap();
    assert_eq!(plan["tasks"].as_array().unwrap().len(), 3);
    engine.undo(&id).unwrap();
    assert!(world.read("one.txt").is_none() && world.read("three.txt").is_none());
}

#[tokio::test]
async fn a_run_that_never_gets_done_stops_and_says_what_is_missing() {
    let world = world();
    let engine = world.engine(|call, _| match call.kind {
        InvocationKind::Plan => answer(plan(vec![task(
            "t",
            "text-processing",
            "easy",
            &["one.txt"],
            &[],
            json!([]),
        )])),
        InvocationKind::Review => answer(missing("Still no title.")),
        _ => edit(vec![("one.txt", "1\n")], "1"),
    });
    let mut options = RunOptions::new(orchestrator());
    options.setup.until_done = true;
    let id = engine.create_run(world.project.path(), "x").unwrap();
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Failed
    );
    assert_eq!(
        world
            .calls()
            .iter()
            .filter(|call| checks_whole(call))
            .count(),
        3
    );
    assert_eq!(world.tasks(&id).len(), 3);
    assert!(world.events.lock().unwrap().iter().any(|event| matches!(event,
        EngineEvent::RunStatus { status: SessionStatus::Failed, detail, .. } if detail == "Something is still missing: Still no title.")));
    // Retry looks again, and goes on from there.
    engine.retry(&id).unwrap();
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Failed
    );
    let ids: Vec<String> = world.tasks(&id).into_iter().map(|(id, _, _)| id).collect();
    assert_eq!(ids, vec!["t", "r2-t", "r3-t", "r4-t", "r5-t"]);
}

#[tokio::test]
async fn a_check_of_the_whole_that_cannot_finish_does_not_lose_the_work() {
    let world = world();
    let engine = world.engine(|call, _| match call.kind {
        InvocationKind::Plan => answer(plan(vec![task(
            "t",
            "text-processing",
            "easy",
            &["one.txt"],
            &[],
            json!([]),
        )])),
        InvocationKind::Review => Action {
            writes: vec![],
            reply: Reply::Error(ProviderError::QuotaReached(call.provider)),
        },
        _ => edit(vec![("one.txt", "1\n")], "1"),
    });
    let mut options = RunOptions::new(orchestrator());
    options.setup.until_done = true;
    let id = engine.create_run(world.project.path(), "x").unwrap();
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Completed
    );
    assert!(world.events.lock().unwrap().iter().any(|event| matches!(event,
        EngineEvent::RunStatus { status: SessionStatus::Completed, detail, .. } if detail.contains("could not finish"))));
}

#[tokio::test]
async fn a_run_paused_during_the_check_of_the_whole_checks_again_on_resume() {
    let world = world();
    let engine = Arc::new(world.engine(|call, index| match call.kind {
        InvocationKind::Plan => answer(plan(vec![task(
            "t",
            "text-processing",
            "easy",
            &["one.txt"],
            &[],
            json!([]),
        )])),
        InvocationKind::Review if index == 2 => Action {
            writes: vec![],
            reply: Reply::Hang,
        },
        InvocationKind::Review => answer(pass()),
        _ => edit(vec![("one.txt", "1\n")], "1"),
    }));
    let mut options = RunOptions::new(orchestrator());
    options.setup.until_done = true;
    let id = engine.create_run(world.project.path(), "x").unwrap();
    let running = {
        let (engine, id, options) = (engine.clone(), id.clone(), options.clone());
        tokio::spawn(async move { engine.run(&id, &options).await })
    };
    until(|| world.calls().iter().any(checks_whole)).await;
    assert_eq!(world.session_status(&id), SessionStatus::Verifying);
    engine.pause(&id, true);
    assert_eq!(running.await.unwrap().unwrap(), SessionStatus::Paused);
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Completed
    );
    assert_eq!(world.execute_calls("t"), 1);
}

#[tokio::test]
async fn agents_hand_on_what_they_found_and_know_where_the_run_stands() {
    let world = world();
    let note = |text: &str, file: &str| json!({ "text": text, "files": [file] });
    let engine = world.engine(move |call, _| match call.kind {
        InvocationKind::Plan => {
            let mut plan = plan(vec![
                easy("one", &[]),
                easy("two", &["one"]),
                easy("three", &["two"]),
            ]);
            plan["notes"] = json!([
                note("The page is site/index.html.", "site/index.html"),
                note("About a file that is not there.", "gone.html"),
            ]);
            answer(plan)
        }
        _ => {
            let id = call.data["task"]["id"].as_str().unwrap();
            let (file, text): (&'static str, &'static str) = match id {
                "one" => ("site/one.txt", "1\n"),
                "two" => ("site/index.html", "<h1>new</h1>\n"),
                _ => ("site/three.txt", "3\n"),
            };
            Action {
                writes: vec![(file, text)],
                reply: Reply::Answer(json!({
                    "summary": format!("did {id}"),
                    "notes": [note(&format!("{id} wrote {file}."), file)],
                })),
            }
        }
    });
    let options = RunOptions::new(orchestrator());
    let id = engine.create_run(world.project.path(), "x").unwrap();
    assert_eq!(
        engine.run(&id, &options).await.unwrap(),
        SessionStatus::Completed
    );

    let shared = |task: &str| world.workers(task)[0].data["shared"].clone();
    let texts = |data: &Value| -> Vec<String> {
        let notes = data["notes"].as_array().unwrap();
        notes
            .iter()
            .map(|note| note["text"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(texts(&shared("one")), ["The page is site/index.html."]);
    // The note of the task it depends on comes first.
    assert_eq!(
        texts(&shared("two")),
        ["one wrote site/one.txt.", "The page is site/index.html."]
    );
    // The second task changed the page, so the older note about it is gone.
    assert_eq!(
        texts(&shared("three")),
        ["two wrote site/index.html.", "one wrote site/one.txt."]
    );
    let go = shared("two")["go"].clone();
    assert_eq!(go["at"], "1 of 3 tasks done");
    assert_eq!(go["done"][0]["summary"], "did one");
    assert_eq!(go["next"], json!(["three"]));

    // The next run starts from what this one found, until it is undone.
    let next = engine.create_run(world.project.path(), "y").unwrap();
    engine.run(&next, &options).await.unwrap();
    let plans: Vec<Call> = world
        .calls()
        .into_iter()
        .filter(|call| call.kind == InvocationKind::Plan)
        .collect();
    assert!(texts(&plans[0].data["shared"]).is_empty());
    assert_eq!(texts(&plans[1].data["shared"]).len(), 3);
    engine.undo(&next).unwrap();
    let left = world.store.lock().unwrap();
    let left = left
        .shared_notes(&world.project.path().display().to_string())
        .unwrap();
    assert!(left.iter().all(|note| note.session_id != next));
}
