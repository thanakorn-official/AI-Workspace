//! The process runner against the fake CLI: no shell, fixed environment, time and output limits, and
//! the whole process tree stopped. Margins are wide so a busy machine does not make these flaky.

mod common;

use std::time::{Duration, Instant};

use common::{Fake, source_env};
use noah_core::agents::ProviderId;
use noah_providers::env::cli_environment;
use noah_providers::runner::{self, Cancel, CliCommand, LineAction, RunError, Stdin, TimeoutKind};
use serde_json::json;

fn command(fake: &Fake) -> CliCommand {
    let mut command = CliCommand::new(&fake.exe, fake.work.path());
    command.env = cli_environment(ProviderId::ClaudeCode, source_env(), None);
    command.total_timeout = Duration::from_secs(60);
    command
}

/// Reads the heartbeat counter twice, apart; equal values mean the child process is gone.
async fn heartbeat_stopped(path: &std::path::Path) -> bool {
    tokio::time::sleep(Duration::from_millis(400)).await;
    let first = std::fs::read_to_string(path).unwrap_or_default();
    tokio::time::sleep(Duration::from_millis(600)).await;
    let second = std::fs::read_to_string(path).unwrap_or_default();
    first == second
}

async fn wait_for_file(path: &std::path::Path) {
    let start = Instant::now();
    while !path.exists() && start.elapsed() < Duration::from_secs(20) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(path.exists(), "the child process did not start");
}

#[tokio::test]
async fn passes_arguments_literally_and_input_through_stdin() {
    let fake = Fake::new("claude", json!({ "stdout": ["one", "two"], "exit": 3 }));
    let mut command = command(&fake);
    let tricky = r#"a & b | "c" %PATH% $(whoami) ; rm -rf /"#;
    command.args = vec!["-p".into(), tricky.into()];
    command.stdin = Stdin::Text("the prompt\nline 2".into());
    let mut lines = Vec::new();
    let output = runner::run(command, &Cancel::new(), |line| {
        lines.push(line.to_string());
        LineAction::Continue
    })
    .await
    .unwrap();
    assert_eq!(output.exit_code, Some(3));
    assert_eq!(lines, vec!["one", "two"]);
    assert_eq!(fake.args(), vec!["-p".to_string(), tricky.to_string()]);
    let record = fake.record();
    assert_eq!(record["stdin"], "the prompt\nline 2");
    let cwd = std::path::PathBuf::from(record["cwd"].as_str().unwrap());
    assert_eq!(
        cwd.canonicalize().unwrap(),
        fake.work.path().canonicalize().unwrap()
    );
}

#[tokio::test]
async fn the_cli_never_sees_api_keys() {
    let fake = Fake::new("claude", json!({}));
    runner::run(command(&fake), &Cancel::new(), |_| LineAction::Continue)
        .await
        .unwrap();
    let env = fake.record()["env"].clone();
    let keys: Vec<String> = env
        .as_object()
        .unwrap()
        .keys()
        .map(|key| key.to_uppercase())
        .collect();
    for secret in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"] {
        assert!(
            !keys.contains(&secret.to_string()),
            "{secret} reached the CLI"
        );
    }
    assert!(keys.contains(&"PATH".to_string()));
}

#[tokio::test]
async fn stops_a_quiet_cli_with_the_idle_watchdog() {
    let fake = Fake::new(
        "claude",
        json!({ "stdout": ["started"], "hang_ms": 30_000 }),
    );
    let mut command = command(&fake);
    command.idle_timeout = Some(Duration::from_millis(800));
    let start = Instant::now();
    let error = runner::run(command, &Cancel::new(), |_| LineAction::Continue)
        .await
        .unwrap_err();
    assert!(
        matches!(error, RunError::Timeout(TimeoutKind::Idle)),
        "{error:?}"
    );
    assert!(start.elapsed() < Duration::from_secs(15));
}

#[tokio::test]
async fn keeps_a_cli_that_keeps_printing_past_the_idle_limit() {
    // Prints every 100 ms for 3 s against a 1.5 s idle limit: 15x headroom per gap.
    let fake = Fake::new(
        "claude",
        json!({ "print_every_ms": 100, "print_for_ms": 3_000 }),
    );
    let mut command = command(&fake);
    command.idle_timeout = Some(Duration::from_millis(1_500));
    let mut ticks = 0;
    let output = runner::run(command, &Cancel::new(), |_| {
        ticks += 1;
        LineAction::Continue
    })
    .await
    .unwrap();
    assert_eq!(output.exit_code, Some(0));
    assert!(ticks >= 10, "only {ticks} lines");
}

#[tokio::test]
async fn the_total_limit_stops_the_whole_process_tree() {
    let fake = Fake::new("claude", json!({ "hang_ms": 60_000 }));
    let beat = fake.path("beat.txt");
    std::fs::write(
        fake.path("noah-fake-scenario.json"),
        json!({ "hang_ms": 60_000, "heartbeat": beat }).to_string(),
    )
    .unwrap();
    let mut command = command(&fake);
    command.total_timeout = Duration::from_secs(3);
    let error = runner::run(command, &Cancel::new(), |_| LineAction::Continue)
        .await
        .unwrap_err();
    assert!(
        matches!(error, RunError::Timeout(TimeoutKind::Total)),
        "{error:?}"
    );
    wait_for_file(&beat).await;
    assert!(
        heartbeat_stopped(&beat).await,
        "a child of the CLI is still running"
    );
}

#[tokio::test]
async fn cancel_stops_the_cli_and_its_children() {
    let fake = Fake::new("claude", json!({}));
    let beat = fake.path("beat.txt");
    std::fs::write(
        fake.path("noah-fake-scenario.json"),
        json!({ "hang_ms": 60_000, "heartbeat": beat }).to_string(),
    )
    .unwrap();
    let cancel = Cancel::new();
    let stopper = cancel.clone();
    let beat_file = beat.clone();
    tokio::spawn(async move {
        wait_for_file(&beat_file).await;
        stopper.cancel();
    });
    let start = Instant::now();
    let error = runner::run(command(&fake), &cancel, |_| LineAction::Continue)
        .await
        .unwrap_err();
    assert!(matches!(error, RunError::Cancelled), "{error:?}");
    assert!(start.elapsed() < Duration::from_secs(30));
    assert!(
        heartbeat_stopped(&beat).await,
        "a child of the CLI is still running"
    );
}

#[tokio::test]
async fn a_child_left_running_after_exit_is_stopped_too() {
    let fake = Fake::new("claude", json!({}));
    let beat = fake.path("beat.txt");
    std::fs::write(
        fake.path("noah-fake-scenario.json"),
        json!({ "stdout": ["done"], "heartbeat": beat }).to_string(),
    )
    .unwrap();
    let output = runner::run(command(&fake), &Cancel::new(), |_| LineAction::Continue)
        .await
        .unwrap();
    assert_eq!(output.exit_code, Some(0));
    wait_for_file(&beat).await;
    assert!(
        heartbeat_stopped(&beat).await,
        "a child of the CLI outlived it"
    );
}

/// Tasks that work side by side share NOAH's attention: preparing one (Git making its folder) can
/// keep it from the other's pipe for seconds, just as that one's CLI exits.
#[test]
fn nothing_is_lost_when_noah_is_held_up_as_the_cli_exits() {
    let fake = Fake::new(
        "claude",
        json!({ "stdout": ["started", "the answer"], "line_delay_ms": 50 }),
    );
    // Few threads read pipes here, so the test can keep them busy: the last read then starts late,
    // as it does on a busy computer.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let mut lines = Vec::new();
    runtime.block_on(async {
        let cancel = Cancel::new();
        let work = runner::run(command(&fake), &cancel, |line| {
            if lines.is_empty() {
                for _ in 0..2 {
                    tokio::task::spawn_blocking(|| std::thread::sleep(Duration::from_millis(500)));
                }
            }
            lines.push(line.to_string());
            LineAction::Continue
        });
        let busy = async {
            for _ in 0..3 {
                std::thread::sleep(Duration::from_millis(2_500));
                tokio::task::yield_now().await;
            }
        };
        let (output, ()) = tokio::join!(work, busy);
        output.unwrap();
    });
    assert_eq!(lines, vec!["started", "the answer"]);
}

#[tokio::test]
async fn output_limits() {
    let fake = Fake::new("claude", json!({ "stdout": ["x".repeat(5_000)] }));
    let mut first = command(&fake);
    first.max_output_bytes = 1_000;
    let error = runner::run(first, &Cancel::new(), |_| LineAction::Continue)
        .await
        .unwrap_err();
    assert!(matches!(error, RunError::OutputTooLarge), "{error:?}");

    let fake = Fake::new("claude", json!({ "stdout": ["y".repeat(50_000)] }));
    let mut second = command(&fake);
    second.max_line_bytes = 10_000;
    let error = runner::run(second, &Cancel::new(), |_| LineAction::Continue)
        .await
        .unwrap_err();
    assert!(matches!(error, RunError::LineTooLong), "{error:?}");
}

#[tokio::test]
async fn refuses_relative_programs_and_missing_folders() {
    let fake = Fake::new("claude", json!({}));
    let relative = CliCommand::new("claude.exe", fake.work.path());
    assert!(matches!(
        runner::run(relative, &Cancel::new(), |_| LineAction::Continue).await,
        Err(RunError::BadPath(_))
    ));
    let missing = CliCommand::new(&fake.exe, fake.work.path().join("nope"));
    assert!(matches!(
        runner::run(missing, &Cancel::new(), |_| LineAction::Continue).await,
        Err(RunError::BadPath(_))
    ));
    let mut long = command(&fake);
    long.args = vec!["a".repeat(40_000)];
    assert!(matches!(
        runner::run(long, &Cancel::new(), |_| LineAction::Continue).await,
        Err(RunError::CommandLineTooLong)
    ));
}

#[tokio::test]
async fn the_fake_cli_answers_by_what_it_is_asked() {
    let scenario = json!({
        "stdout": ["default"],
        "cases": [
            { "contains": "Untrusted plan data", "stdout": ["planned"] },
            { "contains": "Untrusted execute data", "stdout": ["worked"], "write_files": [["made.txt", "x"]] },
        ]
    });
    for (input, expected, file) in [
        ("... Untrusted plan data: {}", "planned", false),
        ("... Untrusted execute data: {}", "worked", true),
        ("... Untrusted chat data: {}", "default", false),
    ] {
        let fake = Fake::new("claude", scenario.clone());
        let mut command = command(&fake);
        command.stdin = Stdin::Text(input.into());
        let mut lines = Vec::new();
        runner::run(command, &Cancel::new(), |line| {
            lines.push(line.to_string());
            LineAction::Continue
        })
        .await
        .unwrap();
        assert_eq!(lines, vec![expected]);
        // Relative files land in the folder the CLI works in, as a real CLI's edits do.
        assert_eq!(fake.work.path().join("made.txt").exists(), file);
    }
}
