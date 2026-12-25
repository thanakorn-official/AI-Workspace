//! Claude Code (`claude`), signed in with the user's Claude account.
//!
//! Flags checked against `claude --help` of Claude Code 2.1.351:
//! - `--restricted` keeps the file tools inside the working folder, removes command tools unless
//!   `--tools` names them, and ignores user and project settings.
//! - `--safe-mode` turns off CLAUDE.md, hooks, plugins, MCP servers and custom agents.
//! - `--permission-prompts none` denies anything that would ask a question, since nobody can answer.

use std::collections::HashMap;
use std::path::Path;

use noah_core::agents::ProviderId;
use serde_json::Value;

use crate::adapter::{
    Adapter, CommandRecord, Invocation, LimitStatus, ProviderError, ProviderEvent, RateLimit,
    StepKind, StepRecord, StreamParser, TokenUse, clip, holds_secrets, valid_session,
};

pub struct Claude;

const READ_TOOLS: &str = "Read,Glob,Grep";
const EDIT_TOOLS: &str = "Read,Glob,Grep,Edit,Write";
const SHELL_TOOLS: &str = "Bash,PowerShell";

/// Permission flags. Planning, review and chat only read; execution edits files directly, and runs
/// commands only when the user turned that on for the run.
pub fn permission_args(invocation: &Invocation) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "--restricted".into(),
        "--safe-mode".into(),
        "--permission-prompts".into(),
        "none".into(),
    ];
    if !invocation.kind.edits_files() {
        args.extend(["--permission-mode", "plan", "--tools", READ_TOOLS].map(String::from));
    } else if invocation.shell() {
        args.extend([
            "--permission-mode".into(),
            "acceptEdits".into(),
            "--tools".into(),
            format!("{EDIT_TOOLS},{SHELL_TOOLS}"),
            "--allowedTools".into(),
            SHELL_TOOLS.into(),
        ]);
    } else {
        args.extend(["--permission-mode", "acceptEdits", "--tools", EDIT_TOOLS].map(String::from));
    }
    args
}

impl Adapter for Claude {
    fn provider(&self) -> ProviderId {
        ProviderId::ClaudeCode
    }

    fn args(&self, invocation: &Invocation, _scratch: &Path) -> Result<Vec<String>, ProviderError> {
        // The prompt goes through stdin: project data can exceed the Windows command-line limit.
        let mut args: Vec<String> = [
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
        ]
        .map(String::from)
        .to_vec();
        args.extend(permission_args(invocation));
        args.push("--json-schema".into());
        args.push(noah_core::results::output_schema(invocation.kind).to_string());
        if let Some(model) = &invocation.model {
            args.extend(["--model".into(), model.clone()]);
        }
        if let Some(effort) = &invocation.effort {
            args.extend(["--effort".into(), effort.clone()]);
        }
        if let Some(session) = &invocation.resume {
            args.extend(["--resume".into(), session.clone()]);
        }
        Ok(args)
    }

    fn stdin(&self, invocation: &Invocation) -> String {
        invocation.prompt.clone()
    }

    fn parser(&self) -> Box<dyn StreamParser> {
        Box::new(ClaudeParser::default())
    }
}

#[derive(Default)]
struct ClaudeParser {
    session: Option<String>,
    result_text: Option<String>,
    structured: Option<Value>,
    errors: Vec<String>,
    /// Tool calls waiting for their result, by tool-use id.
    pending: HashMap<String, Pending>,
    /// The content block that carries the answer. With --json-schema the answer is written as the
    /// input of a `StructuredOutput` tool call, so it streams as JSON pieces, not as text.
    answer_block: Option<u64>,
}

enum Pending {
    Command { command: String, about: String },
    Step(StepRecord),
}

impl StreamParser for ClaudeParser {
    fn line(&mut self, line: &str, emit: &mut dyn FnMut(ProviderEvent)) {
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            return;
        };
        if let Some(id) = event["session_id"].as_str()
            && valid_session(id)
            && self.session.as_deref() != Some(id)
        {
            self.session = Some(id.to_string());
            emit(ProviderEvent::Session { id: id.to_string() });
        }
        match event["type"].as_str() {
            Some("stream_event") => {
                let inner = &event["event"];
                match inner["type"].as_str() {
                    Some("message_start") => self.answer_block = None,
                    Some("content_block_start")
                        if inner["content_block"]["type"] == "tool_use"
                            && inner["content_block"]["name"] == "StructuredOutput" =>
                    {
                        self.answer_block = inner["index"].as_u64();
                    }
                    _ => {}
                }
                let delta = &inner["delta"];
                let piece = if delta["type"] == "input_json_delta" {
                    // Only the answer's pieces: other tools' inputs are not the agent's words.
                    delta["partial_json"].as_str().filter(|_| {
                        inner["index"].as_u64().is_some()
                            && inner["index"].as_u64() == self.answer_block
                    })
                } else {
                    delta["text"].as_str()
                };
                if let Some(text) = piece
                    && !text.is_empty()
                    && text.len() <= 16_000
                {
                    emit(ProviderEvent::Text {
                        text: text.to_string(),
                    });
                }
            }
            Some("rate_limit_event") => {
                if let Some(limit) = parse_rate_limit(&event["rate_limit_info"]) {
                    emit(ProviderEvent::RateLimit { limit });
                }
            }
            Some("assistant") => self.track_steps(&event, true, emit),
            Some("user") => self.track_steps(&event, false, emit),
            Some("result") => {
                let names = [
                    "input_tokens",
                    "cache_creation_input_tokens",
                    "cache_read_input_tokens",
                    "output_tokens",
                    "",
                ];
                if let Some(tokens) = TokenUse::event(&event["usage"], names) {
                    emit(tokens);
                }
                if event["is_error"].as_bool() == Some(true) {
                    let text = event["result"].as_str().unwrap_or("error");
                    self.errors.push(crate::adapter::clip(text, 500));
                }
                if let Some(text) = event["result"].as_str() {
                    self.result_text = Some(text.to_string());
                }
                if !event["structured_output"].is_null() {
                    self.structured = Some(event["structured_output"].clone());
                }
            }
            _ => {}
        }
    }

    fn finish(&mut self) -> Result<(Value, Option<String>), String> {
        let value = match (self.structured.take(), self.result_text.take()) {
            (Some(Value::String(text)), _) | (None, Some(text)) => serde_json::from_str(&text)
                .map_err(|_| "the final answer was not JSON".to_string())?,
            (Some(value), _) => value,
            (None, None) => return Err("the CLI finished without a final answer".into()),
        };
        Ok((value, self.session.clone()))
    }

    fn error_text(&self) -> String {
        self.errors.join(" ")
    }
}

impl ClaudeParser {
    fn track_steps(&mut self, event: &Value, assistant: bool, emit: &mut dyn FnMut(ProviderEvent)) {
        let Some(blocks) = event["message"]["content"].as_array() else {
            return;
        };
        for block in blocks {
            match block["type"].as_str() {
                // Its words between steps. The answer itself is JSON and comes with the result.
                Some("text") if assistant => {
                    let text = block["text"].as_str().unwrap_or("").trim();
                    if !text.is_empty() && !text.starts_with('{') {
                        emit(ProviderEvent::Step {
                            record: StepRecord::new(StepKind::Note, "", text),
                        });
                    }
                }
                Some("tool_use") if assistant => {
                    let (Some(id), Some(name)) = (block["id"].as_str(), block["name"].as_str())
                    else {
                        continue;
                    };
                    if name == "StructuredOutput" || self.pending.len() >= 200 {
                        continue;
                    }
                    let (subject, pending) = begun(name, &block["input"]);
                    emit(ProviderEvent::Working {
                        tool: clip(name, 60),
                        subject,
                    });
                    self.pending.insert(id.to_string(), pending);
                }
                Some("tool_result") if !assistant => {
                    let Some(pending) = block["tool_use_id"]
                        .as_str()
                        .and_then(|id| self.pending.remove(id))
                    else {
                        continue;
                    };
                    let output = match &block["content"] {
                        Value::String(text) => text.clone(),
                        Value::Array(parts) => parts
                            .iter()
                            .filter_map(|part| part["text"].as_str())
                            .collect::<Vec<_>>()
                            .join("\n"),
                        _ => String::new(),
                    };
                    let failed = block["is_error"].as_bool() == Some(true);
                    emit(finished(pending, failed, &output));
                }
                _ => {}
            }
        }
    }
}

/// A tool call as it starts: what it works on, and what to report once its result is in.
fn begun(name: &str, input: &Value) -> (String, Pending) {
    let text = |key: &str| input[key].as_str().unwrap_or("");
    if matches!(name, "Bash" | "PowerShell") {
        let command = text("command").to_string();
        let about = clip(text("description"), 300);
        let subject = clip(if about.is_empty() { &command } else { &about }, 500);
        return (subject, Pending::Command { command, about });
    }
    let (kind, subject) = match name {
        "Read" => (StepKind::Read, text("file_path")),
        "Grep" | "Glob" => (StepKind::Search, text("pattern")),
        "Edit" | "Write" => (StepKind::Write, text("file_path")),
        _ => (StepKind::Other, ""),
    };
    let mut record = StepRecord::new(kind, name, subject);
    if kind == StepKind::Write && !holds_secrets(subject) {
        let marked = |sign: char, text: &str| -> Vec<String> {
            text.lines().map(|line| format!("{sign}{line}")).collect()
        };
        let mut change = marked('-', text("old_string"));
        change.extend(marked('+', text("new_string")));
        change.extend(marked('+', text("content")));
        record.output = clip(&change.join("\n"), 3_000);
    }
    (record.subject.clone(), Pending::Step(record))
}

fn finished(pending: Pending, failed: bool, output: &str) -> ProviderEvent {
    match pending {
        Pending::Command { command, about } => ProviderEvent::Command {
            record: CommandRecord {
                about,
                ..CommandRecord::new(&command, failed, None, output)
            },
        },
        Pending::Step(mut record) => {
            record.failed = failed;
            if failed {
                record.output = clip(output, 500);
            } else if matches!(record.kind, StepKind::Read | StepKind::Search) {
                let none =
                    output.starts_with("No matches found") || output.starts_with("No files found");
                record.lines = Some(if none {
                    0
                } else {
                    output.lines().count() as u32
                });
            }
            ProviderEvent::Step { record }
        }
    }
}

/// The `rate_limit_info` Claude Code reports in its stream. Unknown fields are ignored.
pub fn parse_rate_limit(info: &Value) -> Option<RateLimit> {
    let status = match info["status"].as_str()? {
        "allowed" => LimitStatus::Ok,
        "rejected" => LimitStatus::Limited,
        _ => LimitStatus::Warning,
    };
    let resets_at = info["resetsAt"]
        .as_f64()
        .filter(|value| *value > 0.0)
        .map(|value| {
            // Seconds, or milliseconds in some versions.
            if value > 1e12 {
                (value / 1000.0) as i64
            } else {
                value as i64
            }
        });
    let used_percent = info["utilization"]
        .as_f64()
        .filter(|value| (0.0..=100.0).contains(value))
        .map(|value| if value <= 1.0 { value * 100.0 } else { value });
    let kind = info["rateLimitType"].as_str().unwrap_or("unified");
    Some(RateLimit {
        status,
        kind: crate::adapter::clip(kind, 80),
        used_percent,
        resets_at,
    })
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
            model: None,
            effort: None,
            workdir: ".".into(),
            prompt: String::new(),
            allow_shell,
            resume: None,
            timeout: Duration::from_secs(60),
            idle_timeout: None,
        }
    }

    fn joined(kind: InvocationKind, shell: bool) -> String {
        permission_args(&invocation(kind, shell)).join(" ")
    }

    #[test]
    fn permissions_follow_the_kind_and_the_shell_option() {
        for kind in [
            InvocationKind::Plan,
            InvocationKind::Review,
            InvocationKind::Chat,
        ] {
            let args = joined(kind, true);
            assert!(
                args.contains("--permission-mode plan --tools Read,Glob,Grep"),
                "{args}"
            );
            assert!(!args.contains("Bash"));
        }
        let edit = joined(InvocationKind::Execute, false);
        assert!(
            edit.contains("acceptEdits --tools Read,Glob,Grep,Edit,Write"),
            "{edit}"
        );
        assert!(!edit.contains("Bash"));
        let shell = joined(InvocationKind::Execute, true);
        assert!(
            shell.contains("Edit,Write,Bash,PowerShell --allowedTools Bash,PowerShell"),
            "{shell}"
        );
        for args in [edit, shell] {
            assert!(args.starts_with("--restricted --safe-mode --permission-prompts none"));
            assert!(!args.contains("bypassPermissions") && !args.contains("dangerously"));
        }
    }

    #[test]
    fn reads_a_stream() {
        let mut parser = ClaudeParser::default();
        let mut events = Vec::new();
        let lines = [
            json!({ "type": "system", "session_id": "s-1" }),
            json!({ "type": "stream_event", "event": { "delta": { "text": "Hel" } } }),
            json!({ "type": "rate_limit_event", "rate_limit_info": { "status": "allowed_warning", "resetsAt": 1_900_000_000, "utilization": 0.8 } }),
            json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": "t1", "name": "Bash", "input": { "command": "npm test" } }] } }),
            json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "t1", "content": "ok", "is_error": false }] } }),
            json!({ "type": "result", "session_id": "s-1", "result": "", "structured_output": { "summary": "done" } }),
        ];
        for line in lines {
            parser.line(&line.to_string(), &mut |event| events.push(event));
        }
        assert_eq!(events[0], ProviderEvent::Session { id: "s-1".into() });
        assert_eq!(events[1], ProviderEvent::Text { text: "Hel".into() });
        let ProviderEvent::RateLimit { limit } = &events[2] else {
            panic!()
        };
        assert_eq!(limit.status, LimitStatus::Warning);
        assert_eq!(limit.used_percent.map(|value| value.round()), Some(80.0));
        assert_eq!(limit.resets_at, Some(1_900_000_000));
        assert!(matches!(&events[3], ProviderEvent::Working { tool, .. } if tool == "Bash"));
        let ProviderEvent::Command { record } = &events[4] else {
            panic!()
        };
        assert_eq!(
            (record.command.as_str(), record.failed),
            ("npm test", false)
        );
        let (value, session) = parser.finish().unwrap();
        assert_eq!(value, json!({ "summary": "done" }));
        assert_eq!(session.as_deref(), Some("s-1"));
    }

    /// The shape Claude Code 2.1 streams with --json-schema (recorded from a real call): the answer
    /// is the input of a StructuredOutput tool call.
    #[test]
    fn streams_the_structured_answer_but_not_other_tool_inputs() {
        let mut parser = ClaudeParser::default();
        let mut events = Vec::new();
        let stream = |event: Value| json!({ "type": "stream_event", "event": event });
        let lines = [
            stream(json!({ "type": "message_start" })),
            stream(
                json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "thinking" } }),
            ),
            stream(
                json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "thinking_delta", "thinking": "hmm" } }),
            ),
            stream(
                json!({ "type": "content_block_start", "index": 1, "content_block": { "type": "tool_use", "name": "Read" } }),
            ),
            stream(
                json!({ "type": "content_block_delta", "index": 1, "delta": { "type": "input_json_delta", "partial_json": "{\"file_path\": \"a\"}" } }),
            ),
            stream(json!({ "type": "message_start" })),
            stream(
                json!({ "type": "content_block_start", "index": 1, "content_block": { "type": "tool_use", "name": "StructuredOutput" } }),
            ),
            stream(
                json!({ "type": "content_block_delta", "index": 1, "delta": { "type": "input_json_delta", "partial_json": "" } }),
            ),
            stream(
                json!({ "type": "content_block_delta", "index": 1, "delta": { "type": "input_json_delta", "partial_json": "{\"reply\": \"Hello," } }),
            ),
            stream(
                json!({ "type": "content_block_delta", "index": 1, "delta": { "type": "input_json_delta", "partial_json": " lemons\"}" } }),
            ),
        ];
        for line in lines {
            parser.line(&line.to_string(), &mut |event| events.push(event));
        }
        assert_eq!(
            events,
            vec![
                ProviderEvent::Text {
                    text: "{\"reply\": \"Hello,".into()
                },
                ProviderEvent::Text {
                    text: " lemons\"}".into()
                },
            ]
        );
    }

    /// What the agent did, step by step: its own words, the files it read and changed, searches and
    /// commands. Read files' contents are never kept.
    #[test]
    fn reports_each_step_without_the_contents_of_read_files() {
        let mut parser = ClaudeParser::default();
        let mut events = Vec::new();
        let used = |id: &str, name: &str, input: Value| json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": id, "name": name, "input": input }] } });
        let result = |id: &str, content: &str, failed: bool| json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "content": content, "is_error": failed }] } });
        let lines = [
            json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "I will read the page first." }] } }),
            used("r", "Read", json!({ "file_path": "C:/p/site/index.html" })),
            result("r", "     1\t<h1>SECRET</h1>\n     2\tend", false),
            used("g", "Grep", json!({ "pattern": "footer", "path": "site" })),
            result("g", "No matches found", false),
            used(
                "e",
                "Edit",
                json!({ "file_path": "C:/p/site/index.html", "old_string": "one", "new_string": "two\nthree" }),
            ),
            result("e", "The file has been updated", false),
            used(
                "w",
                "Write",
                json!({ "file_path": "C:/p/.env", "content": "KEY=SECRET" }),
            ),
            result("w", "ok", false),
            used("x", "Read", json!({ "file_path": "C:/p/none.txt" })),
            result("x", "File does not exist.", true),
            used(
                "b",
                "Bash",
                json!({ "command": "npm test", "description": "Run the tests" }),
            ),
            result("b", "1 passed", false),
            used("s", "StructuredOutput", json!({ "summary": "done" })),
            json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "{\"summary\":\"done\"}" }] } }),
        ];
        for line in lines {
            parser.line(&line.to_string(), &mut |event| events.push(event));
        }
        assert!(!format!("{events:?}").contains("SECRET"));
        let began = events
            .iter()
            .filter(|event| matches!(event, ProviderEvent::Working { .. }))
            .count();
        assert_eq!(began, 6, "each tool says when it begins");
        let steps: Vec<_> = events
            .iter()
            .filter_map(|event| match event {
                ProviderEvent::Step { record } => Some((
                    record.kind,
                    record.tool.as_str(),
                    record.subject.as_str(),
                    record.output.as_str(),
                    record.lines,
                    record.failed,
                )),
                _ => None,
            })
            .collect();
        use StepKind::*;
        let page = "C:/p/site/index.html";
        assert_eq!(
            steps,
            [
                (Note, "", "I will read the page first.", "", None, false),
                (Read, "Read", page, "", Some(2), false),
                (Search, "Grep", "footer", "", Some(0), false),
                (Write, "Edit", page, "-one\n+two\n+three", None, false),
                (Write, "Write", "C:/p/.env", "", None, false),
                (
                    Read,
                    "Read",
                    "C:/p/none.txt",
                    "File does not exist.",
                    None,
                    true
                ),
            ]
        );
        let command = events.iter().find_map(|event| match event {
            ProviderEvent::Command { record } => Some(record),
            _ => None,
        });
        let command = command.unwrap();
        assert_eq!(
            (
                command.command.as_str(),
                command.about.as_str(),
                command.output.as_str()
            ),
            ("npm test", "Run the tests", "1 passed")
        );
    }

    #[test]
    fn falls_back_to_result_text_and_rejects_missing_answers() {
        let mut parser = ClaudeParser::default();
        parser.line(
            &json!({ "type": "result", "result": "{\"reply\":\"hi\",\"suggestedTask\":null}" })
                .to_string(),
            &mut |_| {},
        );
        assert_eq!(parser.finish().unwrap().0["reply"], "hi");
        assert!(ClaudeParser::default().finish().is_err());
    }

    #[test]
    fn reports_the_tokens_of_a_call_without_counting_any_twice() {
        let mut found = Vec::new();
        let line = json!({ "type": "result", "result": "", "usage": { "input_tokens": 4, "cache_creation_input_tokens": 30, "cache_read_input_tokens": 200, "output_tokens": 7, "service_tier": "standard" } });
        ClaudeParser::default().line(&line.to_string(), &mut |event| {
            if let ProviderEvent::Tokens { tokens } = event {
                found.push(tokens);
            }
        });
        let want = TokenUse {
            input: 4,
            cache_write: 30,
            cache_read: 200,
            output: 7,
            thinking: 0,
        };
        assert_eq!(found, [want]);
    }
}
