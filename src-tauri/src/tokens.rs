//! The Tokens page: what the CLIs on this computer used, in this program or anywhere else.

use crate::accounts::accounts_root;
use crate::{AppState, CommandResult, lock};
use noah_core::agents::ProviderId;
use noah_store::WorkUse;
use noah_tokens::{Home, Ledger, Source, TokenReport};
use std::path::{Path, PathBuf};

/// The last `days` days, or everything. With `read`, what is new in the logs is read first, which
/// takes a few seconds the first time.
#[tauri::command(async)]
pub fn token_report(
    state: tauri::State<'_, AppState>,
    days: Option<u32>,
    read: bool,
) -> CommandResult<TokenReport> {
    let mut ledger = Ledger::open(&state.data_dir.join("tokens.sqlite"))?;
    if read && let Ok(_one) = state.reading_tokens.lock() {
        ledger.scan(&homes(&state.source_env, &state.data_dir))?;
    }
    Ok(ledger.report(days)?)
}

/// What the runs and chats of this program used, by run, task and agent.
#[tauri::command(async)]
pub fn work_usage(
    state: tauri::State<'_, AppState>,
    days: Option<u32>,
) -> CommandResult<Vec<WorkUse>> {
    Ok(lock(&state)?.work_use(days)?)
}

/// The folders the CLIs keep their logs in: the user's own, and those of the accounts added in
/// Settings and in NOAH.
fn homes(env: &[(String, String)], data_dir: &Path) -> Vec<Home> {
    let get = |name: &str| {
        env.iter()
            .find(|(key, value)| key.eq_ignore_ascii_case(name) && !value.is_empty())
            .map(|(_, value)| PathBuf::from(value))
    };
    let mut homes = Vec::new();
    let mut add = |source, folder| {
        let home = Home { source, folder };
        if !homes.contains(&home) {
            homes.push(home);
        }
    };
    for (source, name) in [
        (Source::Claude, "CLAUDE_CONFIG_DIR"),
        (Source::Codex, "CODEX_HOME"),
        (Source::Copilot, "COPILOT_HOME"),
    ] {
        if let Some(folder) = get(name) {
            add(source, folder);
        }
    }
    if let Some(home) = get("USERPROFILE").or_else(|| get("HOME")) {
        add(Source::Claude, home.join(".claude"));
        add(Source::Claude, home.join(".config").join("claude"));
        add(Source::Codex, home.join(".codex"));
        add(Source::Copilot, home.join(".copilot"));
        add(Source::Gemini, home.join(".gemini"));
        add(Source::Antigravity, home.join(ANTIGRAVITY));
    }
    let hub = get("LOCALAPPDATA").map(|folder| folder.join("app.noah.hub").join("accounts"));
    for root in [Some(accounts_root(data_dir)), hub].into_iter().flatten() {
        for provider in ProviderId::ALL {
            let accounts = std::fs::read_dir(root.join(provider.as_str()));
            for account in accounts.into_iter().flatten().flatten() {
                match provider {
                    ProviderId::ClaudeCode => add(Source::Claude, account.path()),
                    ProviderId::CodexCli => add(Source::Codex, account.path()),
                    ProviderId::Antigravity => {
                        add(Source::Antigravity, account.path().join(ANTIGRAVITY));
                    }
                }
            }
        }
    }
    homes
}

const ANTIGRAVITY: &str = ".gemini/antigravity-cli";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logs_are_looked_for_in_every_account_once() {
        let data = tempfile::tempdir().unwrap();
        let account = data.path().join("accounts/claude_code/a1");
        std::fs::create_dir_all(&account).unwrap();
        let env = [
            ("UserProfile", "C:/me"),
            ("CLAUDE_CONFIG_DIR", "C:/me/.claude"),
        ]
        .map(|(key, value)| (key.to_string(), value.to_string()));
        let homes = homes(&env, data.path());
        let claude = homes.iter().filter(|home| home.source == Source::Claude);
        let folders: Vec<_> = claude.map(|home| home.folder.clone()).collect();
        assert_eq!(folders.len(), 3);
        assert_eq!(folders[0], Path::new("C:/me/.claude"));
        assert_eq!(folders[2], account);
    }
}
