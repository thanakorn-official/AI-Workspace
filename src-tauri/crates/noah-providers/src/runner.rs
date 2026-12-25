//! Starts one official CLI and watches it: no shell, a fixed environment, limits on time and output,
//! and the whole process tree stopped when NOAH stops it.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{mpsc, watch};
use tokio::time::{Instant, sleep_until};

use crate::job::ProcessTree;

/// Windows refuses command lines over 32,767 characters; large input goes through stdin instead.
const MAX_COMMAND_LINE: usize = 30_000;
/// How long the pipes may stay open and quiet after the CLI exits (a leftover child holding them).
const DRAIN_GRACE: Duration = Duration::from_secs(2);
/// How long after the CLI exits NOAH reads at all, when a leftover child keeps printing.
const DRAIN_LIMIT: Duration = Duration::from_secs(30);

/// Lets the engine stop a running CLI. Cheap to clone; every clone sees the same stop.
#[derive(Clone)]
pub struct Cancel {
    sender: Arc<watch::Sender<bool>>,
}

impl Default for Cancel {
    fn default() -> Self {
        Self {
            sender: Arc::new(watch::channel(false).0),
        }
    }
}

impl Cancel {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.sender.send_replace(true);
    }

    pub fn is_cancelled(&self) -> bool {
        *self.sender.borrow()
    }

    pub(crate) async fn cancelled(&self) {
        let mut receiver = self.sender.subscribe();
        // Resolves at once when already cancelled. The sender lives in `self`, so this never errors.
        let _ = receiver.wait_for(|stopped| *stopped).await;
    }
}

/// What goes to the CLI's standard input.
pub enum Stdin {
    /// Closed at once, so the CLI sees end of input.
    Closed,
    /// Written whole, then closed. Prompts go here: they can exceed the command-line limit.
    Text(String),
    /// Line by line while the CLI runs (JSON-RPC). Input closes when every sender is dropped.
    Lines(mpsc::UnboundedReceiver<String>),
}

pub struct CliCommand {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    /// The complete environment. Nothing is inherited from NOAH's own process.
    pub env: Vec<(String, String)>,
    pub stdin: Stdin,
    /// Hard ceiling on the whole run.
    pub total_timeout: Duration,
    /// Stop a CLI that prints nothing, on stdout or stderr, for this long: it is stuck, not working.
    pub idle_timeout: Option<Duration>,
    pub max_output_bytes: usize,
    pub max_line_bytes: usize,
    /// Only the end of stdout is kept in the result; lines are streamed to the callback as they come.
    pub stdout_tail_bytes: usize,
}

impl CliCommand {
    pub fn new(program: impl Into<PathBuf>, cwd: impl Into<PathBuf>) -> Self {
        Self {
            program: program.into(),
            args: Vec::new(),
            cwd: cwd.into(),
            env: Vec::new(),
            stdin: Stdin::Closed,
            total_timeout: Duration::from_secs(180),
            idle_timeout: None,
            max_output_bytes: 20_000_000,
            max_line_bytes: 2_000_000,
            stdout_tail_bytes: 200_000,
        }
    }
}

#[derive(Debug)]
pub struct CliOutput {
    pub exit_code: Option<i32>,
    pub stdout_tail: String,
    pub stderr_tail: String,
    /// The line callback asked to stop early, and the CLI was stopped on purpose.
    pub stopped_early: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimeoutKind {
    Idle,
    Total,
}

#[derive(Debug, thiserror::Error)]
pub enum RunError {
    #[error("{0}")]
    BadPath(String),
    #[error("the command line is too long; large input must go through stdin")]
    CommandLineTooLong,
    #[error("the CLI could not start: {0}")]
    Spawn(String),
    #[error("the CLI was stopped")]
    Cancelled,
    #[error("the CLI {}", match .0 { TimeoutKind::Idle => "printed nothing for too long and looks stuck", TimeoutKind::Total => "ran past its time limit" })]
    Timeout(TimeoutKind),
    #[error("the CLI printed more output than allowed")]
    OutputTooLarge,
    #[error("the CLI printed a line longer than allowed")]
    LineTooLong,
}

/// What the line callback wants next.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineAction {
    Continue,
    /// The caller has what it needs (such as a JSON-RPC reply): stop the CLI and return normally.
    Stop,
}

fn validate(command: &CliCommand) -> Result<(PathBuf, PathBuf), RunError> {
    let check = |path: &Path, what: &str| -> Result<PathBuf, RunError> {
        if !path.is_absolute() || path.to_string_lossy().contains('\0') {
            return Err(RunError::BadPath(format!(
                "the {what} must be an absolute path"
            )));
        }
        dunce(
            path.canonicalize()
                .map_err(|_| RunError::BadPath(format!("the {what} does not exist"))),
        )
    };
    let program = check(&command.program, "CLI program")?;
    if !program.is_file() {
        return Err(RunError::BadPath("the CLI program is not a file".into()));
    }
    let cwd = check(&command.cwd, "working folder")?;
    if !cwd.is_dir() {
        return Err(RunError::BadPath(
            "the working folder is not a folder".into(),
        ));
    }
    let length =
        program.as_os_str().len() + command.args.iter().map(|arg| arg.len() + 3).sum::<usize>();
    if length > MAX_COMMAND_LINE {
        return Err(RunError::CommandLineTooLong);
    }
    Ok((program, cwd))
}

/// `canonicalize` on Windows returns `\\?\C:\...`, which some CLIs print back oddly. Strip the
/// prefix when the path is an ordinary drive path.
fn dunce(path: Result<PathBuf, RunError>) -> Result<PathBuf, RunError> {
    let path = path?;
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\")
        && rest.as_bytes().get(1) == Some(&b':')
    {
        return Ok(PathBuf::from(rest));
    }
    Ok(path)
}

fn keep_tail(buffer: &mut Vec<u8>, limit: usize) {
    if buffer.len() > limit.saturating_mul(2) {
        let cut = buffer.len() - limit;
        buffer.drain(..cut);
    }
}

/// Runs one CLI to completion. `on_line` receives each stdout line (without the line ending) as it
/// arrives; it must not block.
pub async fn run(
    mut command: CliCommand,
    cancel: &Cancel,
    mut on_line: impl FnMut(&str) -> LineAction,
) -> Result<CliOutput, RunError> {
    let (program, cwd) = validate(&command)?;
    if cancel.is_cancelled() {
        return Err(RunError::Cancelled);
    }

    let mut process = Command::new(&program);
    process
        .args(&command.args)
        .current_dir(&cwd)
        .env_clear()
        .envs(command.env.iter().map(|(key, value)| (key, value)))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    process.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flashes up.
    #[cfg(unix)]
    process.process_group(0);

    let tree = ProcessTree::new().map_err(|error| RunError::Spawn(error.to_string()))?;
    let mut child = process
        .spawn()
        .map_err(|error| RunError::Spawn(error.to_string()))?;
    // A CLI could start a helper in the moment before this call; such a helper is outside the tree.
    // The CLIs NOAH runs take far longer than that to start one.
    #[cfg(windows)]
    let added = match child.raw_handle() {
        Some(handle) => tree.add(handle),
        None => Ok(()),
    };
    #[cfg(not(windows))]
    let added = match child.id() {
        Some(pid) => tree.add(pid),
        None => Ok(()),
    };
    if let Err(error) = added {
        let _ = child.start_kill();
        return Err(RunError::Spawn(format!(
            "the CLI could not be put under AI Workspace's control: {error}"
        )));
    }

    let mut stdin = child.stdin.take();
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| RunError::Spawn("no stdout".into()))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| RunError::Spawn("no stderr".into()))?;

    // Input is fed by its own task so a CLI that does not read it cannot block NOAH.
    let input = std::mem::replace(&mut command.stdin, Stdin::Closed);
    let feeder = tokio::spawn(async move {
        let Some(mut pipe) = stdin.take() else { return };
        match input {
            Stdin::Closed => {}
            Stdin::Text(text) => {
                let _ = pipe.write_all(text.as_bytes()).await;
            }
            Stdin::Lines(mut lines) => {
                while let Some(line) = lines.recv().await {
                    if pipe.write_all(line.as_bytes()).await.is_err()
                        || pipe.write_all(b"\n").await.is_err()
                    {
                        break;
                    }
                    let _ = pipe.flush().await;
                }
            }
        }
        let _ = pipe.shutdown().await;
    });

    let started = Instant::now();
    let total_deadline = started + command.total_timeout;
    let mut idle_deadline = command.idle_timeout.map(|limit| started + limit);
    let mut drain_deadline: Option<Instant> = None;
    let mut drain_limit: Option<Instant> = None;

    let mut stdout_chunk = vec![0u8; 64 * 1024];
    let mut stderr_chunk = vec![0u8; 16 * 1024];
    let mut pending_line: Vec<u8> = Vec::new();
    let mut stdout_tail: Vec<u8> = Vec::new();
    let mut stderr_tail: Vec<u8> = Vec::new();
    let mut output_bytes = 0usize;
    let mut stdout_open = true;
    let mut stderr_open = true;
    let mut exit: Option<Option<i32>> = None;
    let mut stopped_early = false;

    let outcome: Result<(), RunError> = loop {
        if exit.is_some() && !stdout_open && !stderr_open {
            break Ok(());
        }
        if drain_limit.is_some_and(|limit| Instant::now() >= limit) {
            break Ok(());
        }
        tokio::select! {
            biased;
            _ = cancel.cancelled() => break Err(RunError::Cancelled),
            _ = sleep_until(total_deadline) => break Err(RunError::Timeout(TimeoutKind::Total)),
            _ = sleep_until(idle_deadline.unwrap_or(total_deadline)), if idle_deadline.is_some() && exit.is_none() => {
                break Err(RunError::Timeout(TimeoutKind::Idle));
            }
            read = stdout.read(&mut stdout_chunk), if stdout_open => {
                let count = read.unwrap_or(0);
                if count == 0 {
                    stdout_open = false;
                    if !pending_line.is_empty() {
                        let line = std::mem::take(&mut pending_line);
                        if on_line(trim_line(&String::from_utf8_lossy(&line))) == LineAction::Stop {
                            stopped_early = true;
                            break Ok(());
                        }
                    }
                    continue;
                }
                if let Some(limit) = drain_limit {
                    drain_deadline = Some((Instant::now() + DRAIN_GRACE).min(limit));
                }
                output_bytes += count;
                if output_bytes > command.max_output_bytes {
                    break Err(RunError::OutputTooLarge);
                }
                if let (Some(deadline), Some(limit)) = (idle_deadline.as_mut(), command.idle_timeout) {
                    *deadline = Instant::now() + limit;
                }
                let bytes = &stdout_chunk[..count];
                stdout_tail.extend_from_slice(bytes);
                keep_tail(&mut stdout_tail, command.stdout_tail_bytes);
                pending_line.extend_from_slice(bytes);
                let mut stop = false;
                while let Some(newline) = pending_line.iter().position(|byte| *byte == b'\n') {
                    let line: Vec<u8> = pending_line.drain(..=newline).collect();
                    if on_line(trim_line(&String::from_utf8_lossy(&line))) == LineAction::Stop {
                        stop = true;
                        break;
                    }
                }
                if stop {
                    stopped_early = true;
                    break Ok(());
                }
                if pending_line.len() > command.max_line_bytes {
                    break Err(RunError::LineTooLong);
                }
            }
            read = stderr.read(&mut stderr_chunk), if stderr_open => {
                let count = read.unwrap_or(0);
                if count == 0 {
                    stderr_open = false;
                    continue;
                }
                if let (Some(deadline), Some(limit)) = (idle_deadline.as_mut(), command.idle_timeout) {
                    *deadline = Instant::now() + limit;
                }
                if let Some(limit) = drain_limit {
                    drain_deadline = Some((Instant::now() + DRAIN_GRACE).min(limit));
                }
                stderr_tail.extend_from_slice(&stderr_chunk[..count]);
                keep_tail(&mut stderr_tail, 100_000);
            }
            status = child.wait(), if exit.is_none() => {
                exit = Some(status.ok().and_then(|status| status.code()));
                let now = Instant::now();
                drain_deadline = Some(now + DRAIN_GRACE);
                drain_limit = Some(now + DRAIN_LIMIT);
            }
            // Last on purpose: when NOAH was held up past this moment, output that is already here
            // (often the answer) is read first.
            _ = sleep_until(drain_deadline.unwrap_or(total_deadline)), if drain_deadline.is_some() => break Ok(()),
        }
    };

    // Whatever happened, nothing the CLI started may outlive this call.
    tree.kill();
    feeder.abort();
    let exit_code = match exit {
        Some(code) => code,
        None => {
            let _ = child.start_kill();
            match tokio::time::timeout(Duration::from_secs(5), child.wait()).await {
                Ok(Ok(status)) => status.code(),
                _ => None,
            }
        }
    };
    outcome?;
    Ok(CliOutput {
        exit_code,
        stdout_tail: String::from_utf8_lossy(&stdout_tail).into_owned(),
        stderr_tail: String::from_utf8_lossy(&stderr_tail).into_owned(),
        stopped_early,
    })
}

fn trim_line(line: &str) -> &str {
    line.trim_end_matches(['\n', '\r'])
}
