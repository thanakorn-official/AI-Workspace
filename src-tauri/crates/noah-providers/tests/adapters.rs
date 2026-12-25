//! Each adapter end to end against the fake CLI: the flags it sends, the prompt on stdin, the events
//! it reads, the checked result, and how failures are explained. No real account is used.

mod common;

use std::time::Duration;

use common::{Fake, source_env};
use noah_core::agents::{ProviderId, default_agents};
use noah_core::results::{AgentResult, InvocationKind};
use noah_providers::env::cli_environment;
use noah_providers::runner::Cancel;
use noah_providers::{
    Invocation, ProviderError, ProviderEvent, account_state, adapter, discovery, invoke, prompt,
};
use serde_json::{Value, json};

fn call(fake: &Fake, kind: InvocationKind, allow_shell: bool) -> Invocation {
    let agent = &default_agents()[0];
    Invocation {
        kind,
        agent_id: agent.id.clone(),
        model: Some("sonnet".into()),
        effort: Some("high".into()),
        workdir: fake.work.path().to_path_buf(),
        prompt: prompt::build(kind, agent, allow_shell, &json!({ "task": "Add a footer" })),
        allow_shell,
        resume: None,
        timeout: Duration::from_secs(60),
        idle_timeout: Some(Duration::from_secs(30)),
    }
}

async fn run(
    provider: ProviderId,
    fake: &Fake,
    invocation: &Invocation,
) -> (
    Result<noah_providers::Outcome, ProviderError>,
    Vec<ProviderEvent>,
) {
    let env = cli_environment(provider, source_env(), None);
    let mut events = Vec::new();
    let result = invoke(
        adapter(provider),
        &fake.exe,
        env,
        invocation,
        &Cancel::new(),
        |event| events.push(event),
    )
    .await;
    (result, events)
}

fn lines(values: &[Value]) -> Vec<String> {
    values.iter().map(Value::to_string).collect()
}

#[tokio::test]
async fn claude_edits_files_and_returns_a_summary() {
    let fake = Fake::new(
        "claude",
        json!({
            "stdout": lines(&[
                json!({ "type": "system", "session_id": "sess-1" }),
                json!({ "type": "stream_event", "event": { "delta": { "text": "Working" } } }),
                json!({ "type": "result", "session_id": "sess-1", "result": "", "structured_output": { "summary": "Added footer.html" } }),
            ]),
            "write_files": [["site/footer.html", "<footer></footer>"]],
        }),
    );
    let invocation = call(&fake, InvocationKind::Execute, false);
    let (result, events) = run(ProviderId::ClaudeCode, &fake, &invocation).await;
    let outcome = result.unwrap();
    assert_eq!(outcome.session.as_deref(), Some("sess-1"));
    let AgentResult::Execute(worker) = outcome.result else {
        panic!("wrong kind")
    };
    assert_eq!(worker.summary, "Added footer.html");
    assert!(events.contains(&ProviderEvent::Text {
        text: "Working".into()
    }));
    // The CLI edited the project folder directly.
    assert!(fake.work.path().join("site").join("footer.html").is_file());

    let args = fake.args().join(" ");
    assert!(args.starts_with("-p --output-format stream-json"), "{args}");
    assert!(args.contains("--restricted --safe-mode --permission-prompts none --permission-mode acceptEdits --tools Read,Glob,Grep,Edit,Write"), "{args}");
    assert!(args.contains("--model sonnet --effort high"));
    assert!(!args.contains("Bash"));
    let record = fake.record();
    let stdin = record["stdin"].as_str().unwrap();
    assert!(stdin.contains("Add a footer") && stdin.contains("editing files directly"));
    assert!(
        !args.contains("Add a footer"),
        "the prompt must go through stdin"
    );
}

#[tokio::test]
async fn codex_reviews_read_only_and_can_resume() {
    let fake = Fake::new(
        "codex",
        json!({
            "stdout": lines(&[
                json!({ "type": "thread.started", "thread_id": "th-1" }),
                json!({ "type": "item.completed", "item": { "type": "agent_message", "text": json!({
                    "verdict": "PASS", "summary": "ok", "findings": [], "acceptanceCriteria": [{ "criterion": "footer", "passed": true }]
                }).to_string() } }),
            ]),
        }),
    );
    let mut invocation = call(&fake, InvocationKind::Review, true);
    invocation.model = Some("gpt-6.3-astra".into());
    invocation.resume = Some("th-0".into());
    let (result, _) = run(ProviderId::CodexCli, &fake, &invocation).await;
    let outcome = result.unwrap();
    assert!(matches!(outcome.result, AgentResult::Review(_)));
    assert_eq!(outcome.session.as_deref(), Some("th-1"));
    let args = fake.args();
    let joined = args.join(" ");
    assert!(
        joined.contains("--sandbox read-only") && joined.contains("--disable shell_tool"),
        "{joined}"
    );
    assert_eq!(&args[args.len() - 3..], ["resume", "th-0", "-"]);
    let schema_at = args
        .iter()
        .position(|arg| arg == "--output-schema")
        .unwrap();
    // The schema file lived in a private folder that is gone after the call.
    assert!(!std::path::Path::new(&args[schema_at + 1]).exists());
}

#[tokio::test]
async fn antigravity_plans_with_writes_denied() {
    let plan = json!({ "goal": "Footer", "tasks": [{
        "id": "t1", "title": "Footer", "description": "Add it", "specialty": "frontend", "complexity": "easy",
        "priority": "normal", "dependencies": [], "allowedPaths": ["site/**"], "acceptanceCriteria": ["exists"],
        "verification": [{ "type": "file_exists", "path": "site/footer.html" }]
    }] });
    let fake = Fake::new(
        "agy",
        json!({ "stdout": lines(&[json!({ "event": "result", "result": { "status": "SUCCESS", "structured_output": plan } })]) }),
    );
    let mut invocation = call(&fake, InvocationKind::Plan, false);
    invocation.model = None;
    invocation.effort = None;
    let (result, _) = run(ProviderId::Antigravity, &fake, &invocation).await;
    assert!(matches!(result.unwrap().result, AgentResult::Plan(_)));
    let args = fake.args();
    let settings: Value =
        serde_json::from_str(&args[args.iter().position(|arg| arg == "--settings").unwrap() + 1])
            .unwrap();
    let deny = settings["permissions"]["deny"].to_string();
    assert!(
        deny.contains("write_file(*)") && deny.contains("command(*)"),
        "{deny}"
    );
    assert!(!args.contains(&"--model".to_string()));
    let stdin: Value =
        serde_json::from_str(fake.record()["stdin"].as_str().unwrap().trim()).unwrap();
    assert_eq!(stdin["event"], "user");
}

#[tokio::test]
async fn failures_are_explained() {
    let cases = [
        ("Please run /login to continue", "not signed in"),
        ("Error: usage limit reached, resets at 5pm", "quota"),
        ("model not found: claude-x", "model"),
        ("segfault", "failed"),
    ];
    for (stderr, expected) in cases {
        let fake = Fake::new("claude", json!({ "stderr": stderr, "exit": 1 }));
        let (result, _) = run(
            ProviderId::ClaudeCode,
            &fake,
            &call(&fake, InvocationKind::Chat, false),
        )
        .await;
        let error = result.unwrap_err();
        let matched = match expected {
            "not signed in" => matches!(error, ProviderError::NotSignedIn(_)),
            "quota" => matches!(error, ProviderError::QuotaReached(_)),
            "model" => matches!(error, ProviderError::ModelUnavailable(_)),
            _ => matches!(
                error,
                ProviderError::Failed {
                    exit_code: Some(1),
                    ..
                }
            ),
        };
        assert!(matched, "{stderr} -> {error:?}");
    }
}

#[tokio::test]
async fn answers_in_the_wrong_shape_are_rejected() {
    // NOAH 1 workers returned file contents; that shape is refused now.
    let fake = Fake::new(
        "claude",
        json!({ "stdout": lines(&[json!({ "type": "result", "structured_output": { "summary": "x", "changes": [] } })]) }),
    );
    let (result, _) = run(
        ProviderId::ClaudeCode,
        &fake,
        &call(&fake, InvocationKind::Execute, false),
    )
    .await;
    assert!(
        matches!(result, Err(ProviderError::BadOutput(..))),
        "{result:?}"
    );

    let fake = Fake::new("codex", json!({ "stdout": [] }));
    let (result, _) = run(
        ProviderId::CodexCli,
        &fake,
        &call(&fake, InvocationKind::Chat, false),
    )
    .await;
    assert!(
        matches!(result, Err(ProviderError::BadOutput(..))),
        "{result:?}"
    );
}

#[tokio::test]
async fn unsafe_model_names_never_reach_the_cli() {
    let fake = Fake::new("codex", json!({}));
    let mut invocation = call(&fake, InvocationKind::Chat, false);
    invocation.effort = Some("high\" --dangerously-bypass-approvals-and-sandbox \"".into());
    let (result, _) = run(ProviderId::CodexCli, &fake, &invocation).await;
    assert!(matches!(result, Err(ProviderError::Setup(_))));
    invocation.effort = None;
    invocation.model = Some("gpt --sandbox danger-full-access".into());
    let (result, _) = run(ProviderId::CodexCli, &fake, &invocation).await;
    assert!(matches!(result, Err(ProviderError::Setup(_))));
    assert!(
        !fake.path("noah-fake-record.json").exists(),
        "the CLI must not have started"
    );
}

#[tokio::test]
async fn commands_are_reported_when_allowed() {
    let fake = Fake::new(
        "claude",
        json!({ "stdout": lines(&[
            json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": "u1", "name": "PowerShell", "input": { "command": "npm test" } }] } }),
            json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "u1", "content": [{ "type": "text", "text": "1 failing" }], "is_error": true }] } }),
            json!({ "type": "result", "structured_output": { "summary": "ran tests" } }),
        ]) }),
    );
    let (result, events) = run(
        ProviderId::ClaudeCode,
        &fake,
        &call(&fake, InvocationKind::Execute, true),
    )
    .await;
    result.unwrap();
    let record = events
        .iter()
        .find_map(|event| match event {
            ProviderEvent::Command { record } => Some(record.clone()),
            _ => None,
        })
        .unwrap();
    assert_eq!(
        (
            record.command.as_str(),
            record.failed,
            record.output.as_str()
        ),
        ("npm test", true, "1 failing")
    );
    assert!(
        fake.args()
            .join(" ")
            .contains("--allowedTools Bash,PowerShell")
    );
}

#[tokio::test]
async fn account_state_through_each_cli() {
    let env = |provider| cli_environment(provider, source_env(), None);

    let claude = Fake::new(
        "claude",
        json!({ "stdout": [json!({ "loggedIn": true, "authMethod": "claude.ai", "email": "me@example.com" }).to_string()] }),
    );
    let state = account_state::sign_in(
        ProviderId::ClaudeCode,
        &claude.exe,
        &env(ProviderId::ClaudeCode),
    )
    .await
    .unwrap();
    assert!(state.signed_in);
    assert_eq!(claude.args(), ["auth", "status", "--json"]);

    let usage_text = "Current session: 20% used · resets 4pm";
    let claude = Fake::new(
        "claude",
        json!({ "stdout": [json!({ "result": usage_text, "num_turns": 0, "total_cost_usd": 0 }).to_string()] }),
    );
    let usage = account_state::usage(
        ProviderId::ClaudeCode,
        &claude.exe,
        &env(ProviderId::ClaudeCode),
    )
    .await
    .unwrap();
    assert_eq!(usage.windows[0].used_percent, 20.0);

    let codex = Fake::new(
        "codex",
        json!({ "stdin": "rpc", "rpc": {
            "initialize": {},
            "account/rateLimits/read": { "rateLimits": { "primary": { "usedPercent": 42, "windowDurationMins": 300 }, "planType": "pro" } },
        } }),
    );
    let usage = account_state::usage(ProviderId::CodexCli, &codex.exe, &env(ProviderId::CodexCli))
        .await
        .unwrap();
    assert_eq!(
        (usage.windows[0].used_percent, usage.plan.as_deref()),
        (42.0, Some("pro"))
    );
    assert_eq!(codex.args(), ["app-server"]);

    let codex = Fake::new(
        "codex",
        json!({ "stdin": "rpc", "rpc": { "initialize": {}, "model/list": { "data": [{ "id": "gpt-6.3-astra", "isDefault": true }] } } }),
    );
    let models =
        account_state::models(ProviderId::CodexCli, &codex.exe, &env(ProviderId::CodexCli))
            .await
            .unwrap();
    assert_eq!(models[0].id, "gpt-6.3-astra");

    let agy = Fake::new("agy", json!({ "stdout": ["Signed in as me@example.com"] }));
    let state = account_state::sign_in(
        ProviderId::Antigravity,
        &agy.exe,
        &env(ProviderId::Antigravity),
    )
    .await
    .unwrap();
    assert_eq!(state.account.as_deref(), Some("me@example.com"));
}

#[tokio::test]
async fn discovery_checks_the_version_line() {
    let env = cli_environment(ProviderId::ClaudeCode, source_env(), None);
    let claude = Fake::new("claude", json!({}));
    let install = discovery::check(ProviderId::ClaudeCode, &claude.exe, &env)
        .await
        .unwrap();
    assert_eq!(install.version, "2.1.351");
    // A program that does not answer like Claude Code is not taken for it.
    let other = Fake::new("something", json!({}));
    assert!(
        discovery::check(ProviderId::ClaudeCode, &other.exe, &env)
            .await
            .is_none()
    );
    let codex = Fake::new("codex", json!({}));
    assert_eq!(
        discovery::check(ProviderId::CodexCli, &codex.exe, &env)
            .await
            .unwrap()
            .version,
        "0.179.0"
    );
}

#[test]
fn leftover_call_folders_are_removed_and_nothing_else() {
    let temp = tempfile::tempdir().unwrap();
    std::fs::create_dir(temp.path().join("noah-call-left")).unwrap();
    std::fs::write(temp.path().join("noah-call-left").join("schema.json"), "{}").unwrap();
    std::fs::create_dir(temp.path().join("someone-else")).unwrap();
    std::fs::write(
        temp.path().join("noah-call-file"),
        "a file, not a call folder",
    )
    .unwrap();
    // A folder newer than the limit stays: it may belong to a call that is still running.
    assert_eq!(
        adapter::remove_stale_call_folders(temp.path(), Duration::from_secs(3600)),
        0
    );
    assert!(temp.path().join("noah-call-left").exists());
    assert_eq!(
        adapter::remove_stale_call_folders(temp.path(), Duration::ZERO),
        1
    );
    assert!(!temp.path().join("noah-call-left").exists());
    assert!(temp.path().join("someone-else").exists());
    assert!(temp.path().join("noah-call-file").exists());
}

/// Files are named the way the project knows them, also when the agent worked in a worktree, and
/// Codex reports its file changes one by one.
#[tokio::test]
async fn steps_name_files_inside_the_working_folder() {
    let fake = Fake::new("codex", json!({}));
    let folder = call(&fake, InvocationKind::Execute, false).workdir;
    let inside = folder.join("src").join("a.ts").display().to_string();
    let fake = Fake::new(
        "codex",
        json!({ "stdout": lines(&[
            json!({ "type": "item.completed", "item": { "type": "agent_message", "text": "Looking at the page." } }),
            json!({ "type": "item.completed", "item": { "type": "file_change", "status": "completed", "changes": [{ "path": inside, "kind": "update" }, { "path": "C:/elsewhere/b.ts", "kind": "add" }] } }),
            json!({ "type": "item.completed", "item": { "type": "agent_message", "text": "{\"summary\":\"ok\"}" } }),
        ]) }),
    );
    let mut invocation = call(&fake, InvocationKind::Execute, false);
    invocation.workdir = folder;
    std::fs::create_dir_all(&invocation.workdir).unwrap();
    let (result, events) = run(ProviderId::CodexCli, &fake, &invocation).await;
    assert!(result.is_ok(), "{result:?}");
    let steps: Vec<(String, String)> = events
        .iter()
        .filter_map(|event| match event {
            ProviderEvent::Step { record } => Some((record.tool.clone(), record.subject.clone())),
            _ => None,
        })
        .collect();
    assert_eq!(
        steps,
        [
            (String::new(), "Looking at the page.".to_string()),
            ("Update".to_string(), "src/a.ts".to_string()),
            ("Add".to_string(), "C:/elsewhere/b.ts".to_string()),
        ]
    );
}
