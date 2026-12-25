//! The Settings page's CLI section: where each CLI is, whether it is signed in, its usage and models.
//! These run the CLIs' own status commands; none of them asks a model anything.

use crate::{AppState, CommandResult, accounts, fail, lock, provider};
use noah_core::agents::ProviderId;
use noah_providers::account_state::{self, ModelInfo, SignIn, Usage};
use noah_providers::accounts::AccountList;
use noah_providers::discovery::{self, CliInstall};
use serde::Serialize;
use ts_rs::TS;

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProviderStatus {
    provider: ProviderId,
    /// `None` when the CLI is not installed.
    install: Option<CliInstall>,
    sign_in: Option<SignIn>,
    /// Why the sign-in check failed, when it did.
    problem: Option<String>,
    /// The CLI's accounts; the status above is the active one's.
    accounts: AccountList,
}

fn env(state: &AppState, provider: ProviderId) -> Vec<(String, String)> {
    accounts::env(state, provider)
}

async fn status(env: Vec<(String, String)>, provider: ProviderId) -> ProviderStatus {
    let install = discovery::find(provider, &env).await;
    let (sign_in, problem) = match &install {
        None => (None, None),
        Some(install) => match account_state::sign_in(provider, &install.path, &env).await {
            Ok(sign_in) => (Some(sign_in), None),
            Err(error) => (None, Some(error.to_string())),
        },
    };
    ProviderStatus {
        provider,
        install,
        sign_in,
        problem,
        accounts: AccountList::default(),
    }
}

async fn installed(env: &[(String, String)], provider: ProviderId) -> CommandResult<CliInstall> {
    match discovery::find(provider, env).await {
        Some(install) => Ok(install),
        None => fail("This CLI is not installed."),
    }
}

#[tauri::command]
pub async fn provider_status(
    state: tauri::State<'_, AppState>,
) -> CommandResult<Vec<ProviderStatus>> {
    let [claude, codex, antigravity] = ProviderId::ALL;
    let (a, b, c) = tokio::join!(
        status(env(&state, claude), claude),
        status(env(&state, codex), codex),
        status(env(&state, antigravity), antigravity),
    );
    let mut statuses = vec![a, b, c];
    for status in &mut statuses {
        // A newly signed-in account takes the name of its login.
        if let Some(SignIn {
            signed_in: true,
            account: Some(login),
            ..
        }) = &status.sign_in
        {
            accounts::name_after_login(&state, status.provider, login)?;
        }
        status.accounts = accounts::load(&*lock(&state)?, status.provider)?;
    }
    Ok(statuses)
}

#[tauri::command]
pub async fn provider_usage(
    state: tauri::State<'_, AppState>,
    provider_id: String,
) -> CommandResult<Usage> {
    let provider = provider(&provider_id)?;
    let env = env(&state, provider);
    let install = installed(&env, provider).await?;
    Ok(account_state::usage(provider, &install.path, &env).await?)
}

#[tauri::command]
pub async fn provider_models(
    state: tauri::State<'_, AppState>,
    provider_id: String,
) -> CommandResult<Vec<ModelInfo>> {
    let provider = provider(&provider_id)?;
    let env = env(&state, provider);
    let install = installed(&env, provider).await?;
    Ok(account_state::models(provider, &install.path, &env).await?)
}
