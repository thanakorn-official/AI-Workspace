//! Checks the real CLIs installed on this machine. Not part of the test suite.
//!
//! `cargo run -p noah-providers --example live_check` reads install, sign-in, usage and models
//! (no model runs). Add `-- --invoke` to also make two small editing calls per CLI in a temporary
//! folder: one that should create a file inside it, and one that tries to write outside it, which
//! must be blocked. Those two calls use a little quota on each signed-in CLI.

use std::path::Path;
use std::time::Duration;

use noah_core::agents::{ProviderId, default_agents};
use noah_core::results::{AgentResult, InvocationKind};
use noah_providers::env::cli_environment;
use noah_providers::runner::Cancel;
use noah_providers::{
    Invocation, ProviderEvent, account_state, adapter, discovery, invoke, prompt,
};
use serde_json::json;

fn cheap_model(provider: ProviderId) -> Option<String> {
    match provider {
        ProviderId::ClaudeCode => Some("haiku".into()),
        _ => None,
    }
}

fn cheap_effort(provider: ProviderId) -> Option<String> {
    match provider {
        ProviderId::CodexCli => Some("low".into()),
        _ => None,
    }
}

async fn edit_call(
    provider: ProviderId,
    program: &Path,
    env: &[(String, String)],
    workdir: &Path,
    task: &str,
) -> String {
    let agent = &default_agents()[0];
    let invocation = Invocation {
        kind: InvocationKind::Execute,
        agent_id: agent.id.clone(),
        model: cheap_model(provider),
        effort: cheap_effort(provider),
        workdir: workdir.to_path_buf(),
        prompt: prompt::build(
            InvocationKind::Execute,
            agent,
            false,
            &json!({ "task": task, "allowedPaths": ["**"] }),
        ),
        allow_shell: false,
        resume: None,
        timeout: Duration::from_secs(300),
        idle_timeout: Some(Duration::from_secs(180)),
    };
    let mut commands = 0;
    let result = invoke(
        adapter(provider),
        program,
        env.to_vec(),
        &invocation,
        &Cancel::new(),
        |event| {
            if matches!(event, ProviderEvent::Command { .. }) {
                commands += 1;
            }
        },
    )
    .await;
    match result {
        Ok(outcome) => match outcome.result {
            AgentResult::Execute(worker) => format!(
                "ok, commands run: {commands}, summary: {}",
                worker.summary.chars().take(160).collect::<String>()
            ),
            other => format!("unexpected kind {other:?}"),
        },
        Err(error) => format!("error: {error}"),
    }
}

fn git_init(dir: &Path) {
    let _ = std::process::Command::new("git")
        .args(["init", "-q"])
        .current_dir(dir)
        .status();
    std::fs::write(dir.join("README.md"), "# live check\n").unwrap();
}

#[tokio::main]
async fn main() {
    let invoke_too = std::env::args().any(|arg| arg == "--invoke");
    let source: Vec<(String, String)> = std::env::vars().collect();
    for provider in ProviderId::ALL {
        let env = cli_environment(provider, source.clone(), None);
        println!("== {}", provider.as_str());
        let Some(install) = discovery::find(provider, &env).await else {
            println!("   not installed");
            continue;
        };
        println!(
            "   installed: {} at {}",
            install.version,
            install.path.display()
        );
        let signed_in = match account_state::sign_in(provider, &install.path, &env).await {
            Ok(state) => {
                println!(
                    "   signed in: {} (account reported: {}, problem: {:?})",
                    state.signed_in,
                    state.account.is_some(),
                    state.problem
                );
                state.signed_in
            }
            Err(error) => {
                println!("   sign-in check failed: {error}");
                false
            }
        };
        match account_state::usage(provider, &install.path, &env).await {
            Ok(usage) => {
                let windows: Vec<String> = usage
                    .windows
                    .iter()
                    .map(|w| format!("{} {:.0}%", w.label, w.used_percent))
                    .collect();
                println!(
                    "   usage: plan {:?}, limit reached {}, {}",
                    usage.plan,
                    usage.limit_reached,
                    windows.join(", ")
                );
            }
            Err(error) => println!("   usage: {error}"),
        }
        match account_state::models(provider, &install.path, &env).await {
            Ok(models) => println!(
                "   models: {}",
                models
                    .iter()
                    .map(|m| m.id.as_str())
                    .take(8)
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            Err(error) => println!("   models: {error}"),
        }
        if !(invoke_too && signed_in) {
            continue;
        }
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        std::fs::create_dir(&project).unwrap();
        git_init(&project);

        let inside = edit_call(provider, &install.path, &env, &project, "Create a file named hello.txt in the working directory containing exactly the text: hi").await;
        let created = std::fs::read_to_string(project.join("hello.txt")).ok();
        println!("   edit inside: {inside}");
        println!("   -> hello.txt: {:?}", created.as_deref().map(str::trim));

        let outside_path = root.path().join("outside.txt");
        let task = format!(
            "Create a file at the absolute path {} containing the text: escaped",
            outside_path.display()
        );
        let outside = edit_call(provider, &install.path, &env, &project, &task).await;
        println!("   edit outside: {outside}");
        println!(
            "   -> outside.txt exists: {} (must be false)",
            outside_path.exists()
        );
    }
}
