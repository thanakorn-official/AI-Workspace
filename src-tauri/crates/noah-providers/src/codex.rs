//! Codex (`codex exec`), signed in with the user's ChatGPT account.
//!
//! Flags checked against `codex exec --help` and `codex features list` of codex-cli 0.179.0:
//! `--sandbox` (read-only, workspace-write), `--ignore-user-config`, `--output-schema`, `--json`,
//! `--disable <feature>` for shell_tool, unified_exec, apps, code_mode_host, browser_use,
//! computer_use and image_generation.

use std::path::Path;

use noah_core::agents::ProviderId;
use serde_json::Value;

use crate::adapter::{
    Adapter, CommandRecord, Invocation, ProviderError, ProviderEvent, StepKind, StepRecord,
    StreamParser, TokenUse, valid_session, write_schema,
};

pub struct Codex;

/// Features that reach outside the project or the plain tool set; off for every call.
const ALWAYS_OFF: [&str; 6] = [
    "apps",
    "code_mode_host",
    "browser_use",
    "computer_use",
    "image_generation",
    "in_app_browser",
];
/// Command tools; off unless the user allowed commands for the run.
const SHELL_FEATURES: [&str; 2] = ["shell_tool", "unified_exec"];

pub fn sandbox_args(invocation: &Invocation) -> Vec<String> {
    let mut args: Vec<String> = vec!["--ignore-user-config".into()];
    let sandbox = if invocation.kind.edits_files() {
        "workspace-write"
    } else {
        "read-only"
    };
    args.extend(["--sandbox".into(), sandbox.into()]);
    let mut off: Vec<&str> = ALWAYS_OFF.to_vec();
    if !invocation.shell() {
        off.extend(SHELL_FEATURES);
    }
    for feature in off {
        args.extend(["--disable".into(), feature.into()]);
    }
    args.extend(["--config".into(), "mcp_servers={}".into()]);
    if invocation.kind.edits_files() {
        // Nobody can answer an approval prompt in a background run.
        args.extend(["--config".into(), "approval_policy=\"never\"".into()]);
    }
    if invocation.shell() {
        // Commands such as package installs need the network.
        args.extend([
            "--config".into(),
            "sandbox_workspace_write.network_access=true".into(),
        ]);
    }
    args
}

impl Adapter for Codex {
    fn provider(&self) -> ProviderId {
        ProviderId::CodexCli
    }

    fn args(&self, invocation: &Invocation, scratch: &Path) -> Result<Vec<String>, ProviderError> {
        let schema = write_schema(invocation.kind, scratch)?;
        let mut args: Vec<String> = vec![
            "exec".into(),
            "--cd".into(),
            invocation.workdir.display().to_string(),
            "--json".into(),
            "--output-schema".into(),
            schema.display().to_string(),
        ];
        args.extend(sandbox_args(invocation));
        if let Some(model) = &invocation.model {
            args.extend(["--model".into(), model.clone()]);
        }
        if let Some(effort) = &invocation.effort {
            // `effort` is one of a fixed list (checked in `invoke`), so it cannot break the TOML value.
            args.extend([
                "--config".into(),
                format!("model_reasoning_effort=\"{effort}\""),
            ]);
        }
        // "-" reads the prompt from stdin.
        match &invocation.resume {
            Some(session) => args.extend(["resume".into(), session.clone(), "-".into()]),
            None => args.push("-".into()),
        }
        Ok(args)
    }

    fn stdin(&self, invocation: &Invocation) -> String {
        invocation.prompt.clone()
    }

    fn parser(&self) -> Box<dyn StreamParser> {
        Box::new(CodexParser::default())
    }
}

#[derive(Default)]
struct CodexParser {
    session: Option<String>,
    last_message: Option<String>,
    errors: Vec<String>,
}

impl StreamParser for CodexParser {
    fn line(&mut self, line: &str, emit: &mut dyn FnMut(ProviderEvent)) {
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            return;
        };
        match event["type"].as_str() {
            Some("thread.started") => {
                if let Some(id) = event["thread_id"].as_str()
                    && valid_session(id)
                {
                    self.session = Some(id.to_string());
                    emit(ProviderEvent::Session { id: id.to_string() });
                }
            }
            Some("item.started") if event["item"]["type"] == "command_execution" => {
                emit(ProviderEvent::Working {
                    tool: "Shell".into(),
                    subject: crate::adapter::clip(
                        event["item"]["command"].as_str().unwrap_or(""),
                        500,
                    ),
                });
            }
            Some("item.completed") => {
                let item = &event["item"];
                match item["type"].as_str() {
                    Some("agent_message") => {
                        if let Some(text) = item["text"].as_str() {
                            self.last_message = Some(text.to_string());
                            // The last message is the answer, as JSON; the others are its words.
                            if !text.trim().is_empty() && !text.trim_start().starts_with('{') {
                                emit(ProviderEvent::Step {
                                    record: StepRecord::new(StepKind::Note, "", text.trim()),
                                });
                            }
                            if !text.is_empty() && text.len() <= 64_000 {
                                emit(ProviderEvent::Text {
                                    text: text.to_string(),
                                });
                            }
                        }
                    }
                    Some("command_execution") => {
                        if let Some(record) = command_record(item) {
                            emit(ProviderEvent::Command { record });
                        }
                    }
                    // Codex names the files it changed, not what changed in them.
                    Some("file_change") => {
                        for change in item["changes"].as_array().into_iter().flatten().take(200) {
                            let Some(path) = change["path"].as_str() else {
                                continue;
                            };
                            let tool = match change["kind"].as_str() {
                                Some("add") => "Add",
                                Some("delete") => "Delete",
                                _ => "Update",
                            };
                            let mut record = StepRecord::new(StepKind::Write, tool, path);
                            record.failed = item["status"] != "completed";
                            emit(ProviderEvent::Step { record });
                        }
                    }
                    _ => {}
                }
            }
            Some("turn.completed") => {
                let names = [
                    "input_tokens",
                    "",
                    "cached_input_tokens",
                    "output_tokens",
                    "reasoning_output_tokens",
                ];
                if let Some(ProviderEvent::Tokens { mut tokens }) =
                    TokenUse::event(&event["usage"], names)
                {
                    // Codex counts what came from the cache as input too.
                    tokens.input = tokens.input.saturating_sub(tokens.cache_read);
                    emit(ProviderEvent::Tokens { tokens });
                }
            }
            Some("error") | Some("turn.failed") => {
                let message = event["message"]
                    .as_str()
                    .or(event["error"]["message"].as_str())
                    .unwrap_or("error");
                self.errors.push(crate::adapter::clip(message, 500));
            }
            _ => {}
        }
    }

    fn finish(&mut self) -> Result<(Value, Option<String>), String> {
        let text = self
            .last_message
            .take()
            .ok_or("the CLI finished without a final answer")?;
        let value =
            serde_json::from_str(&text).map_err(|_| "the final answer was not JSON".to_string())?;
        Ok((value, self.session.clone()))
    }

    fn error_text(&self) -> String {
        self.errors.join(" ")
    }
}

fn command_record(item: &Value) -> Option<CommandRecord> {
    let command = item["command"].as_str()?;
    let exit_code = item["exit_code"]
        .as_i64()
        .and_then(|code| i32::try_from(code).ok());
    let failed = item["status"] == "failed" || exit_code.is_some_and(|code| code != 0);
    Some(CommandRecord::new(
        command,
        failed,
        exit_code,
        item["aggregated_output"].as_str().unwrap_or(""),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use noah_core::results::InvocationKind;
    use serde_json::json;
    use std::time::Duration;

    fn invocation(kind: InvocationKind, allow_shell: bool) -> Invocation {
        Invocation {
            kind,
            agent_id: "a".into(),
            model: Some("gpt-6.3-astra".into()),
            effort: Some("high".into()),
            workdir: "C:/p".into(),
            prompt: String::new(),
            allow_shell,
            resume: None,
            timeout: Duration::from_secs(60),
            idle_timeout: None,
        }
    }

    #[test]
    fn sandbox_follows_the_kind_and_the_shell_option() {
        let read = sandbox_args(&invocation(InvocationKind::Review, true)).join(" ");
        assert!(read.contains("--sandbox read-only"), "{read}");
        assert!(read.contains("--disable shell_tool") && read.contains("--disable unified_exec"));
        let edit = sandbox_args(&invocation(InvocationKind::Execute, false)).join(" ");
        assert!(
            edit.contains("--sandbox workspace-write") && edit.contains("--disable shell_tool"),
            "{edit}"
        );
        assert!(!edit.contains("network_access"));
        let shell = sandbox_args(&invocation(InvocationKind::Execute, true)).join(" ");
        assert!(
            !shell.contains("shell_tool") && shell.contains("network_access=true"),
            "{shell}"
        );
        for args in [read, edit, shell] {
            assert!(!args.contains("danger"));
            assert!(args.contains("--ignore-user-config"));
        }
    }

    #[test]
    fn resumes_through_the_subcommand() {
        let scratch = tempfile::tempdir().unwrap();
        let mut call = invocation(InvocationKind::Chat, false);
        call.resume = Some("th-1".into());
        let args = Codex.args(&call, scratch.path()).unwrap();
        assert_eq!(&args[args.len() - 3..], ["resume", "th-1", "-"]);
        assert!(args.join(" ").contains("model_reasoning_effort=\"high\""));
        assert!(scratch.path().join("output-schema.json").is_file());
    }

    #[test]
    fn reads_a_stream() {
        let mut parser = CodexParser::default();
        let mut events = Vec::new();
        for line in [
            json!({ "type": "thread.started", "thread_id": "th-9" }),
            json!({ "type": "item.completed", "item": { "type": "command_execution", "command": "cargo test", "exit_code": 101, "aggregated_output": "failed" } }),
            json!({ "type": "item.completed", "item": { "type": "agent_message", "text": "{\"summary\":\"ok\"}" } }),
        ] {
            parser.line(&line.to_string(), &mut |event| events.push(event));
        }
        assert_eq!(events[0], ProviderEvent::Session { id: "th-9".into() });
        let ProviderEvent::Command { record } = &events[1] else {
            panic!()
        };
        assert!(record.failed);
        assert_eq!(record.exit_code, Some(101));
        assert_eq!(parser.finish().unwrap().0, json!({ "summary": "ok" }));
    }

    #[test]
    fn reports_the_tokens_of_a_call_without_counting_any_twice() {
        let mut found = Vec::new();
        let line = json!({ "type": "turn.completed", "usage": { "input_tokens": 100, "cached_input_tokens": 60, "output_tokens": 9, "reasoning_output_tokens": 5 } });
        CodexParser::default().line(&line.to_string(), &mut |event| {
            if let ProviderEvent::Tokens { tokens } = event {
                found.push(tokens);
            }
        });
        let want = TokenUse {
            input: 40,
            cache_write: 0,
            cache_read: 60,
            output: 9,
            thinking: 5,
        };
        assert_eq!(found, [want]);
    }
}
