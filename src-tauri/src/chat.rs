//! Instant Chat: ask one CLI a question about a project without starting a run. The CLI runs
//! read-only, in the project folder when the user allows it to read the project, otherwise in an
//! empty folder. Questions about no project belong to the Chat program.

use crate::runs::known_project;
use crate::{AppState, CommandResult, fail, lock, provider};
use noah_core::agents::{AUTO_MODEL, AgentDefinition, AgentGroup, OutputKind};
use noah_core::project_key;
use noah_core::results::{AgentResult, InvocationKind};
use noah_engine::{AccountHomes, AgentCaller, CallRequest, CliCaller, Login};
use noah_providers::adapter::TokenUse;
use noah_providers::fallback;
use noah_providers::runner::Cancel;
use noah_providers::{ProviderError, ProviderEvent};
use noah_store::ChatMessage;
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::Mutex;
use tauri::Emitter;

/// The event that carries an answer while it is being written.
pub const CHAT_EVENT: &str = "noah://chat";
/// Earlier messages sent along with a new one, so the CLI can follow the conversation.
const HISTORY: u32 = 6;
/// Messages the window shows.
const SHOWN: u32 = 50;

pub struct ChatState {
    caller: CliCaller,
    current: Mutex<Option<Cancel>>,
}

impl ChatState {
    pub fn new(source_env: Vec<(String, String)>, accounts: AccountHomes) -> Self {
        Self {
            caller: CliCaller::with_account_homes(source_env, accounts),
            current: Mutex::new(None),
        }
    }

    /// Starts an answer, one at a time over all chats. It counts as running until the guard drops.
    fn begin(&self) -> CommandResult<(Cancel, CurrentGuard<'_>)> {
        let mut current = self
            .current
            .lock()
            .map_err(|_| crate::CommandError("Instant Chat is unavailable.".into()))?;
        if current.is_some() {
            return fail("Wait for the current answer, or stop it.");
        }
        let cancel = Cancel::new();
        *current = Some(cancel.clone());
        Ok((cancel, CurrentGuard(&self.current)))
    }

    /// Whether a chat answer is being written now.
    pub fn busy(&self) -> bool {
        self.current
            .lock()
            .map(|current| current.is_some())
            .unwrap_or(true)
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChatStream {
    pub project: String,
    /// The answer so far.
    pub text: String,
}

/// The conversation of a project.
fn chat_id(project: &str) -> String {
    format!("instant:{}", project_key(project))
}

/// The readable part of an answer that is still arriving. Answers come as JSON
/// (`{"reply": "...", ...}`), so the reply text is decoded as far as it has arrived.
fn visible_reply(raw: &str) -> String {
    let trimmed = raw.trim_start();
    let body = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .unwrap_or(trimmed)
        .trim_start();
    if !body.starts_with('{') {
        return raw.to_string();
    }
    let Some(start) = body.find("\"reply\"") else {
        return String::new();
    };
    let rest = body[start + "\"reply\"".len()..].trim_start();
    let Some(rest) = rest.strip_prefix(':') else {
        return String::new();
    };
    let Some(rest) = rest.trim_start().strip_prefix('"') else {
        return String::new();
    };
    let mut text = String::new();
    let mut chars = rest.chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => break,
            '\\' => match chars.next() {
                Some('n') => text.push('\n'),
                Some('t') => text.push('\t'),
                Some('r') => {}
                Some('u') => {
                    let code: String = chars.by_ref().take(4).collect();
                    match u32::from_str_radix(&code, 16).ok().and_then(char::from_u32) {
                        Some(decoded) if code.len() == 4 => text.push(decoded),
                        // Half an escape (or a surrogate pair) at the end: wait for the rest.
                        _ => break,
                    }
                }
                Some(other) => text.push(other),
                None => break,
            },
            other => text.push(other),
        }
    }
    text
}

#[tauri::command(async)]
pub fn chat_history(
    state: tauri::State<'_, AppState>,
    project: String,
) -> CommandResult<Vec<ChatMessage>> {
    Ok(lock(&state)?.chat_messages(&chat_id(&project), SHOWN)?)
}

/// Starts a new conversation: the messages of this chat are deleted.
#[tauri::command]
pub fn chat_clear(state: tauri::State<'_, AppState>, project: String) -> CommandResult<()> {
    Ok(lock(&state)?.clear_chat(&chat_id(&project))?)
}

/// Stops the answer being written, if there is one.
#[tauri::command]
pub fn chat_cancel(state: tauri::State<'_, AppState>) -> bool {
    match state.chat.current.lock() {
        Ok(current) => current.as_ref().map(Cancel::cancel).is_some(),
        Err(_) => false,
    }
}

/// Clears the running answer however the call ends.
struct CurrentGuard<'a>(&'a Mutex<Option<Cancel>>);

impl Drop for CurrentGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut current) = self.0.lock() {
            *current = None;
        }
    }
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn chat_send(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    project: String,
    text: String,
    provider_id: String,
    model_id: String,
    effort: Option<String>,
    share_project: bool,
) -> CommandResult<ChatMessage> {
    let text = text.trim().to_string();
    if text.is_empty() || text.chars().count() > 20_000 {
        return fail("Write a message of up to 20,000 characters.");
    }
    let model_id = match model_id.trim() {
        "" => AUTO_MODEL.to_string(),
        model => model.to_string(),
    };
    let agent = AgentDefinition {
        id: "instant-chat".into(),
        name: "Instant Chat".into(),
        group: AgentGroup::Easy,
        specialty: "chat".into(),
        description: String::new(),
        goal: String::new(),
        system_prompt: String::new(),
        icon: String::new(),
        follow_orchestrator: false,
        provider_id: provider(&provider_id)?,
        model_id: model_id.clone(),
        effort: effort.clone().filter(|effort| !effort.trim().is_empty()),
        tools: vec!["read".into()],
        path_permissions: Vec::new(),
        use_project_memory: false,
        output_kind: OutputKind::Report,
        timeout_ms: 10 * 60_000,
        max_attempts: 1,
        enabled: true,
        built_in: true,
    };
    agent.validate()?;
    let id = chat_id(&project);
    let (folder, history, notes, backup, cancel, _guard) = {
        let mut store = lock(&state)?;
        let folder = known_project(&store, &project)?;
        let (cancel, guard) = state.chat.begin()?;
        let history: Vec<Value> = store
            .chat_messages(&id, HISTORY)?
            .into_iter()
            .filter(|message| message.role != "error")
            .map(|message| json!({ "role": message.role, "text": message.text }))
            .collect();
        store.add_chat_message(&id, Some(&project), "user", &text, &json!({}))?;
        let backup = crate::accounts::backup_order(&store)?;
        let notes = store.shared_notes(&project)?;
        (folder, history, notes, backup, cancel, guard)
    };
    let shared = share_project.then_some(folder);
    // What the agents found out about the project, so the answer needs less reading.
    let notes = match &shared {
        Some(folder) => noah_engine::shared_digest(folder, notes),
        None => Vec::new(),
    };
    let folder_name = shared
        .as_ref()
        .and_then(|folder| folder.file_name())
        .map(|name| name.to_string_lossy().into_owned());
    let workdir = match shared {
        Some(folder) => folder,
        // Without permission to read the project, the CLI starts in an empty folder.
        None => {
            let empty = state.data_dir.join("chat-empty");
            std::fs::create_dir_all(&empty)?;
            empty
        }
    };
    let written = Mutex::new(String::new());
    let used = Mutex::new(TokenUse::default());
    let on_event = |event: ProviderEvent| {
        if let ProviderEvent::Tokens { tokens } = event
            && let Ok(mut used) = used.lock()
        {
            *used += tokens;
        }
        if let ProviderEvent::Text { text } = event
            && let Ok(mut written) = written.lock()
        {
            written.push_str(&text);
            let _ = app.emit(
                CHAT_EVENT,
                ChatStream {
                    project: project.clone(),
                    text: visible_reply(&written),
                },
            );
        }
    };
    // A CLI that cannot be used (not signed in, out of quota) hands the question to the next CLI
    // in the backup order, if the user set one.
    let mut agent = agent;
    let mut tried = vec![agent.provider_id];
    let mut switched_from = Vec::new();
    let result = loop {
        let request = CallRequest {
            agent: agent.clone(),
            login: Login::Active,
            kind: InvocationKind::Chat,
            data: json!({
                "message": text,
                "history": history,
                "project": folder_name,
                "sharedNotes": notes,
            }),
            workdir: workdir.clone(),
            allow_shell: false,
            model: (agent.model_id != AUTO_MODEL).then(|| agent.model_id.clone()),
            cancel: cancel.clone(),
        };
        let result = state.chat.caller.call(request, &on_event).await;
        let next = match &result {
            Err(error) if error.cli_unusable() && !cancel.is_cancelled() => {
                fallback::after(&backup, agent.provider_id)
                    .into_iter()
                    .find(|entry| !tried.contains(&entry.provider_id))
            }
            _ => None,
        };
        let Some(next) = next else { break result };
        switched_from.push(json!({
            "providerId": agent.provider_id.as_str(),
            "reason": result.err().map(|error| error.to_string()).unwrap_or_default(),
        }));
        if let Ok(mut written) = written.lock() {
            written.clear();
        }
        tried.push(next.provider_id);
        agent.provider_id = next.provider_id;
        agent.model_id = next.model_id;
        agent.effort = None;
    };
    let mut answered_by = json!({
        "providerId": agent.provider_id.as_str(),
        "modelId": agent.model_id,
        "effort": agent.effort,
    });
    if let Ok(used) = used.lock()
        && *used != TokenUse::default()
    {
        answered_by["tokens"] = json!(*used);
    }
    if !switched_from.is_empty() {
        answered_by["switchedFrom"] = json!(switched_from);
    }
    let (role, reply, meta) = match result {
        Ok(outcome) => match outcome.result {
            AgentResult::Chat(chat) => {
                let mut meta = answered_by;
                meta["suggestedTask"] = json!(chat.suggested_task);
                ("assistant", chat.reply, meta)
            }
            _ => (
                "error",
                "The CLI answered in the wrong format.".to_string(),
                answered_by,
            ),
        },
        Err(ProviderError::Cancelled) => ("error", "Stopped.".to_string(), answered_by),
        Err(error) => ("error", error.to_string(), answered_by),
    };
    let mut store = lock(&state)?;
    Ok(store.add_chat_message(&id, Some(&project), role, &reply, &meta)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_project_has_a_chat_of_its_own() {
        assert_ne!(chat_id("C:/a"), chat_id("C:/b"));
        // Kept from versions that had a chat without a project.
        assert_ne!(chat_id("general"), "general");
    }

    #[test]
    fn the_reply_is_shown_while_it_arrives() {
        assert_eq!(visible_reply(r#"{"rep"#), "");
        assert_eq!(visible_reply(r#"{"reply": "Hel"#), "Hel");
        assert_eq!(
            visible_reply(r#"{"reply":"a\nb \"q\" \u0e01"#),
            "a\nb \"q\" ก"
        );
        assert_eq!(visible_reply(r#"{"reply":"half \u0e"#), "half ");
        assert_eq!(
            visible_reply(r#"{"reply":"done","suggestedTask":null}"#),
            "done"
        );
        assert_eq!(visible_reply("```json\n{\"reply\":\"x"), "x");
        assert_eq!(visible_reply("plain words"), "plain words");
    }
}
