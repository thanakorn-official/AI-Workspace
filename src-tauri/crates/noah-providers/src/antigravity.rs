//! Antigravity (`agy`), signed in with the user's Google account.
//!
//! Flags checked against `agy --help` of agy 1.6.0: `--mode accept-edits`, `--settings` (a JSON
//! object of settings.json keys for this session only), `--json-schema <file>`, `--input-format
//! stream-json`, `--output-format stream-json`, `--disable-slash-commands`, `--sandbox`, `--effort`.
//! Permission rules use deny lists; a deny rule wins over the mode and over the user's own rules.

use std::path::Path;

use noah_core::agents::ProviderId;
use serde_json::{Value, json};

use crate::adapter::{
    Adapter, Invocation, ProviderError, ProviderEvent, StreamParser, TokenUse, write_schema,
};

pub struct Antigravity;

/// Never allowed: tools that reach outside the project folder or the network.
const ALWAYS_DENIED: [&str; 4] = ["unsandboxed(*)", "mcp(*)", "read_url(*)", "execute_url(*)"];

pub fn settings(invocation: &Invocation) -> Value {
    let mut deny: Vec<&str> = ALWAYS_DENIED.to_vec();
    if !invocation.kind.edits_files() {
        deny.push("write_file(*)");
    }
    if !invocation.shell() {
        deny.push("command(*)");
    }
    let mut permissions = json!({ "deny": deny });
    if invocation.shell() {
        permissions["allow"] = json!(["command(*)"]);
    }
    json!({ "permissions": permissions })
}

impl Adapter for Antigravity {
    fn provider(&self) -> ProviderId {
        ProviderId::Antigravity
    }

    fn args(&self, invocation: &Invocation, scratch: &Path) -> Result<Vec<String>, ProviderError> {
        let schema = write_schema(invocation.kind, scratch)?;
        let mut args: Vec<String> = vec![
            "--input-format".into(),
            "stream-json".into(),
            "--output-format".into(),
            "stream-json".into(),
            "--json-schema".into(),
            schema.display().to_string(),
            "--disable-slash-commands".into(),
            "--mode".into(),
            "accept-edits".into(),
            "--settings".into(),
            settings(invocation).to_string(),
        ];
        if invocation.shell() {
            // Commands run with agy's terminal restrictions.
            args.push("--sandbox".into());
        }
        if let Some(model) = &invocation.model {
            args.extend(["--model".into(), model.clone()]);
        }
        if let Some(effort) = &invocation.effort {
            args.extend(["--effort".into(), effort.clone()]);
        }
        if let Some(conversation) = &invocation.resume {
            // `--conversation <id>` is listed in `agy --help`; not yet exercised against a live account.
            args.extend(["--conversation".into(), conversation.clone()]);
        }
        Ok(args)
    }

    fn stdin(&self, invocation: &Invocation) -> String {
        format!(
            "{}\n",
            json!({ "event": "user", "message": { "content": invocation.prompt } })
        )
    }

    fn parser(&self) -> Box<dyn StreamParser> {
        Box::new(AntigravityParser::default())
    }
}

#[derive(Default)]
struct AntigravityParser {
    result: Option<Value>,
    conversation: Option<String>,
    errors: Vec<String>,
}

impl StreamParser for AntigravityParser {
    fn line(&mut self, line: &str, emit: &mut dyn FnMut(ProviderEvent)) {
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            return;
        };
        if event["event"] == "result" {
            let status = event["result"]["status"].as_str().unwrap_or("");
            if status != "SUCCESS" {
                let message = event["result"]["error"].as_str().unwrap_or(status);
                self.errors.push(crate::adapter::clip(message, 500));
            }
            if let Some(id) = event["result"]["conversation_id"].as_str()
                && crate::adapter::valid_session(id)
            {
                self.conversation = Some(id.to_string());
                emit(ProviderEvent::Session { id: id.to_string() });
            }
            let names = [
                "input_tokens",
                "",
                "cache_read_tokens",
                "output_tokens",
                "thinking_tokens",
            ];
            if let Some(tokens) = TokenUse::event(&event["result"]["usage"], names) {
                emit(tokens);
            }
            self.result = Some(event["result"].clone());
        }
        let update = &event["step_update"];
        if update["step_type"] == "agent_response"
            && let Some(text) = update["text_delta"].as_str()
            && text.len() <= 16_000
        {
            emit(ProviderEvent::Text {
                text: text.to_string(),
            });
        }
    }

    fn finish(&mut self) -> Result<(Value, Option<String>), String> {
        let result = self
            .result
            .take()
            .ok_or("the CLI finished without a result")?;
        if result["status"] != "SUCCESS" {
            return Err(format!(
                "the CLI reported status {}",
                crate::adapter::clip(result["status"].as_str().unwrap_or("unknown"), 40)
            ));
        }
        let value = match result.get("structured_output") {
            Some(Value::String(text)) => serde_json::from_str(text)
                .map_err(|_| "the final answer was not JSON".to_string())?,
            Some(value) if !value.is_null() => value.clone(),
            _ => return Err("the CLI returned no structured answer".into()),
        };
        Ok((unwrap_nested(value), self.conversation.clone()))
    }

    fn error_text(&self) -> String {
        self.errors.join(" ")
    }
}

/// agy 1.6.0 sometimes fits the model's whole JSON answer, as text, into one field of the
/// structured output: `{"summary": "{\"summary\": \"ready\"}"}`. When a string field holds an
/// object with exactly the same fields as the outer one, the inner object is the real answer.
pub fn unwrap_nested(value: Value) -> Value {
    let Some(outer) = value.as_object() else {
        return value;
    };
    let mut outer_keys: Vec<&String> = outer.keys().collect();
    outer_keys.sort();
    for field in outer.values() {
        let Some(text) = field.as_str() else { continue };
        let Ok(Value::Object(inner)) = serde_json::from_str::<Value>(text.trim()) else {
            continue;
        };
        let mut inner_keys: Vec<&String> = inner.keys().collect();
        inner_keys.sort();
        if inner_keys == outer_keys {
            return Value::Object(inner);
        }
    }
    value
}

#[cfg(test)]
mod tests {
    use super::*;
    use noah_core::results::InvocationKind;
    use std::time::Duration;

    fn invocation(kind: InvocationKind, allow_shell: bool) -> Invocation {
        Invocation {
            kind,
            agent_id: "a".into(),
            model: None,
            effort: None,
            workdir: ".".into(),
            prompt: "hi \"there\"".into(),
            allow_shell,
            resume: None,
            timeout: Duration::from_secs(60),
            idle_timeout: None,
        }
    }

    fn denied(kind: InvocationKind, shell: bool) -> Vec<String> {
        settings(&invocation(kind, shell))["permissions"]["deny"]
            .as_array()
            .unwrap()
            .iter()
            .map(|rule| rule.as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn permissions_follow_the_kind_and_the_shell_option() {
        let read = denied(InvocationKind::Plan, true);
        assert!(read.contains(&"write_file(*)".into()) && read.contains(&"command(*)".into()));
        let edit = denied(InvocationKind::Execute, false);
        assert!(!edit.contains(&"write_file(*)".into()) && edit.contains(&"command(*)".into()));
        let shell = denied(InvocationKind::Execute, true);
        assert!(!shell.contains(&"command(*)".into()) && shell.contains(&"mcp(*)".into()));
        let args = Antigravity.args(
            &invocation(InvocationKind::Execute, true),
            tempfile::tempdir().unwrap().path(),
        );
        assert!(args.unwrap().contains(&"--sandbox".to_string()));
    }

    #[test]
    fn unwraps_an_answer_nested_as_text() {
        // Seen from agy 1.6.0 on 2026-12-18.
        let nested = json!({ "summary": "{\"summary\": \"ready\"}" });
        assert_eq!(unwrap_nested(nested), json!({ "summary": "ready" }));
        let chat =
            json!({ "reply": "{\"reply\":\"hi\",\"suggestedTask\":null}", "suggestedTask": null });
        assert_eq!(
            unwrap_nested(chat),
            json!({ "reply": "hi", "suggestedTask": null })
        );
        // A summary that merely contains JSON with other fields is left alone.
        let real = json!({ "summary": "{\"name\": \"x\"}" });
        assert_eq!(unwrap_nested(real.clone()), real);

        let mut parser = AntigravityParser::default();
        let mut events = Vec::new();
        let line = json!({ "event": "result", "result": { "conversation_id": "4667ed99-81ec", "status": "SUCCESS", "structured_output": { "summary": "{\"summary\": \"ready\"}" } } });
        parser.line(&line.to_string(), &mut |event| events.push(event));
        let (value, session) = parser.finish().unwrap();
        assert_eq!(value, json!({ "summary": "ready" }));
        assert_eq!(session.as_deref(), Some("4667ed99-81ec"));
        assert_eq!(
            events,
            vec![ProviderEvent::Session {
                id: "4667ed99-81ec".into()
            }]
        );
    }

    #[test]
    fn sends_the_prompt_as_one_json_line() {
        let line = Antigravity.stdin(&invocation(InvocationKind::Chat, false));
        let value: Value = serde_json::from_str(line.trim_end()).unwrap();
        assert_eq!(value["message"]["content"], "hi \"there\"");
        assert!(line.ends_with('\n') && line.matches('\n').count() == 1);
    }

    #[test]
    fn reads_the_result() {
        let mut parser = AntigravityParser::default();
        let mut events = Vec::new();
        parser.line(
            &json!({ "step_update": { "step_type": "agent_response", "text_delta": "ok" } })
                .to_string(),
            &mut |event| events.push(event),
        );
        parser.line(&json!({ "event": "result", "result": { "status": "SUCCESS", "structured_output": { "summary": "s" } } }).to_string(), &mut |_| {});
        assert_eq!(events, vec![ProviderEvent::Text { text: "ok".into() }]);
        assert_eq!(parser.finish().unwrap().0, json!({ "summary": "s" }));

        let mut failed = AntigravityParser::default();
        failed.line(
            &json!({ "event": "result", "result": { "status": "ERROR" } }).to_string(),
            &mut |_| {},
        );
        assert!(failed.finish().is_err());
    }

    #[test]
    fn reports_the_tokens_of_a_call_without_counting_any_twice() {
        let mut found = Vec::new();
        let line = json!({ "event": "result", "result": { "status": "SUCCESS", "usage": { "input_tokens": 278, "output_tokens": 4, "thinking_tokens": 1, "cache_read_tokens": 30214, "total_tokens": 282 } } });
        AntigravityParser::default().line(&line.to_string(), &mut |event| {
            if let ProviderEvent::Tokens { tokens } = event {
                found.push(tokens);
            }
        });
        let want = TokenUse {
            input: 278,
            cache_write: 0,
            cache_read: 30214,
            output: 4,
            thinking: 1,
        };
        assert_eq!(found, [want]);
    }
}
