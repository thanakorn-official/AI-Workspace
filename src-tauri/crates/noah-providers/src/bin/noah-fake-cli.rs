//! A stand-in for the official CLIs, used only by NOAH's tests so they never reach a real account or
//! spend quota.
//!
//! It reads `noah-fake-scenario.json` from the folder it sits in (each test copies it to its own
//! folder), writes what it was given (arguments, environment, input, working folder) to
//! `noah-fake-record.json` there, then plays the scenario: print lines, write
//! files, start a child, go quiet, exit with a code. Named `claude`, `codex` or `agy`, it answers
//! `--version` like that CLI.
//!
//! `cases` lets one scenario answer several kinds of call: the first case whose `contains` text is
//! in the input replaces the scenario's output and files. NOAH's end-to-end test uses it to play a
//! whole run (plan, work, review, chat) without a real CLI.

use std::collections::BTreeMap;
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Scenario {
    /// "all" reads stdin to the end first; "rpc" answers JSON-RPC lines from `rpc`; "none" skips it.
    stdin: Option<String>,
    rpc: BTreeMap<String, Value>,
    stdout: Vec<String>,
    stderr: String,
    line_delay_ms: u64,
    write_files: Vec<(String, String)>,
    /// Start a child that writes a counter to this file every 50 ms, to test process-tree stopping.
    heartbeat: Option<String>,
    /// Print a line this often for `print_for_ms`, to test the idle watchdog.
    print_every_ms: u64,
    print_for_ms: u64,
    hang_ms: u64,
    exit: i32,
    cases: Vec<Case>,
}

#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Case {
    /// Chosen when the input (NOAH's prompt) contains this text.
    contains: String,
    stdout: Vec<String>,
    write_files: Vec<(String, String)>,
    line_delay_ms: Option<u64>,
    hang_ms: Option<u64>,
    /// For a CLI that fails: what it says, and the exit code it ends with.
    stderr: Option<String>,
    exit: Option<i32>,
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("__heartbeat") {
        heartbeat(Path::new(&args[1]));
        return;
    }
    if args.first().map(String::as_str) == Some("--version") {
        println!("{}", version());
        return;
    }
    let home = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf))
        .unwrap_or_default();
    let mut scenario: Scenario = std::fs::read_to_string(home.join("noah-fake-scenario.json"))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();

    let env: BTreeMap<String, String> = std::env::vars().collect();
    let save = |stdin_text: &str| {
        let record = json!({ "args": args, "env": env, "stdin": stdin_text, "cwd": std::env::current_dir().ok() });
        let _ = std::fs::write(home.join("noah-fake-record.json"), record.to_string());
    };
    let mut stdin_text = String::new();
    match scenario.stdin.as_deref().unwrap_or("all") {
        "none" => {}
        "rpc" => {
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                stdin_text.push_str(&line);
                stdin_text.push('\n');
                // NOAH may stop the CLI as soon as it has its answer, so the record is kept current.
                save(&stdin_text);
                let Ok(message) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                let (Some(id), Some(method)) = (message.get("id"), message["method"].as_str())
                else {
                    continue;
                };
                let reply = match scenario.rpc.get(method) {
                    Some(result) => json!({ "id": id, "result": result }),
                    None => {
                        json!({ "id": id, "error": { "message": format!("unknown method {method}") } })
                    }
                };
                println!("{reply}");
                let _ = std::io::stdout().flush();
            }
        }
        _ => {
            let _ = std::io::stdin().read_to_string(&mut stdin_text);
        }
    }

    save(&stdin_text);

    // Status commands ask with their arguments, everything else with the prompt on stdin.
    let asked = format!(
        "{}\n{stdin_text}",
        std::env::args().skip(1).collect::<Vec<_>>().join(" ")
    );
    if let Some(case) = std::mem::take(&mut scenario.cases)
        .into_iter()
        .find(|case| asked.contains(&case.contains))
    {
        scenario.stdout = case.stdout;
        scenario.write_files = case.write_files;
        scenario.line_delay_ms = case.line_delay_ms.unwrap_or(scenario.line_delay_ms);
        scenario.hang_ms = case.hang_ms.unwrap_or(scenario.hang_ms);
        scenario.stderr = case.stderr.unwrap_or(scenario.stderr);
        scenario.exit = case.exit.unwrap_or(scenario.exit);
    }

    if let Some(path) = &scenario.heartbeat {
        let _ = std::process::Command::new(std::env::current_exe().unwrap_or_default())
            .args(["__heartbeat", path])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
    }
    for (path, content) in &scenario.write_files {
        let path = PathBuf::from(path);
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(path, content);
    }
    for line in &scenario.stdout {
        println!("{line}");
        let _ = std::io::stdout().flush();
        if scenario.line_delay_ms > 0 {
            std::thread::sleep(Duration::from_millis(scenario.line_delay_ms));
        }
    }
    if !scenario.stderr.is_empty() {
        eprint!("{}", scenario.stderr);
    }
    if scenario.print_every_ms > 0 {
        let end = Instant::now() + Duration::from_millis(scenario.print_for_ms);
        let mut count = 0u64;
        while Instant::now() < end {
            count += 1;
            println!("{{\"tick\":{count}}}");
            let _ = std::io::stdout().flush();
            std::thread::sleep(Duration::from_millis(scenario.print_every_ms));
        }
    }
    if scenario.hang_ms > 0 {
        std::thread::sleep(Duration::from_millis(scenario.hang_ms));
    }
    std::process::exit(scenario.exit);
}

fn version() -> &'static str {
    let name = std::env::current_exe()
        .ok()
        .and_then(|path| {
            path.file_stem()
                .map(|stem| stem.to_string_lossy().to_lowercase())
        })
        .unwrap_or_default();
    if name.starts_with("claude") {
        "2.1.351 (Claude Code)"
    } else if name.starts_with("codex") {
        "codex-cli 0.179.0"
    } else if name.starts_with("agy") {
        "1.6.0"
    } else {
        "noah-fake-cli 1.0.0"
    }
}

fn heartbeat(path: &Path) {
    let mut count = 0u64;
    loop {
        count += 1;
        let _ = std::fs::write(path, count.to_string());
        std::thread::sleep(Duration::from_millis(50));
    }
}
