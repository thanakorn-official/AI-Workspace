//! Project setup: what the user settles for a project before its first run, and how a run uses it.

use std::path::Path;

use noah_core::agents::{AgentDefinition, ProviderId};
use noah_core::project_key;
use noah_core::setup::{AccountRef, ProjectSetup, RunProject, RunSetup};
use noah_engine::{Login, RunAccount, RunAccounts};
use noah_gitops::ProjectInfo;
use noah_providers::accounts::{AccountList, DEFAULT_ID};
use noah_providers::{account_state, discovery, env::cli_environment};
use noah_store::Store;
use serde::Serialize;
use ts_rs::TS;

use crate::runs::known_project;
use crate::{AppState, CommandError, CommandResult, accounts, fail, lock, projects};

fn key(project: &str) -> String {
    format!("project_setup.{}", project_key(project))
}

/// The saved setup of a project. One that can no longer be read is asked for again.
pub fn load(store: &Store, project: &str) -> Option<ProjectSetup> {
    store.setting(&key(project)).ok().flatten()
}

fn suggestion_key(project: &str) -> String {
    format!("project_setup_from_pc.{}", project_key(project))
}

/// Keeps the setup a project has on another PC, for the setup window to start from. The accounts in
/// it are that PC's own.
pub fn suggest(store: &Store, project: &str, setup: &ProjectSetup) -> CommandResult<()> {
    Ok(store.set_setting(&suggestion_key(project), setup)?)
}

/// What the setup window starts from.
#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SetupInfo {
    /// `None` until the user saved one.
    setup: Option<ProjectSetup>,
    /// The one this project has on another PC, when there is none here yet.
    suggested: Option<ProjectSetup>,
    /// The projects in the folder, the folder itself first.
    projects: Vec<ProjectInfo>,
}

/// An account the user can choose for a project.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AccountChoice {
    provider_id: ProviderId,
    account_id: String,
    name: String,
    /// The one in use in Settings.
    active: bool,
    installed: bool,
    /// `None` when it was not looked up, or the CLI could not say.
    signed_in: Option<bool>,
}

#[tauri::command]
pub async fn project_setup(
    state: tauri::State<'_, AppState>,
    project: String,
) -> CommandResult<SetupInfo> {
    let (folder, setup, suggested) = {
        let store = lock(&state)?;
        let suggested = store.setting(&suggestion_key(&project)).ok().flatten();
        let setup = load(&store, &project);
        (known_project(&store, &project)?, setup, suggested)
    };
    let git = projects::git(&state)?;
    let found = tauri::async_runtime::spawn_blocking(move || git.projects(&folder, false)).await;
    match found {
        Ok(projects) => Ok(SetupInfo {
            suggested: suggested.filter(|_| setup.is_none()),
            setup,
            projects: projects?,
        }),
        Err(_) => fail("Git could not finish. Try again."),
    }
}

#[tauri::command]
pub fn save_project_setup(
    state: tauri::State<'_, AppState>,
    project: String,
    setup: ProjectSetup,
) -> CommandResult<ProjectSetup> {
    setup.validate()?;
    let store = lock(&state)?;
    known_project(&store, &project)?;
    run_accounts(&store, &state.data_dir, &setup)?;
    store.set_setting(&key(&project), &setup)?;
    Ok(setup)
}

/// Every account of every CLI. With `check`, each installed CLI is also asked whether the account is
/// signed in, which takes a moment and uses no quota.
#[tauri::command]
pub async fn account_choices(
    state: tauri::State<'_, AppState>,
    check: bool,
) -> CommandResult<Vec<AccountChoice>> {
    let root = accounts::accounts_root(&state.data_dir);
    let mut waiting = Vec::new();
    for provider in ProviderId::ALL {
        let list = accounts::load(&*lock(&state)?, provider)?;
        let install = discovery::find(provider, &accounts::env(&state, provider)).await;
        for account in &list.accounts {
            let mut choice = AccountChoice {
                provider_id: provider,
                account_id: account.id.clone(),
                name: account.name.clone(),
                active: account.id == list.active_id,
                installed: install.is_some(),
                signed_in: None,
            };
            let program = install.as_ref().map(|install| install.path.clone());
            let folder = AccountList::folder(&root, provider, &account.id);
            let env = cli_environment(provider, state.source_env.clone(), folder.as_deref());
            waiting.push(tauri::async_runtime::spawn(async move {
                if let Some(program) = program.filter(|_| check)
                    && let Ok(sign_in) = account_state::sign_in(provider, &program, &env).await
                {
                    choice.signed_in = Some(sign_in.signed_in);
                    if let Some(login) = sign_in.account
                        && choice.name.starts_with("Account ")
                    {
                        choice.name = login;
                    }
                }
                choice
            }));
        }
    }
    let mut choices = Vec::new();
    for one in waiting {
        choices.push(
            one.await
                .map_err(|_| CommandError("The accounts could not be read. Try again.".into()))?,
        );
    }
    Ok(choices)
}

fn account(
    store: &Store,
    data_dir: &Path,
    wanted: &AccountRef,
) -> CommandResult<Option<RunAccount>> {
    let list = accounts::load(store, wanted.provider_id)?;
    let root = accounts::accounts_root(data_dir);
    Ok(list
        .accounts
        .iter()
        .find(|account| account.id == wanted.account_id)
        .map(|account| RunAccount {
            provider_id: wanted.provider_id,
            id: account.id.clone(),
            name: account.name.clone(),
            login: match AccountList::folder(&root, wanted.provider_id, &account.id) {
                Some(folder) => Login::Folder(folder),
                None => {
                    debug_assert_eq!(account.id, DEFAULT_ID);
                    Login::Normal
                }
            },
        }))
}

/// The accounts of the setup as a run uses them. A helper that was removed in Settings is left out;
/// without the manager the user has to choose again.
pub fn run_accounts(
    store: &Store,
    data_dir: &Path,
    setup: &ProjectSetup,
) -> CommandResult<RunAccounts> {
    let Some(manager) = account(store, data_dir, &setup.manager)? else {
        return fail(
            "The account that manages this project was removed. Choose another in Project setup.",
        );
    };
    let mut helpers = Vec::new();
    for wanted in setup.workers() {
        helpers.extend(account(store, data_dir, &wanted)?);
    }
    Ok(RunAccounts { manager, helpers })
}

/// The Orchestrator as it works for this project: through the manager's CLI, with the chosen model.
pub fn manager(orchestrator: AgentDefinition, setup: &ProjectSetup) -> AgentDefinition {
    let same = orchestrator.provider_id == setup.manager.provider_id;
    AgentDefinition {
        provider_id: setup.manager.provider_id,
        model_id: setup.model_id.clone(),
        // Effort levels differ between CLIs.
        effort: orchestrator.effort.clone().filter(|_| same),
        ..orchestrator
    }
}

/// The part of the setup a run keeps: the projects as they are in the folder now.
pub fn for_run(setup: &ProjectSetup, found: &[ProjectInfo]) -> CommandResult<RunSetup> {
    let chosen = |path: &str| {
        setup.projects.is_empty()
            || setup
                .projects
                .iter()
                .any(|project| project_key(project) == project_key(path))
    };
    let projects: Vec<RunProject> = found
        .iter()
        .map(|project| RunProject {
            path: project.path.clone(),
            name: project.name.clone(),
            own_git: project.repo,
            may_change: chosen(&project.path),
        })
        .collect();
    if !projects.iter().any(|project| project.may_change) {
        return fail(
            "The projects chosen in Project setup are no longer in this folder. Choose again.",
        );
    }
    Ok(RunSetup {
        about: setup.about.clone(),
        done_when: setup.done_when.clone(),
        // A folder with one project needs no list.
        projects: if projects.len() > 1 {
            projects
        } else {
            Vec::new()
        },
        keep_out: setup.keep_out.clone(),
        until_done: setup.until_done,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(path: &str) -> ProjectInfo {
        ProjectInfo {
            path: path.into(),
            name: path.into(),
            repo: true,
            held_by: None,
            state: None,
            problem: None,
        }
    }

    fn setup(manager: &str, helpers: &[&str]) -> ProjectSetup {
        let account = |id: &str| AccountRef {
            provider_id: ProviderId::CodexCli,
            account_id: id.into(),
        };
        ProjectSetup {
            about: String::new(),
            done_when: String::new(),
            projects: Vec::new(),
            keep_out: Vec::new(),
            manager: account(manager),
            model_id: "auto".into(),
            helpers: helpers.iter().map(|id| account(id)).collect(),
            until_done: true,
            ask_every_time: false,
        }
    }

    #[test]
    fn a_run_knows_which_projects_it_may_change() {
        let mut setup = setup("default", &[]);
        let all = [found(""), found("shop"), found("api")];
        let run = for_run(&setup, &all).unwrap();
        assert!(run.projects.iter().all(|project| project.may_change));
        assert!(for_run(&setup, &all[..1]).unwrap().projects.is_empty());
        setup.projects = vec!["shop".into(), "gone".into()];
        let run = for_run(&setup, &all).unwrap();
        assert!(run.may_change("shop/a") && !run.may_change("api/a") && !run.may_change("a"));
        setup.projects = vec!["gone".into()];
        assert!(for_run(&setup, &all).is_err());
    }

    #[test]
    fn accounts_point_at_their_login_folders() {
        let data = tempfile::tempdir().unwrap();
        let store = Store::open(&data.path().join("noah.sqlite")).unwrap();
        let mut list = AccountList::default();
        list.add("a1").unwrap();
        store.set_setting("accounts.codex_cli", &list).unwrap();
        let chosen = run_accounts(&store, data.path(), &setup("default", &["a1", "gone"])).unwrap();
        assert_eq!(chosen.manager.login, Login::Normal);
        assert_eq!(chosen.helpers.len(), 1);
        assert_eq!(
            chosen.helpers[0].login,
            Login::Folder(data.path().join("accounts").join("codex_cli").join("a1"))
        );
        assert!(run_accounts(&store, data.path(), &setup("gone", &[])).is_err());
    }
}
