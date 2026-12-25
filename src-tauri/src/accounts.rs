//! Settings → CLIs: more than one account per CLI, and the backup order across CLIs.
//!
//! Each added account is a folder under `<data>/accounts/<cli>/<id>` that the CLI keeps its own
//! login in; the first account is the user's normal login. NOAH points the CLI at the active
//! account's folder and never reads what the CLI stores there. Signing in happens in the CLI's own
//! sign-in window.

use crate::{AppState, CommandResult, fail, lock, provider};
use noah_core::agents::ProviderId;
use noah_engine::AccountHomes;
use noah_providers::account_state;
use noah_providers::accounts::{AccountList, new_account_id};
use noah_providers::discovery;
use noah_providers::env::cli_environment;
use noah_providers::fallback::PriorityEntry;
use noah_store::Store;
use std::path::{Path, PathBuf};

/// The settings key of the backup order.
pub const BACKUP_KEY: &str = "backup_order";

fn list_key(provider: ProviderId) -> String {
    format!("accounts.{}", provider.as_str())
}

pub fn accounts_root(data_dir: &Path) -> PathBuf {
    data_dir.join("accounts")
}

/// The saved account list of a CLI; a CLI never set up has just the normal login.
pub fn load(store: &Store, provider: ProviderId) -> CommandResult<AccountList> {
    match store.setting::<serde_json::Value>(&list_key(provider))? {
        Some(value) => Ok(AccountList::from_json(&value.to_string())?),
        None => Ok(AccountList::default()),
    }
}

fn save(store: &Store, provider: ProviderId, list: &AccountList) -> CommandResult<()> {
    store.set_setting(&list_key(provider), list)?;
    Ok(())
}

/// Points the CLI at its active account's folder, or back at the normal login.
pub fn apply(homes: &AccountHomes, data_dir: &Path, provider: ProviderId, list: &AccountList) {
    if let Ok(mut homes) = homes.lock() {
        match list.active_folder(&accounts_root(data_dir), provider) {
            Some(folder) => homes.insert(provider, folder),
            None => homes.remove(&provider),
        };
    }
}

/// At start: every CLI follows its saved active account. A damaged list leaves that CLI on the
/// normal login.
pub fn apply_all(store: &Store, homes: &AccountHomes, data_dir: &Path) {
    for provider in ProviderId::ALL {
        if let Ok(list) = load(store, provider) {
            apply(homes, data_dir, provider, &list);
        }
    }
}

/// The login folder of the active account, or `None` for the normal login.
pub fn active_home(state: &AppState, provider: ProviderId) -> Option<PathBuf> {
    state
        .accounts
        .lock()
        .ok()
        .and_then(|homes| homes.get(&provider).cloned())
}

/// The environment a CLI gets for the active account.
pub fn env(state: &AppState, provider: ProviderId) -> Vec<(String, String)> {
    cli_environment(
        provider,
        state.source_env.clone(),
        active_home(state, provider).as_deref(),
    )
}

/// Changing accounts while a CLI works would switch logins mid-run.
fn refuse_while_busy(state: &AppState) -> CommandResult<()> {
    if crate::data::busy(state) {
        return fail("Wait until the run or chat answer finishes, or pause it, then try again.");
    }
    Ok(())
}

fn change(
    state: &AppState,
    provider: ProviderId,
    edit: impl FnOnce(&mut AccountList) -> CommandResult<()>,
) -> CommandResult<AccountList> {
    refuse_while_busy(state)?;
    let store = lock(state)?;
    let mut list = load(&store, provider)?;
    edit(&mut list)?;
    save(&store, provider, &list)?;
    apply(&state.accounts, &state.data_dir, provider, &list);
    Ok(list)
}

/// Makes the folder an account's login lives in. Antigravity keeps its login in the user profile,
/// so its account folder gets the profile's data folders too.
fn make_folder(folder: &Path, provider: ProviderId) -> std::io::Result<()> {
    std::fs::create_dir_all(folder)?;
    if provider == ProviderId::Antigravity {
        std::fs::create_dir_all(folder.join("AppData").join("Roaming"))?;
        std::fs::create_dir_all(folder.join("AppData").join("Local"))?;
    }
    Ok(())
}

#[tauri::command(async)]
pub fn list_accounts(
    state: tauri::State<'_, AppState>,
    provider_id: String,
) -> CommandResult<AccountList> {
    let provider = provider(&provider_id)?;
    load(&*lock(&state)?, provider)
}

/// Adds an account and makes it the active one. It still has to be signed in.
#[tauri::command]
pub fn add_account(
    state: tauri::State<'_, AppState>,
    provider_id: String,
) -> CommandResult<AccountList> {
    let provider = provider(&provider_id)?;
    let root = accounts_root(&state.data_dir);
    change(&state, provider, |list| {
        let id = new_account_id();
        list.add(&id)?;
        let Some(folder) = AccountList::folder(&root, provider, &id) else {
            return fail("NOAH could not make a folder for the account.");
        };
        make_folder(&folder, provider)?;
        Ok(())
    })
}

#[tauri::command]
pub fn select_account(
    state: tauri::State<'_, AppState>,
    provider_id: String,
    account_id: String,
) -> CommandResult<AccountList> {
    let provider = provider(&provider_id)?;
    change(&state, provider, |list| Ok(list.select(&account_id)?))
}

/// Removes an added account and its login folder (the window asks first). The CLI's login for that
/// account is gone with it; the account at the CLI's own service is not touched.
#[tauri::command]
pub fn remove_account(
    state: tauri::State<'_, AppState>,
    provider_id: String,
    account_id: String,
) -> CommandResult<AccountList> {
    let provider = provider(&provider_id)?;
    let root = accounts_root(&state.data_dir);
    change(&state, provider, |list| {
        list.remove(&account_id)?;
        if let Some(folder) = AccountList::folder(&root, provider, &account_id)
            && folder.starts_with(&root)
            && folder.is_dir()
        {
            std::fs::remove_dir_all(&folder)?;
        }
        Ok(())
    })
}

/// Opens the CLI's own sign-in for the active account, in a window of its own.
#[tauri::command]
pub async fn sign_in_account(
    state: tauri::State<'_, AppState>,
    provider_id: String,
) -> CommandResult<()> {
    let provider = provider(&provider_id)?;
    let env = env(&state, provider);
    let Some(install) = discovery::find(provider, &env).await else {
        return fail("This CLI is not installed.");
    };
    let folder = match active_home(&state, provider) {
        Some(folder) => {
            make_folder(&folder, provider)?;
            folder
        }
        None => env
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case("USERPROFILE") || key == "HOME")
            .map(|(_, value)| PathBuf::from(value))
            .filter(|folder| folder.is_dir())
            .unwrap_or_else(|| state.data_dir.clone()),
    };
    account_state::open_sign_in(provider, &install.path, &env, &folder)?;
    Ok(())
}

/// Names the active account after the login the CLI reports, while it still has its first name.
pub fn name_after_login(state: &AppState, provider: ProviderId, login: &str) -> CommandResult<()> {
    let store = lock(state)?;
    let mut list = load(&store, provider)?;
    let active = list.active_id.clone();
    let unnamed = list
        .accounts
        .iter()
        .any(|account| account.id == active && account.name.starts_with("Account "));
    if unnamed && !login.trim().is_empty() {
        list.rename(&active, login)?;
        save(&store, provider, &list)?;
    }
    Ok(())
}

// ----- the backup order

/// A backup order the window sent: each CLI at most once, with a model id or "auto".
pub fn checked_order(order: Vec<PriorityEntry>) -> CommandResult<Vec<PriorityEntry>> {
    let mut seen = Vec::new();
    for entry in &order {
        if seen.contains(&entry.provider_id) {
            return fail("Each CLI can be in the backup order once.");
        }
        seen.push(entry.provider_id);
        let model = entry.model_id.trim();
        if model.is_empty()
            || model.chars().count() > 120
            || model.chars().any(|c| c.is_control() || c.is_whitespace())
        {
            return fail("Choose a model, or auto, for each CLI in the backup order.");
        }
    }
    Ok(order)
}

pub fn backup_order(store: &Store) -> CommandResult<Vec<PriorityEntry>> {
    Ok(store.setting(BACKUP_KEY)?.unwrap_or_default())
}

#[tauri::command(async)]
pub fn get_backup_order(state: tauri::State<'_, AppState>) -> CommandResult<Vec<PriorityEntry>> {
    backup_order(&*lock(&state)?)
}

#[tauri::command]
pub fn save_backup_order(
    state: tauri::State<'_, AppState>,
    order: Vec<PriorityEntry>,
) -> CommandResult<Vec<PriorityEntry>> {
    let order = checked_order(order)?;
    lock(&state)?.set_setting(BACKUP_KEY, &order)?;
    Ok(order)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(provider_id: ProviderId, model: &str) -> PriorityEntry {
        PriorityEntry {
            provider_id,
            model_id: model.into(),
        }
    }

    #[test]
    fn the_backup_order_names_each_cli_once_with_a_model() {
        let good = vec![
            entry(ProviderId::ClaudeCode, "auto"),
            entry(ProviderId::CodexCli, "gpt-5.5"),
        ];
        assert_eq!(checked_order(good.clone()).unwrap(), good);
        assert!(
            checked_order(vec![
                entry(ProviderId::ClaudeCode, "auto"),
                entry(ProviderId::ClaudeCode, "opus"),
            ])
            .is_err()
        );
        assert!(checked_order(vec![entry(ProviderId::CodexCli, "")]).is_err());
        assert!(checked_order(vec![entry(ProviderId::CodexCli, "a model")]).is_err());
        assert!(checked_order(Vec::new()).unwrap().is_empty());
    }

    #[test]
    fn account_lists_are_kept_per_cli_and_point_the_cli_at_the_active_folder() {
        let data = tempfile::tempdir().unwrap();
        let store = Store::open(&data.path().join("noah.sqlite")).unwrap();
        let homes = AccountHomes::default();
        assert_eq!(
            load(&store, ProviderId::CodexCli).unwrap(),
            AccountList::default()
        );

        let mut list = AccountList::default();
        list.add("a1").unwrap();
        save(&store, ProviderId::CodexCli, &list).unwrap();
        apply_all(&store, &homes, data.path());
        assert_eq!(
            homes.lock().unwrap().get(&ProviderId::CodexCli),
            Some(&accounts_root(data.path()).join("codex_cli").join("a1"))
        );
        assert!(!homes.lock().unwrap().contains_key(&ProviderId::ClaudeCode));

        list.select("default").unwrap();
        save(&store, ProviderId::CodexCli, &list).unwrap();
        apply(&homes, data.path(), ProviderId::CodexCli, &list);
        assert!(homes.lock().unwrap().is_empty());

        // A damaged list is refused, not silently reset.
        store
            .set_setting(
                &list_key(ProviderId::ClaudeCode),
                &serde_json::json!({"activeId": "x", "accounts": []}),
            )
            .unwrap();
        assert!(load(&store, ProviderId::ClaudeCode).is_err());
    }

    #[test]
    fn an_antigravity_account_folder_has_the_profile_folders() {
        let data = tempfile::tempdir().unwrap();
        let folder = data.path().join("agy");
        make_folder(&folder, ProviderId::Antigravity).unwrap();
        assert!(folder.join("AppData").join("Roaming").is_dir());
        assert!(folder.join("AppData").join("Local").is_dir());
    }
}
