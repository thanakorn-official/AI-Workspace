//! One call to one CLI: build the command, stream its events, and hand back a checked result.

use std::path::{Path, PathBuf};
use std::time::Duration;

use noah_core::agents::ProviderId;
use noah_core::results::{AgentResult, InvocationKind};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::runner::{self, Cancel, CliCommand, LineAction, RunError, Stdin, TimeoutKind};

/// Each call keeps its schema and settings files in a temporary folder with this prefix. The folder
/// goes when the call ends; one is left behind only if NOAH itself was stopped during the call.
const CALL_FOLDER_PREFIX: &str = "noah-call-";

/// Removes call folders in `temp` that have not changed for `older_than`: leftovers of calls that
/// were running when NOAH was killed or closed. With `older_than` above the longest a call may run,
/// a call that is still running (in this or another NOAH) is never touched. Returns how many went.
pub fn remove_stale_call_folders(temp: &Path, older_than: Duration) -> usize {
    let Ok(entries) = std::fs::read_dir(temp) else {
        return 0;
    };
    let now = std::time::SystemTime::now();
    let mut removed = 0;
    for entry in entries.flatten() {
        let stale = entry
            .file_name()
            .to_string_lossy()
            .starts_with(CALL_FOLDER_PREFIX)
            && entry.metadata().is_ok_and(|meta| {
                meta.is_dir()
                    && meta.modified().is_ok_and(|modified| {
                        now.duration_since(modified).unwrap_or_default() >= older_than
                    })
            });
        if stale && std::fs::remove_dir_all(entry.path()).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Everything a CLI needs for one call. Built by the engine from a validated agent and task.
#[derive(Debug, Clone)]
pub struct Invocation {
    pub kind: InvocationKind,
    pub agent_id: String,
    /// `None` lets the CLI use its own default model.
    pub model: Option<String>,
    pub effort: Option<String>,
    /// The project folder (or its worktree) the CLI works in.
    pub workdir: PathBuf,
    /// The full prompt from [`crate::prompt::build`].
    pub prompt: String,
    /// The user allowed commands for this run. Only honoured for `Execute`.
    pub allow_shell: bool,
    /// A CLI conversation to continue, from an earlier [`Outcome::session`].
    pub resume: Option<String>,
    pub timeout: Duration,
    pub idle_timeout: Option<Duration>,
}

impl Invocation {
    pub fn shell(&self) -> bool {
        self.kind.edits_files() && self.allow_shell
    }
}

/// Something that happened during a call, shown live in the Agent Tree and saved to the run log.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export)]
pub enum ProviderEvent {
    /// Part of the agent's visible answer.
    Text {
        text: String,
    },
    /// The CLI's conversation id, for continuing later.
    Session {
        id: String,
    },
    RateLimit {
        limit: RateLimit,
    },
    /// A shell command the agent ran (only when commands are allowed).
    Command {
        record: CommandRecord,
    },
    /// A finished step other than a command: the agent's words between steps, or a file or search
    /// tool it used.
    Step {
        record: StepRecord,
    },
    /// A tool the agent has started. Only shown live; the finished step or command is what is saved.
    Working {
        tool: String,
        subject: String,
    },
    /// What the call used, once the CLI says so. The parts do not overlap, except that `thinking` is
    /// part of `output`.
    Tokens {
        tokens: TokenUse,
    },
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TokenUse {
    pub input: u32,
    pub cache_write: u32,
    pub cache_read: u32,
    pub output: u32,
    pub thinking: u32,
}

impl TokenUse {
    /// The numbers of a CLI's usage report by their names there, unless they are all missing or 0.
    pub(crate) fn event(
        usage: &Value,
        [input, cache_write, cache_read, output, thinking]: [&str; 5],
    ) -> Option<ProviderEvent> {
        let number =
            |name: &str| u32::try_from(usage[name].as_u64().unwrap_or(0)).unwrap_or(u32::MAX);
        let tokens = Self {
            input: number(input),
            cache_write: number(cache_write),
            cache_read: number(cache_read),
            output: number(output),
            thinking: number(thinking),
        };
        (tokens != Self::default()).then_some(ProviderEvent::Tokens { tokens })
    }
}

impl std::ops::AddAssign for TokenUse {
    fn add_assign(&mut self, more: Self) {
        self.input = self.input.saturating_add(more.input);
        self.cache_write = self.cache_write.saturating_add(more.cache_write);
        self.cache_read = self.cache_read.saturating_add(more.cache_read);
        self.output = self.output.saturating_add(more.output);
        self.thinking = self.thinking.saturating_add(more.thinking);
    }
}

impl ProviderEvent {
    /// The same event with files named the way the project knows them, not by the place of a
    /// worktree.
    fn within(self, folder: &Path) -> Self {
        match self {
            Self::Step { mut record } if record.kind != StepKind::Note => {
                record.subject = inside(&record.subject, folder);
                Self::Step { record }
            }
            Self::Working { tool, subject } => Self::Working {
                subject: inside(&subject, folder),
                tool,
            },
            other => other,
        }
    }
}

/// `path` relative to `folder` when it is inside it, with forward slashes; otherwise as it came.
fn inside(path: &str, folder: &Path) -> String {
    let plain = |text: &str| text.trim_start_matches(r"\\?\").replace('\\', "/");
    let (full, root) = (plain(path), plain(&folder.display().to_string()));
    let root = root.trim_end_matches('/');
    match (full.get(..root.len()), full.get(root.len()..)) {
        (Some(start), Some(rest)) if start.eq_ignore_ascii_case(root) => match rest {
            "" => ".".into(),
            _ if rest.starts_with('/') => rest.trim_start_matches('/').into(),
            _ => path.into(),
        },
        _ => path.into(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum StepKind {
    /// What the agent said between steps.
    Note,
    Read,
    Search,
    Write,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct StepRecord {
    pub kind: StepKind,
    /// The CLI's own name for the tool, such as `Read`; empty for a note.
    pub tool: String,
    /// The file, the search pattern, or the words of a note.
    pub subject: String,
    /// The change an edit made, or why the step failed. What a read or a search returned is never
    /// kept: it may hold secrets.
    pub output: String,
    /// How many lines a read or a search returned.
    pub lines: Option<u32>,
    pub failed: bool,
}

impl StepRecord {
    pub fn new(kind: StepKind, tool: &str, subject: &str) -> Self {
        Self {
            kind,
            tool: clip(tool, 60),
            subject: clip(subject, if kind == StepKind::Note { 2_000 } else { 500 }),
            output: String::new(),
            lines: None,
            failed: false,
        }
    }
}

/// Files whose contents are usually secrets: a change to one is reported without its text.
pub fn holds_secrets(path: &str) -> bool {
    let name = path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    name.starts_with(".env")
        || name.starts_with("id_rsa")
        || name.starts_with("id_ed25519")
        || [".pem", ".key", ".pfx", ".p12", ".keystore", ".jks"]
            .iter()
            .any(|end| name.ends_with(end))
        || ["secret", "credential", "password", "token"]
            .iter()
            .any(|word| name.contains(word))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RateLimit {
    pub status: LimitStatus,
    pub kind: String,
    /// 0-100 when the CLI reports it.
    pub used_percent: Option<f64>,
    /// Seconds since 1970 (UTC).
    #[ts(type = "number | null")]
    pub resets_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum LimitStatus {
    Ok,
    Warning,
    Limited,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CommandRecord {
    pub command: String,
    /// What the agent said the command is for, when the CLI passes that on.
    #[serde(default)]
    pub about: String,
    pub failed: bool,
    pub exit_code: Option<i32>,
    /// The end of the command's output.
    pub output: String,
}

impl CommandRecord {
    pub fn new(command: &str, failed: bool, exit_code: Option<i32>, output: &str) -> Self {
        Self {
            command: clip(command, 4_000),
            about: String::new(),
            failed,
            exit_code,
            output: tail(output, 4_000),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Outcome {
    pub result: AgentResult,
    pub session: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ProviderError {
    #[error("{} is not installed", name(*.0))]
    NotInstalled(ProviderId),
    #[error("{} is not signed in with its own account; sign in on the Settings page", name(*.0))]
    NotSignedIn(ProviderId),
    #[error("{} has reached its usage limit; no API billing is used", name(*.0))]
    QuotaReached(ProviderId),
    #[error("{} cannot use the chosen model for this account", name(*.0))]
    ModelUnavailable(ProviderId),
    #[error("{} {}", name(*.0), match .1 { TimeoutKind::Idle => "printed nothing for too long and was stopped", TimeoutKind::Total => "ran past its time limit and was stopped" })]
    Timeout(ProviderId, TimeoutKind),
    #[error("stopped")]
    Cancelled,
    #[error("{} did not finish (exit code {}): {detail}", name(*.provider), exit_code.map_or("unknown".into(), |code| code.to_string()))]
    Failed {
        provider: ProviderId,
        exit_code: Option<i32>,
        detail: String,
    },
    #[error("{} answered in the wrong format: {}", name(*.0), .1)]
    BadOutput(ProviderId, String),
    #[error("{0}")]
    Setup(String),
}

impl ProviderError {
    /// This CLI cannot do the work at all right now (not installed, not signed in, out of quota,
    /// or the model is not on this account): the work may go to the next CLI in the backup order.
    pub fn cli_unusable(&self) -> bool {
        matches!(
            self,
            Self::NotInstalled(_)
                | Self::NotSignedIn(_)
                | Self::QuotaReached(_)
                | Self::ModelUnavailable(_)
        )
    }

    /// Worth trying the same call again with the same CLI.
    pub fn retryable(&self) -> bool {
        matches!(
            self,
            Self::Timeout(..) | Self::Failed { .. } | Self::BadOutput(..)
        )
    }

    /// Worth trying the next CLI in the user's backup order. A stopped call never is.
    pub fn allows_fallback(&self) -> bool {
        !matches!(self, Self::Cancelled | Self::Setup(_))
    }
}

pub fn name(provider: ProviderId) -> &'static str {
    match provider {
        ProviderId::ClaudeCode => "Claude Code",
        ProviderId::CodexCli => "Codex",
        ProviderId::Antigravity => "Antigravity",
    }
}

/// Reads one CLI's stream of output lines.
pub trait StreamParser: Send {
    fn line(&mut self, line: &str, emit: &mut dyn FnMut(ProviderEvent));
    /// The structured answer and the conversation id, once the CLI exited with code 0.
    fn finish(&mut self) -> Result<(Value, Option<String>), String>;
    /// Error text the CLI reported in its stream, used to explain a failure.
    fn error_text(&self) -> String;
}

/// One official CLI: how to call it and how to read it.
pub trait Adapter: Send + Sync {
    fn provider(&self) -> ProviderId;
    /// Arguments after the program. `scratch` is a private folder for this call (schema files).
    fn args(&self, invocation: &Invocation, scratch: &Path) -> Result<Vec<String>, ProviderError>;
    fn stdin(&self, invocation: &Invocation) -> String;
    fn parser(&self) -> Box<dyn StreamParser>;
}

const EFFORTS: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/// Model names go into CLI arguments, so only plain names are accepted.
pub fn valid_model(model: &str) -> bool {
    (1..=120).contains(&model.len())
        && model
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
        && model.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '/' | '[' | ']')
        })
}

pub fn valid_effort(effort: &str) -> bool {
    EFFORTS.contains(&effort)
}

/// Runs one call. `program` is the CLI found by [`crate::discovery`]; `env` comes from
/// [`crate::env::cli_environment`].
pub async fn invoke(
    adapter: &dyn Adapter,
    program: &Path,
    env: Vec<(String, String)>,
    invocation: &Invocation,
    cancel: &Cancel,
    mut on_event: impl FnMut(ProviderEvent),
) -> Result<Outcome, ProviderError> {
    let provider = adapter.provider();
    if let Some(model) = &invocation.model
        && !valid_model(model)
    {
        return Err(ProviderError::Setup(format!(
            "'{}' is not a valid model name",
            clip(model, 60)
        )));
    }
    if let Some(effort) = &invocation.effort
        && !valid_effort(effort)
    {
        return Err(ProviderError::Setup(format!(
            "'{}' is not a valid effort level",
            clip(effort, 20)
        )));
    }
    if invocation
        .resume
        .as_deref()
        .is_some_and(|id| !valid_session(id))
    {
        return Err(ProviderError::Setup(
            "the saved conversation id is not valid".into(),
        ));
    }
    let scratch = tempfile::Builder::new()
        .prefix(CALL_FOLDER_PREFIX)
        .tempdir()
        .map_err(|error| {
            ProviderError::Setup(format!(
                "AI Workspace could not create a temporary folder: {error}"
            ))
        })?;
    let mut command = CliCommand::new(program, &invocation.workdir);
    command.args = adapter.args(invocation, scratch.path())?;
    command.env = env;
    command.stdin = Stdin::Text(adapter.stdin(invocation));
    command.total_timeout = invocation.timeout;
    command.idle_timeout = invocation.idle_timeout;
    command.max_output_bytes = 500_000_000;
    command.stdout_tail_bytes = 100_000;

    let mut parser = adapter.parser();
    let output = runner::run(command, cancel, |line| {
        if !line.trim().is_empty() {
            parser.line(line, &mut |event| {
                on_event(event.within(&invocation.workdir))
            });
        }
        LineAction::Continue
    })
    .await
    .map_err(|error| match error {
        RunError::Cancelled => ProviderError::Cancelled,
        RunError::Timeout(kind) => ProviderError::Timeout(provider, kind),
        RunError::BadPath(_) | RunError::Spawn(_) | RunError::CommandLineTooLong => {
            ProviderError::Setup(format!("{} could not start: {error}", name(provider)))
        }
        RunError::OutputTooLarge | RunError::LineTooLong => ProviderError::Failed {
            provider,
            exit_code: None,
            detail: error.to_string(),
        },
    })?;
    if output.exit_code != Some(0) {
        let detail = format!(
            "{} {} {}",
            parser.error_text(),
            output.stderr_tail,
            tail(&output.stdout_tail, 4_000)
        );
        return Err(classify(provider, output.exit_code, &detail));
    }
    let (value, session) = parser
        .finish()
        .map_err(|detail| ProviderError::BadOutput(provider, detail))?;
    let result = AgentResult::parse(invocation.kind, value)
        .map_err(|error| ProviderError::BadOutput(provider, error.to_string()))?;
    Ok(Outcome { result, session })
}

/// Turns a CLI's error text into a reason the user can act on.
pub fn classify(provider: ProviderId, exit_code: Option<i32>, detail: &str) -> ProviderError {
    let text = detail.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| text.contains(word));
    if has(&[
        "not logged in",
        "not signed in",
        "please log in",
        "please run /login",
        "unauthorized",
        "authentication failed",
        "login required",
    ]) {
        ProviderError::NotSignedIn(provider)
    } else if has(&[
        "usage limit",
        "rate limit",
        "quota",
        "credits exhausted",
        "limit reached",
        "resource_exhausted",
    ]) {
        ProviderError::QuotaReached(provider)
    } else if has(&[
        "model not found",
        "unknown model",
        "unsupported model",
        "model is not available",
        "not available for your",
        "invalid model",
    ]) {
        ProviderError::ModelUnavailable(provider)
    } else {
        ProviderError::Failed {
            provider,
            exit_code,
            detail: clip(detail.trim(), 300),
        }
    }
}

pub fn valid_session(id: &str) -> bool {
    (1..=200).contains(&id.len())
        && id.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-'))
}

pub fn clip(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

pub fn tail(text: &str, max: usize) -> String {
    let count = text.chars().count();
    text.chars().skip(count.saturating_sub(max)).collect()
}

/// Writes a JSON Schema for the call into the scratch folder (for CLIs that take a file path).
pub fn write_schema(kind: InvocationKind, scratch: &Path) -> Result<PathBuf, ProviderError> {
    let path = scratch.join("output-schema.json");
    std::fs::write(&path, noah_core::results::output_schema(kind).to_string()).map_err(
        |error| {
            ProviderError::Setup(format!(
                "AI Workspace could not write the answer format: {error}"
            ))
        },
    )?;
    Ok(path)
}
