//! Runs the official AI CLIs the user signed in to: Claude Code, Codex and Antigravity. They get
//! no API keys. Each call starts the CLI without a shell, with a fixed environment, inside a process
//! tree NOAH can stop, and its answer is checked against the expected format before anyone uses it.

pub mod account_state;
pub mod accounts;
pub mod adapter;
pub mod antigravity;
pub mod claude;
pub mod codex;
pub mod console;
pub mod discovery;
pub mod env;
pub mod fallback;
mod job;
pub mod prompt;
pub mod runner;

use noah_core::agents::ProviderId;

pub use adapter::{Adapter, Invocation, Outcome, ProviderError, ProviderEvent, invoke};

/// The adapter for a CLI.
pub fn adapter(provider: ProviderId) -> &'static dyn Adapter {
    match provider {
        ProviderId::ClaudeCode => &claude::Claude,
        ProviderId::CodexCli => &codex::Codex,
        ProviderId::Antigravity => &antigravity::Antigravity,
    }
}
