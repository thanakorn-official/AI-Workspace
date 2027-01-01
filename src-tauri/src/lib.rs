//! NOAH desktop app: opens the store, brings in NOAH 1.x history once, recovers runs that NOAH was
//! closed during, and exposes NOAH's commands to the window. Everything the window may do goes
//! through a command here; the window itself has no file system, shell or dialog access.

mod accounts;
mod agents;
mod chat;
mod data;
mod pcs;
mod programs;
mod projects;
mod providers;
mod runs;
mod setup;
mod tokens;
mod tools;
mod updates;
mod workflows;

use noah_core::agents::{
    AgentDefinition, AgentGroup, GroupPolicy, ORCHESTRATOR_ID, ProviderId, default_orchestrator,
};
use noah_engine::{AccountHomes, CliCaller, Engine, EngineEvent};
use noah_gitops::Git;
use noah_kit::selfupdate::{self, SelfUpdate};
use noah_kit::window;
use noah_store::{ImportReport, LegacySources, ProjectRow, Store, import_legacy};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, WindowEvent};
use ts_rs::TS;

/// The event the window listens to for live engine updates.
pub const ENGINE_EVENT: &str = "noah://engine";
/// Points NOAH at another data folder (used by the end-to-end test).
const DATA_DIR_VAR: &str = "NOAH_DATA_DIR";
/// Gives the CLIs another home folder (used by the end-to-end test).
const CLI_HOME_VAR: &str = "NOAH_CLI_HOME";
const LOOK_KEY: &str = "look";
/// Sent when a run stops with an error before it could record one itself.
pub const RUN_ERROR_EVENT: &str = "noah://run-error";

type NoahEngine = Engine<CliCaller>;

struct AppState {
    store: Arc<Mutex<Store>>,
    data_dir: PathBuf,
    legacy: LegacySources,
    /// `Err` holds why Git cannot be used, such as not being installed.
    git: Result<Arc<Git>, String>,
    /// `Err` holds why runs cannot start: the same reason.
    engine: Result<Arc<NoahEngine>, String>,
    /// The environment NOAH started with; each CLI gets an allowlisted part of it.
    source_env: Vec<(String, String)>,
    /// The active added account's login folder per CLI, shared by the engine, chat and Settings.
    accounts: AccountHomes,
    chat: chat::ChatState,
    data: data::DataState,
    /// The connection to the user's other PCs.
    pcs: pcs::PcsState,
    /// The terminals and programs that were opened from a project.
    tools: tools::ToolsState,
    /// Held while the CLIs' logs are read, so it happens once at a time.
    reading_tokens: Mutex<()>,
}

/// Errors reach the window as plain text. They never carry secrets.
#[derive(Debug, Serialize)]
#[serde(transparent)]
struct CommandError(String);

impl<E: std::fmt::Display> From<E> for CommandError {
    fn from(error: E) -> Self {
        Self(error.to_string())
    }
}

type CommandResult<T> = Result<T, CommandError>;

fn fail<T>(message: impl Into<String>) -> CommandResult<T> {
    Err(CommandError(message.into()))
}

fn lock(state: &AppState) -> CommandResult<MutexGuard<'_, Store>> {
    state
        .store
        .lock()
        .map_err(|_| CommandError("The local store is unavailable. Restart AI Workspace.".into()))
}

fn engine(state: &AppState) -> CommandResult<Arc<NoahEngine>> {
    state.engine.clone().map_err(CommandError)
}

/// Parses a CLI id the window sent.
fn provider(id: &str) -> CommandResult<ProviderId> {
    ProviderId::parse(id).ok_or_else(|| CommandError(format!("Unknown CLI '{id}'.")))
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
struct Overview {
    version: String,
    data_dir: String,
    schema_version: i32,
    agent_count: u32,
    session_count: i32,
    projects: Vec<ProjectRow>,
    last_import: Option<ImportReport>,
    /// Why runs cannot start, when they cannot.
    engine_problem: Option<String>,
}

#[tauri::command(async)]
fn app_overview(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> CommandResult<Overview> {
    let store = lock(&state)?;
    Ok(Overview {
        version: app.package_info().version.to_string(),
        data_dir: state.data_dir.display().to_string(),
        schema_version: store.schema_version()? as i32,
        agent_count: store.agents()?.len() as u32,
        session_count: store.count("sessions")? as i32,
        projects: store.projects()?,
        last_import: store.last_import()?,
        engine_problem: state.engine.as_ref().err().cloned(),
    })
}

/// Runs the NOAH 1.x import again; it only adds what is missing.
#[tauri::command(async)]
fn import_noah1(state: tauri::State<'_, AppState>) -> CommandResult<ImportReport> {
    let mut store = lock(&state)?;
    Ok(import_legacy(&mut store, &state.legacy)?)
}

// ----- settings used by several pages

const POLICIES_KEY: &str = "groups.policies";
const ORCHESTRATOR_KEY: &str = "agents.orchestrator";

fn policies(store: &Store) -> CommandResult<Vec<GroupPolicy>> {
    let saved: Vec<GroupPolicy> = store.setting(POLICIES_KEY)?.unwrap_or_default();
    Ok(AgentGroup::ALL
        .into_iter()
        .map(|group| {
            saved
                .iter()
                .find(|policy| policy.group == group && policy.validate().is_ok())
                .copied()
                .unwrap_or_else(|| GroupPolicy::default_for(group))
        })
        .collect())
}

fn orchestrator(store: &Store) -> CommandResult<AgentDefinition> {
    let saved: Option<AgentDefinition> = store.setting(ORCHESTRATOR_KEY)?;
    Ok(saved
        .filter(|agent| agent.validate().is_ok() && agent.id == ORCHESTRATOR_ID)
        .unwrap_or_else(default_orchestrator))
}

#[tauri::command(async)]
fn group_policies(state: tauri::State<'_, AppState>) -> CommandResult<Vec<GroupPolicy>> {
    policies(&*lock(&state)?)
}

#[tauri::command]
fn save_group_policies(
    state: tauri::State<'_, AppState>,
    policies: Vec<GroupPolicy>,
) -> CommandResult<Vec<GroupPolicy>> {
    for group in AgentGroup::ALL {
        if policies
            .iter()
            .filter(|policy| policy.group == group)
            .count()
            != 1
        {
            return fail("Give exactly one set of rules per group.");
        }
    }
    for policy in &policies {
        policy.validate()?;
    }
    let store = lock(&state)?;
    store.set_setting(POLICIES_KEY, &policies)?;
    self::policies(&store)
}

/// The environment CLIs are found in and started with. NOAH_CLI_HOME stands in for the home
/// folder there (used by the end-to-end test, which puts a fake CLI in it); the window keeps the
/// real home, which WebView2 needs.
fn source_env() -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = std::env::vars_os()
        .filter_map(|(key, value)| Some((key.into_string().ok()?, value.into_string().ok()?)))
        .collect();
    let home = env
        .iter()
        .find(|(key, value)| key == CLI_HOME_VAR && !value.is_empty())
        .map(|(_, value)| value.clone());
    if let Some(home) = home {
        env.retain(|(key, _)| {
            !key.eq_ignore_ascii_case("USERPROFILE") && !key.eq_ignore_ascii_case("HOME")
        });
        env.push(("USERPROFILE".into(), home.clone()));
        env.push(("HOME".into(), home));
    }
    env
}

/// The folder that holds everything instead of the user's own, in tests.
fn test_dir() -> Option<PathBuf> {
    std::env::var_os(DATA_DIR_VAR)
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
}

/// How the window looks. The page keeps it and tells of it, so that the frame around it is the same.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum Look {
    /// As Windows shows programs.
    #[default]
    Auto,
    Light,
    Dark,
}

impl Look {
    fn of_window(self) -> Option<tauri::Theme> {
        match self {
            Self::Auto => None,
            Self::Light => Some(tauri::Theme::Light),
            Self::Dark => Some(tauri::Theme::Dark),
        }
    }
}

fn look(store: &Store) -> Look {
    store.setting(LOOK_KEY).ok().flatten().unwrap_or_default()
}

#[tauri::command(async)]
fn set_look(
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
    look: Look,
) -> CommandResult<()> {
    let store = lock(&state)?;
    if self::look(&store) != look {
        store.set_setting(LOOK_KEY, &look)?;
    }
    drop(store);
    window::dress(&window, look.of_window());
    Ok(())
}

fn show_window(app: &AppHandle, look: Look) {
    window::show(app, look.of_window(), |window| {
        (window.title("AI Workspace"))
            .inner_size(1280.0, 820.0)
            .min_inner_size(400.0, 480.0)
    });
}

pub fn run() {
    let mut builder = tauri::Builder::default();
    // Opening AI Workspace again shows the open window. A second one on the same data would take the
    // runs of the first for runs that were cut off, and undo their work.
    if test_dir().is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }));
    }
    builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(SelfUpdate::default())
        .setup(|app| {
            // NOAH_DATA_DIR keeps everything in one folder instead, NOAH 1.x data included; the
            // end-to-end test uses it so it never reads or changes the user's real data.
            let (data_dir, legacy_dir) = match test_dir() {
                Some(dir) => (dir.clone(), dir.join("noah1")),
                // NOAH 1.x (Electron) kept its data in %APPDATA%/@noah/desktop.
                None => (
                    app.path().app_data_dir()?,
                    app.path().data_dir()?.join("@noah").join("desktop"),
                ),
            };
            let mut store = Store::open(&data_dir.join("noah.sqlite"))?;
            let legacy = LegacySources {
                data_dir: legacy_dir,
            };
            if store.last_import()?.is_none() {
                // A failed import must not stop the app; it can be run again from Settings.
                if let Err(error) = import_legacy(&mut store, &legacy) {
                    eprintln!("NOAH 1.x import failed: {error}");
                }
            }
            // Calls that were running when NOAH was last killed or closed leave their scratch
            // folders behind; a day is well past the longest a call may run (4 hours).
            std::thread::spawn(|| {
                noah_providers::adapter::remove_stale_call_folders(
                    &std::env::temp_dir(),
                    std::time::Duration::from_secs(24 * 60 * 60),
                );
            });
            let look = look(&store);
            let accounts = AccountHomes::default();
            accounts::apply_all(&store, &accounts, &data_dir);
            let store = Arc::new(Mutex::new(store));
            let source_env = source_env();
            let path_var = source_env
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case("PATH"))
                .map(|(_, value)| value.clone());
            let handle = app.handle().clone();
            let git = Git::find(path_var.as_deref())
                .map(|git| Arc::new(git.with_stores(data_dir.join("snapshots"))))
                .map_err(|error| {
                    format!(
                        "Runs need Git, and AI Workspace could not use it: {error}. Install Git for Windows and restart AI Workspace."
                    )
                });
            let engine = git
                .clone()
                .map(|git| {
                    Arc::new(Engine::new(
                        store.clone(),
                        git,
                        CliCaller::with_account_homes(source_env.clone(), accounts.clone()),
                        Arc::new(move |event: &EngineEvent| {
                            let _ = handle.emit(ENGINE_EVENT, event);
                        }),
                    )
                    .with_worktrees(data_dir.join("worktrees")))
                });
            if let Ok(engine) = &engine {
                // Runs NOAH was closed during go back to Paused, their half-done task undone.
                if let Err(error) = engine.recover() {
                    eprintln!("NOAH could not recover unfinished runs: {error}");
                }
            }
            app.manage(AppState {
                store,
                pcs: pcs::PcsState::default(),
                data_dir,
                legacy,
                git,
                engine,
                chat: chat::ChatState::new(source_env.clone(), accounts.clone()),
                accounts,
                data: data::DataState::default(),
                tools: tools::ToolsState::default(),
                reading_tokens: Mutex::default(),
                source_env,
            });
            show_window(app.handle(), look);
            // On a thread of its own: the window does not wait for Cast.
            let handle = app.handle().clone();
            std::thread::spawn(move || pcs::connect(&handle));
            let handle = app.handle().clone();
            std::thread::spawn(move || tools::resume(&handle));
            if test_dir().is_none() {
                selfupdate::watch(app.handle(), updates::automatic);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            window::on_window_event(window, event, || {
                let state = window.try_state::<AppState>()?;
                let store = state.store.lock().ok()?;
                look(&store).of_window()
            });
            if matches!(event, WindowEvent::Destroyed) {
                updates::window_closed(window.app_handle());
            }
        })
        .invoke_handler(tauri::generate_handler![
            app_overview,
            import_noah1,
            data::backup_data,
            data::export_data,
            data::choose_backup,
            data::restore_backup,
            group_policies,
            save_group_policies,
            runs::pick_project_folder,
            runs::add_project,
            runs::remove_projects,
            runs::put_back_projects,
            runs::rename_project,
            runs::trash_project,
            runs::reveal_project,
            projects::list_folder_projects,
            projects::project_file_change,
            projects::commit_project,
            projects::start_project_git,
            setup::project_setup,
            setup::save_project_setup,
            setup::account_choices,
            pcs::pcs,
            pcs::far_projects,
            pcs::share_project,
            pcs::shared_projects,
            pcs::project_sharing,
            pcs::pull_project,
            pcs::take_project,
            pcs::join_project,
            pcs::undo_pull,
            runs::list_runs,
            runs::run_detail,
            runs::start_run,
            runs::pause_run,
            runs::resume_run,
            runs::retry_run,
            runs::stop_run,
            runs::undo_run,
            workflows::check_workflow,
            workflows::list_workflows,
            workflows::save_workflow,
            workflows::delete_workflow,
            chat::chat_history,
            chat::chat_send,
            chat::chat_cancel,
            chat::chat_clear,
            programs::open_noah_program,
            programs::open_link,
            tools::list_tools,
            tools::start_menu_apps,
            tools::save_own_tools,
            tools::open_tools,
            tools::open_tool,
            tools::show_open_tool,
            tools::close_open_tool,
            set_look,
            tokens::token_report,
            tokens::work_usage,
            updates::auto_update,
            updates::set_auto_update,
            updates::self_update_state,
            updates::self_update_check,
            updates::self_update_install,
            agents::list_agents,
            agents::save_agent,
            agents::delete_agent,
            agents::reset_agents,
            agents::import_agents,
            agents::get_orchestrator,
            agents::save_orchestrator,
            providers::provider_status,
            providers::provider_usage,
            providers::provider_models,
            runs::open_project_mark,
            agents::list_teams,
            agents::save_team,
            agents::delete_team,
            runs::get_project_memory,
            runs::save_project_memory,
            runs::shared_notes,
            runs::delete_shared_notes,
            accounts::list_accounts,
            accounts::add_account,
            accounts::select_account,
            accounts::remove_account,
            accounts::sign_in_account,
            accounts::get_backup_order,
            accounts::save_backup_order,
        ])
        .run(tauri::generate_context!())
        .expect("NOAH could not start");
}
