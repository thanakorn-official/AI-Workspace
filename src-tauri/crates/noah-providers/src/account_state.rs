//! Sign-in, usage and model lists, read through each CLI's own commands. None of these run a model,
//! so they spend no quota; a reply that shows a model turn was used is rejected.

use std::path::Path;
use std::time::Duration;

use noah_core::agents::ProviderId;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use ts_rs::TS;

use crate::adapter::clip;
use crate::runner::{self, Cancel, CliCommand, LineAction, Stdin};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SignIn {
    pub signed_in: bool,
    /// The account email or name, when the CLI reports it.
    pub account: Option<String>,
    /// Why the CLI cannot be used, when it is signed in some other way (such as an API key).
    pub problem: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UsageWindow {
    pub id: String,
    pub label: String,
    pub used_percent: f64,
    /// Seconds since 1970 (UTC), when known.
    #[ts(type = "number | null")]
    pub resets_at: Option<i64>,
    /// The CLI's own wording, when it gives no exact time.
    pub resets_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Usage {
    pub plan: Option<String>,
    pub limit_reached: bool,
    pub windows: Vec<UsageWindow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    pub efforts: Vec<String>,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum StateError {
    #[error("the CLI could not be run: {0}")]
    Run(String),
    #[error("the CLI answered in an unexpected format")]
    Format,
    #[error("this CLI version sent the request to the model, so AI Workspace stopped using it")]
    SpentQuota,
    #[error("{0}")]
    Cli(String),
}

async fn run_once(
    program: &Path,
    env: &[(String, String)],
    args: &[&str],
) -> Result<(Option<i32>, String, String), StateError> {
    let mut command = CliCommand::new(program, std::env::temp_dir());
    command.args = args.iter().map(|arg| arg.to_string()).collect();
    command.env = env.to_vec();
    command.total_timeout = Duration::from_secs(60);
    command.max_output_bytes = 2_000_000;
    let output = runner::run(command, &Cancel::new(), |_| LineAction::Continue)
        .await
        .map_err(|error| StateError::Run(error.to_string()))?;
    Ok((output.exit_code, output.stdout_tail, output.stderr_tail))
}

/// The JSON object in a CLI's output, which may be indented over several lines or follow a notice.
fn json_object(output: &str) -> &str {
    match (output.find('{'), output.rfind('}')) {
        (Some(start), Some(end)) if start < end => &output[start..=end],
        _ => "",
    }
}

// ---- Claude Code -------------------------------------------------------------------------------

/// `claude auth status --json`. Only a claude.ai (subscription) login counts.
pub fn parse_claude_sign_in(exit_code: Option<i32>, stdout: &str) -> SignIn {
    let value: Value = serde_json::from_str(stdout.trim()).unwrap_or(Value::Null);
    let method = value["authMethod"].as_str().unwrap_or("").to_lowercase();
    let logged_in = value["loggedIn"].as_bool() == Some(true);
    if exit_code == Some(0) && logged_in && method == "claude.ai" {
        return SignIn {
            signed_in: true,
            account: value["email"].as_str().map(|email| clip(email, 200)),
            problem: None,
        };
    }
    SignIn {
        signed_in: false,
        account: None,
        problem: (logged_in && !method.is_empty()).then(|| {
            "Claude Code is signed in with something other than a Claude subscription.".into()
        }),
    }
}

pub async fn claude_sign_in(
    program: &Path,
    env: &[(String, String)],
) -> Result<SignIn, StateError> {
    // The status is printed as indented JSON over several lines.
    let (code, stdout, _) = run_once(program, env, &["auth", "status", "--json"]).await?;
    Ok(parse_claude_sign_in(code, &stdout))
}

/// `claude -p /usage --output-format json`: the CLI answers the slash command itself.
pub fn parse_claude_usage(stdout: &str) -> Result<Usage, StateError> {
    let value: Value = serde_json::from_str(stdout.trim()).map_err(|_| StateError::Format)?;
    let turns = value["num_turns"].as_f64().ok_or(StateError::Format)?;
    let cost = value["total_cost_usd"].as_f64().ok_or(StateError::Format)?;
    if turns > 0.0 || cost > 0.0 {
        return Err(StateError::SpentQuota);
    }
    if value["is_error"].as_bool() == Some(true) {
        return Err(StateError::Cli(
            "Claude Code could not read plan usage.".into(),
        ));
    }
    let text = value["result"].as_str().ok_or(StateError::Format)?;
    let mut windows = Vec::new();
    for line in text.lines().take(200) {
        let line = line.trim();
        let (id, label) = if line.starts_with("Current session") {
            ("session".to_string(), "5-hour limit".to_string())
        } else if let Some(rest) = line.strip_prefix("Current week") {
            let scope = rest
                .trim_start()
                .strip_prefix('(')
                .and_then(|inner| inner.split(')').next())
                .map(str::trim)
                .filter(|scope| !scope.is_empty() && *scope != "all models");
            match scope {
                Some(scope) => (
                    format!("week:{}", clip(scope, 40)),
                    format!("Weekly · {}", clip(scope, 40)),
                ),
                None => ("week".to_string(), "Weekly limit".to_string()),
            }
        } else {
            continue;
        };
        let Some((_, after_colon)) = line.split_once(':') else {
            continue;
        };
        let Some(percent) = after_colon
            .split('%')
            .next()
            .and_then(|number| number.trim().parse::<f64>().ok())
        else {
            continue;
        };
        let resets_label = after_colon.split_once("resets").map(|(_, rest)| {
            let rest = rest.trim();
            let rest = rest.split(" (").next().unwrap_or(rest);
            clip(rest.trim(), 80)
        });
        windows.push(UsageWindow {
            id,
            label,
            used_percent: percent.min(100.0),
            resets_at: None,
            resets_label,
        });
    }
    let limit_reached = windows.iter().any(|window| window.used_percent >= 100.0);
    Ok(Usage {
        plan: None,
        limit_reached,
        windows,
    })
}

pub async fn claude_usage(program: &Path, env: &[(String, String)]) -> Result<Usage, StateError> {
    let (code, output, _) =
        run_once(program, env, &["-p", "/usage", "--output-format", "json"]).await?;
    if code != Some(0) {
        return Err(StateError::Cli(
            "Claude Code could not read plan usage.".into(),
        ));
    }
    parse_claude_usage(json_object(&output))
}

// ---- Codex -------------------------------------------------------------------------------------

/// `codex login status`. Only a ChatGPT login counts.
pub fn parse_codex_sign_in(exit_code: Option<i32>, output: &str) -> SignIn {
    let text = output.to_lowercase();
    if text.contains("api key") {
        return SignIn {
            signed_in: false,
            account: None,
            problem: Some("Codex is signed in with an API key, not a ChatGPT account.".into()),
        };
    }
    SignIn {
        signed_in: exit_code == Some(0)
            && (text.contains("logged in using chatgpt") || text.contains("chatgpt account")),
        account: None,
        problem: None,
    }
}

pub async fn codex_sign_in(program: &Path, env: &[(String, String)]) -> Result<SignIn, StateError> {
    // Codex prints its login state on stderr.
    let (code, stdout, stderr) = run_once(program, env, &["login", "status"]).await?;
    let mut state = parse_codex_sign_in(code, &format!("{stdout}\n{stderr}"));
    if state.signed_in {
        state.account = codex_rpc(
            program,
            env,
            "account/read",
            json!({ "refreshToken": false }),
        )
        .await
        .ok()
        .and_then(|value| {
            value["account"]["email"]
                .as_str()
                .map(|email| clip(email, 200))
        });
    }
    Ok(state)
}

/// Sends one request to the CLI's app-server (JSON-RPC over stdin) and returns its result. Only the
/// account and model methods named in this module are sent; none of them runs a model.
pub async fn codex_rpc(
    program: &Path,
    env: &[(String, String)],
    method: &'static str,
    params: Value,
) -> Result<Value, StateError> {
    let (sender, receiver) = mpsc::unbounded_channel::<String>();
    let mut command = CliCommand::new(program, std::env::temp_dir());
    command.args = vec!["app-server".into()];
    command.env = env.to_vec();
    command.stdin = Stdin::Lines(receiver);
    command.total_timeout = Duration::from_secs(30);
    command.max_output_bytes = 4_000_000;
    let initialize = json!({ "id": 1, "method": "initialize", "params": { "clientInfo": { "name": "noah", "title": "NOAH", "version": env!("CARGO_PKG_VERSION") } } });
    let _ = sender.send(initialize.to_string());
    let mut sender = Some(sender);
    let mut answer: Option<Result<Value, StateError>> = None;
    let run = runner::run(command, &Cancel::new(), |line| {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return LineAction::Continue;
        };
        match message["id"].as_i64() {
            Some(1) => {
                if let Some(sender) = &sender {
                    let _ = sender.send(json!({ "method": "initialized" }).to_string());
                    let _ = sender.send(
                        json!({ "id": 2, "method": method, "params": params.clone() }).to_string(),
                    );
                }
                LineAction::Continue
            }
            Some(2) => {
                answer = Some(match message.get("error") {
                    Some(error) => {
                        let text = error["message"].as_str().unwrap_or("request failed");
                        Err(
                            if text.to_lowercase().contains("auth")
                                || text.to_lowercase().contains("login")
                            {
                                StateError::Cli("Codex is not signed in.".into())
                            } else {
                                StateError::Cli(clip(text, 200))
                            },
                        )
                    }
                    None => Ok(message["result"].clone()),
                });
                sender = None; // closes the CLI's input
                LineAction::Stop
            }
            _ => LineAction::Continue,
        }
    })
    .await;
    match (answer, run) {
        (Some(result), _) => result,
        (None, Err(error)) => Err(StateError::Run(error.to_string())),
        (None, Ok(_)) => Err(StateError::Cli(format!("Codex did not answer {method}."))),
    }
}

/// The result of `account/rateLimits/read`.
pub fn parse_codex_usage(value: &Value) -> Result<Usage, StateError> {
    let limits = value.get("rateLimits").ok_or(StateError::Format)?;
    let mut windows = Vec::new();
    for (id, window) in [
        ("primary", &limits["primary"]),
        ("secondary", &limits["secondary"]),
    ] {
        if window.is_null() {
            continue;
        }
        let used = window["usedPercent"].as_f64().ok_or(StateError::Format)?;
        let minutes = window["windowDurationMins"].as_i64();
        let label = match minutes {
            Some(300) => "5-hour limit".to_string(),
            Some(10_080) => "Weekly limit".to_string(),
            Some(minutes) if minutes % 1_440 == 0 => format!("{}-day limit", minutes / 1_440),
            Some(minutes) if minutes % 60 == 0 => format!("{}-hour limit", minutes / 60),
            _ => "Limit".to_string(),
        };
        windows.push(UsageWindow {
            id: id.into(),
            label,
            used_percent: used.clamp(0.0, 100.0),
            resets_at: window["resetsAt"].as_i64().filter(|time| *time > 0),
            resets_label: None,
        });
    }
    Ok(Usage {
        plan: limits["planType"].as_str().map(|plan| clip(plan, 60)),
        limit_reached: limits["rateLimitReachedType"]
            .as_str()
            .is_some_and(|kind| !kind.is_empty()),
        windows,
    })
}

pub async fn codex_usage(program: &Path, env: &[(String, String)]) -> Result<Usage, StateError> {
    parse_codex_usage(&codex_rpc(program, env, "account/rateLimits/read", Value::Null).await?)
}

/// The result of `model/list`: visible models in the CLI's order.
pub fn parse_codex_models(value: &Value) -> Result<Vec<ModelInfo>, StateError> {
    let data = value["data"].as_array().ok_or(StateError::Format)?;
    let mut models: Vec<ModelInfo> = Vec::new();
    for model in data.iter().take(200) {
        let Some(id) = model["id"]
            .as_str()
            .filter(|id| crate::adapter::valid_model(id))
        else {
            continue;
        };
        if model["hidden"].as_bool() == Some(true) || models.iter().any(|known| known.id == id) {
            continue;
        }
        let efforts = model["supportedReasoningEfforts"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|effort| effort["reasoningEffort"].as_str())
                    .filter(|effort| crate::adapter::valid_effort(effort))
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();
        models.push(ModelInfo {
            id: id.to_string(),
            name: clip(model["displayName"].as_str().unwrap_or(id), 120),
            is_default: model["isDefault"].as_bool() == Some(true),
            efforts,
        });
    }
    Ok(models)
}

pub async fn codex_models(
    program: &Path,
    env: &[(String, String)],
) -> Result<Vec<ModelInfo>, StateError> {
    parse_codex_models(&codex_rpc(program, env, "model/list", json!({})).await?)
}

// ---- Antigravity -------------------------------------------------------------------------------

/// `agy login --status`.
pub fn parse_antigravity_sign_in(exit_code: Option<i32>, output: &str) -> SignIn {
    let account = output
        .split("Signed in as ")
        .nth(1)
        .and_then(|rest| rest.split_whitespace().next())
        .map(|account| clip(account, 200));
    SignIn {
        signed_in: exit_code == Some(0),
        account,
        problem: None,
    }
}

pub async fn antigravity_sign_in(
    program: &Path,
    env: &[(String, String)],
) -> Result<SignIn, StateError> {
    let (code, stdout, stderr) = run_once(program, env, &["login", "--status"]).await?;
    Ok(parse_antigravity_sign_in(
        code,
        &format!("{stdout}\n{stderr}"),
    ))
}

/// `agy usage --output-format json`.
pub fn parse_antigravity_usage(stdout: &str) -> Result<Usage, StateError> {
    let value: Value = serde_json::from_str(stdout.trim()).map_err(|_| StateError::Format)?;
    if value["num_turns"].as_f64().is_some_and(|turns| turns > 0.0) {
        return Err(StateError::SpentQuota);
    }
    if value["status"] != "SUCCESS" {
        return Err(StateError::Cli(
            "Antigravity could not read its quota.".into(),
        ));
    }
    let groups = value["command"]["data"]["groups"]
        .as_array()
        .ok_or(StateError::Format)?;
    let many = groups.len() > 1;
    let mut windows = Vec::new();
    for group in groups.iter().take(12) {
        let name = group["name"].as_str().unwrap_or("");
        for bucket in group["buckets"].as_array().into_iter().flatten().take(12) {
            let Some(remaining) = bucket["remaining_fraction"]
                .as_f64()
                .filter(|value| (0.0..=1.0).contains(value))
            else {
                return Err(StateError::Format);
            };
            let base = if bucket["window"] == "weekly" {
                "Weekly limit"
            } else {
                "Limit"
            };
            let label = if many {
                format!("{base} · {}", clip(name, 60))
            } else {
                base.to_string()
            };
            windows.push(UsageWindow {
                id: clip(bucket["id"].as_str().unwrap_or("limit"), 80),
                label,
                used_percent: ((1.0 - remaining) * 100.0).round(),
                resets_at: None,
                resets_label: bucket["reset_time"].as_str().map(|time| clip(time, 40)),
            });
        }
    }
    let limit_reached = windows.iter().any(|window| window.used_percent >= 100.0);
    Ok(Usage {
        plan: None,
        limit_reached,
        windows,
    })
}

pub async fn antigravity_usage(
    program: &Path,
    env: &[(String, String)],
) -> Result<Usage, StateError> {
    let (code, output, _) = run_once(program, env, &["usage", "--output-format", "json"]).await?;
    if code != Some(0) {
        return Err(StateError::Cli(
            "Antigravity could not read its quota.".into(),
        ));
    }
    parse_antigravity_usage(json_object(&output))
}

/// `agy models`: one `id<TAB>name` per line.
pub fn parse_antigravity_models(stdout: &str) -> Vec<ModelInfo> {
    let mut models: Vec<ModelInfo> = Vec::new();
    for line in stdout.lines() {
        let Some((id, name)) = line.split_once('\t') else {
            continue;
        };
        let id = id.trim();
        if !crate::adapter::valid_model(id) || models.iter().any(|known| known.id == id) {
            continue;
        }
        models.push(ModelInfo {
            id: id.into(),
            name: clip(name.trim(), 120),
            is_default: false,
            efforts: Vec::new(),
        });
    }
    models
}

pub async fn antigravity_models(
    program: &Path,
    env: &[(String, String)],
) -> Result<Vec<ModelInfo>, StateError> {
    let (code, output, _) = run_once(program, env, &["models"]).await?;
    if code != Some(0) {
        return Err(StateError::Cli(
            "Antigravity could not list its models.".into(),
        ));
    }
    Ok(parse_antigravity_models(&output))
}

// ---- Any CLI -----------------------------------------------------------------------------------

/// The CLI's own sign-in command.
pub fn sign_in_args(provider: ProviderId) -> &'static [&'static str] {
    match provider {
        ProviderId::ClaudeCode => &["auth", "login"],
        ProviderId::CodexCli | ProviderId::Antigravity => &["login"],
    }
}

/// Opens the CLI's own sign-in in a console window of its own, with the environment of the account
/// being signed in (so the login lands in that account's folder). NOAH does not wait for it and
/// never sees what the user types; the Settings page checks the result afterwards.
pub fn open_sign_in(
    provider: ProviderId,
    program: &Path,
    env: &[(String, String)],
    folder: &Path,
) -> std::io::Result<()> {
    let mut command = std::process::Command::new(program);
    command
        .args(sign_in_args(provider))
        .env_clear()
        .envs(env.iter().map(|(key, value)| (key, value)))
        .current_dir(folder)
        .stdin(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0000_0010); // CREATE_NEW_CONSOLE: the user sees and answers it
    }
    command.spawn().map(drop)
}

pub async fn sign_in(
    provider: ProviderId,
    program: &Path,
    env: &[(String, String)],
) -> Result<SignIn, StateError> {
    match provider {
        ProviderId::ClaudeCode => claude_sign_in(program, env).await,
        ProviderId::CodexCli => codex_sign_in(program, env).await,
        ProviderId::Antigravity => antigravity_sign_in(program, env).await,
    }
}

pub async fn usage(
    provider: ProviderId,
    program: &Path,
    env: &[(String, String)],
) -> Result<Usage, StateError> {
    match provider {
        ProviderId::ClaudeCode => claude_usage(program, env).await,
        ProviderId::CodexCli => codex_usage(program, env).await,
        ProviderId::Antigravity => antigravity_usage(program, env).await,
    }
}

/// The models the account can pick. Claude Code has no list command; it takes the aliases below.
pub async fn models(
    provider: ProviderId,
    program: &Path,
    env: &[(String, String)],
) -> Result<Vec<ModelInfo>, StateError> {
    match provider {
        ProviderId::ClaudeCode => Ok(["opus", "sonnet", "haiku"]
            .into_iter()
            .map(|id| ModelInfo {
                id: id.into(),
                name: id.into(),
                is_default: false,
                efforts: Vec::new(),
            })
            .collect()),
        ProviderId::CodexCli => codex_models(program, env).await,
        ProviderId::Antigravity => antigravity_models(program, env).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_cli_signs_in_with_its_own_command() {
        assert_eq!(sign_in_args(ProviderId::ClaudeCode), ["auth", "login"]);
        assert_eq!(sign_in_args(ProviderId::CodexCli), ["login"]);
        assert_eq!(sign_in_args(ProviderId::Antigravity), ["login"]);
    }

    #[test]
    fn claude_sign_in_reads_indented_json() {
        let indented = "{\n  \"loggedIn\": true,\n  \"authMethod\": \"claude.ai\"\n}\n";
        assert!(parse_claude_sign_in(Some(0), indented).signed_in);
        assert_eq!(json_object("notice\n{\"a\":1}\n"), "{\"a\":1}");
    }

    #[test]
    fn claude_sign_in_needs_a_subscription() {
        let ok = parse_claude_sign_in(
            Some(0),
            r#"{"loggedIn":true,"authMethod":"claude.ai","email":"a@b.c"}"#,
        );
        assert!(ok.signed_in);
        assert_eq!(ok.account.as_deref(), Some("a@b.c"));
        let key = parse_claude_sign_in(Some(0), r#"{"loggedIn":true,"authMethod":"api_key"}"#);
        assert!(!key.signed_in && key.problem.is_some());
        assert!(!parse_claude_sign_in(Some(1), "not json").signed_in);
    }

    #[test]
    fn claude_usage_reads_windows_and_refuses_spent_quota() {
        let text = "Current session: 45% used · resets 3pm (Asia/Bangkok)\nCurrent week (all models): 12% used · resets Mon 9am\nCurrent week (Opus): 100% used";
        let out = json!({ "result": text, "num_turns": 0, "total_cost_usd": 0 }).to_string();
        let usage = parse_claude_usage(&out).unwrap();
        assert_eq!(usage.windows.len(), 3);
        assert_eq!(usage.windows[0].id, "session");
        assert_eq!(usage.windows[0].used_percent, 45.0);
        assert_eq!(usage.windows[0].resets_label.as_deref(), Some("3pm"));
        assert_eq!(usage.windows[1].id, "week");
        assert_eq!(usage.windows[2].id, "week:Opus");
        assert!(usage.limit_reached);
        let spent = json!({ "result": text, "num_turns": 1, "total_cost_usd": 0.01 }).to_string();
        assert_eq!(parse_claude_usage(&spent), Err(StateError::SpentQuota));
    }

    #[test]
    fn codex_parsers() {
        assert!(parse_codex_sign_in(Some(0), "Logged in using ChatGPT").signed_in);
        assert!(
            parse_codex_sign_in(Some(0), "Logged in using an API key")
                .problem
                .is_some()
        );
        let usage = parse_codex_usage(&json!({ "rateLimits": {
            "primary": { "usedPercent": 30, "windowDurationMins": 300, "resetsAt": 1_900_000_000 },
            "secondary": { "usedPercent": 5, "windowDurationMins": 10080 },
            "planType": "plus", "rateLimitReachedType": null
        } }))
        .unwrap();
        assert_eq!(usage.windows[0].label, "5-hour limit");
        assert_eq!(usage.windows[1].label, "Weekly limit");
        assert_eq!(usage.plan.as_deref(), Some("plus"));
        assert!(!usage.limit_reached);
        let models = parse_codex_models(&json!({ "data": [
            { "id": "gpt-6.3-astra", "displayName": "GPT 6.3", "isDefault": true, "supportedReasoningEfforts": [{ "reasoningEffort": "high" }, { "reasoningEffort": "bad;value" }] },
            { "id": "internal", "hidden": true },
            { "id": "bad id; rm" }
        ] }))
        .unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].efforts, vec!["high".to_string()]);
    }

    #[test]
    fn antigravity_parsers() {
        let sign_in = parse_antigravity_sign_in(Some(0), "Signed in as me@example.com (Google)");
        assert_eq!(sign_in.account.as_deref(), Some("me@example.com"));
        let usage = parse_antigravity_usage(
            &json!({ "status": "SUCCESS", "num_turns": 0, "command": { "data": { "groups": [
                { "name": "Gemini", "buckets": [{ "id": "daily", "remaining_fraction": 0.25, "reset_time": "2026-12-19T00:00:00Z" }, { "id": "w", "window": "weekly", "remaining_fraction": 1.0 }] }
            ] } } })
            .to_string(),
        )
        .unwrap();
        assert_eq!(usage.windows[0].used_percent, 75.0);
        assert_eq!(usage.windows[1].label, "Weekly limit");
        let models =
            parse_antigravity_models("gemini-3-pro\tGemini 3 Pro\nnot a model line\nbad id\tx\n");
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].name, "Gemini 3 Pro");
    }
}
