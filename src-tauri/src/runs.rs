//! Projects and runs: the Workspace page's commands.

use crate::{
    AppState, CommandResult, NoahEngine, RUN_ERROR_EVENT, engine, fail, lock, orchestrator,
    policies,
};
use noah_core::agents::AgentDefinition;
use noah_core::project_key;
use noah_core::workflow;
use noah_engine::RunOptions;
use noah_gitops::Change;
use noah_store::{ProjectRow, SessionRow, SessionSummary, SharedNote, Store, StoredEvent, TaskRow};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tauri::Emitter;
use ts_rs::TS;

/// What the window sends instead of teams for a run that may use every agent.
const ALL_AGENTS: &str = "*";

/// The newest events a run shows; older ones stay in the database.
const EVENT_LIMIT: usize = 2_000;

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RunDetail {
    /// `None` for a NOAH 1 run whose record does not fit NOAH 2; its events still show.
    session: Option<SessionRow>,
    tasks: Vec<TaskRow>,
    events: Vec<StoredEvent>,
    /// Events left out because the run has more than the window shows.
    older_events: u32,
    running: bool,
    allow_shell: bool,
    /// The agents of a workflow run's steps; they are not in the agent list.
    step_agents: Vec<AgentDefinition>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RunError {
    session_id: String,
    message: String,
}

fn shell_key(id: &str) -> String {
    format!("runs.{id}.allow_shell")
}

fn teams_key(id: &str) -> String {
    format!("runs.{id}.teams")
}

fn setup_key(id: &str) -> String {
    format!("runs.{id}.setup")
}

fn options(store: &Store, data_dir: &Path, id: &str) -> CommandResult<RunOptions> {
    let mut options = RunOptions::new(orchestrator(store)?);
    options.policies = policies(store)?;
    options.allow_shell = store.setting(&shell_key(id))?.unwrap_or(false);
    options.backup_order = crate::accounts::backup_order(store)?;
    options.teams = store.setting(&teams_key(id))?.unwrap_or_default();
    if let Some(session) = store.session(id)? {
        options.project_memory = store.project_memory(&session.project_path)?;
        // The goal and the scope stay as they were when the run began. The accounts are the ones the
        // project has now, so a run that stopped on a used-up account can go on with another.
        options.setup = store.setting(&setup_key(id))?.unwrap_or_default();
        if let Some(setup) = crate::setup::load(store, &session.project_path) {
            options.accounts = Some(crate::setup::run_accounts(store, data_dir, &setup)?);
            options.orchestrator = crate::setup::manager(options.orchestrator, &setup);
        }
    }
    Ok(options)
}

/// Works the run in the background. The engine reports progress as events; an error it returns
/// before it could record one goes to the window here.
fn spawn_run(app: tauri::AppHandle, engine: Arc<NoahEngine>, id: String, options: RunOptions) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = engine.run(&id, &options).await {
            let _ = app.emit(
                RUN_ERROR_EVENT,
                RunError {
                    session_id: id,
                    message: error.to_string(),
                },
            );
        }
    });
}

/// A folder NOAH may work in: an existing, absolute folder that is not a drive root.
fn checked_folder(path: &str) -> CommandResult<PathBuf> {
    let folder = PathBuf::from(path.trim());
    if !folder.is_absolute() || folder.parent().is_none() || !folder.is_dir() {
        return fail("Choose an existing folder that is not a whole drive.");
    }
    Ok(folder)
}

pub(crate) fn known_project(store: &Store, path: &str) -> CommandResult<PathBuf> {
    let key = project_key(path);
    if !store
        .projects()?
        .iter()
        .any(|project| project_key(&project.path) == key)
    {
        return fail("Add the project folder first.");
    }
    checked_folder(path)
}

/// The most a project's memory may hold, in characters.
const MEMORY_LIMIT: usize = 20_000;

/// The notes the user keeps for a project.
#[tauri::command(async)]
pub fn get_project_memory(
    state: tauri::State<'_, AppState>,
    project: String,
) -> CommandResult<String> {
    let store = lock(&state)?;
    known_project(&store, &project)?;
    Ok(store.project_memory(&project)?)
}

/// Saves a project's notes. Agents set to use project memory get them in every call of a run
/// started afterwards, marked as untrusted data like the rest of the project.
#[tauri::command]
pub fn save_project_memory(
    state: tauri::State<'_, AppState>,
    project: String,
    content: String,
) -> CommandResult<String> {
    if content.chars().count() > MEMORY_LIMIT {
        return fail("Project memory holds up to 20,000 characters.");
    }
    let store = lock(&state)?;
    known_project(&store, &project)?;
    store.set_project_memory(&project, content.trim_end())?;
    Ok(store.project_memory(&project)?)
}

/// What agents found out about the project, newest first. Notes about files that changed since are
/// forgotten here too.
#[tauri::command(async)]
pub fn shared_notes(
    state: tauri::State<'_, AppState>,
    project: String,
) -> CommandResult<Vec<SharedNote>> {
    let store = lock(&state)?;
    let folder = known_project(&store, &project)?;
    let (notes, old) = noah_engine::sort_shared_notes(&folder, store.shared_notes(&project)?);
    store.delete_shared_notes(&project, &old)?;
    Ok(notes)
}

#[tauri::command(async)]
pub fn delete_shared_notes(
    state: tauri::State<'_, AppState>,
    project: String,
    ids: Vec<i64>,
) -> CommandResult<Vec<SharedNote>> {
    lock(&state)?.delete_shared_notes(&project, &ids)?;
    shared_notes(state, project)
}

#[tauri::command]
pub async fn pick_project_folder(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> CommandResult<Option<ProjectRow>> {
    let Some(path) = choose_folder(&window).await else {
        return Ok(None);
    };
    add_project(state, path.display().to_string()).map(Some)
}

#[cfg(windows)]
pub async fn choose_folder(window: &tauri::WebviewWindow) -> Option<PathBuf> {
    rfd::AsyncFileDialog::new()
        .set_parent(window)
        .pick_folder()
        .await
        .map(|folder| folder.path().to_path_buf())
}

#[cfg(not(windows))]
pub async fn choose_folder(_window: &tauri::WebviewWindow) -> Option<PathBuf> {
    None
}

#[tauri::command]
pub fn add_project(state: tauri::State<'_, AppState>, path: String) -> CommandResult<ProjectRow> {
    let folder = checked_folder(&path)?;
    let path = folder.display().to_string();
    let store = lock(&state)?;
    store.add_project(&path)?;
    let key = project_key(&path);
    store
        .projects()?
        .into_iter()
        .find(|project| project_key(&project.path) == key)
        .ok_or_else(|| crate::CommandError("The project could not be saved.".into()))
}

/// Takes projects off Home. Nothing in their folders changes; their runs stay in the history.
#[tauri::command]
pub fn remove_projects(
    state: tauri::State<'_, AppState>,
    paths: Vec<String>,
) -> CommandResult<Vec<ProjectRow>> {
    crate::data::refuse_while_busy(&state)?;
    let store = lock(&state)?;
    for path in &paths {
        store.remove_project(path)?;
    }
    Ok(store.projects()?)
}

/// Takes back `remove_projects`.
#[tauri::command]
pub fn put_back_projects(
    state: tauri::State<'_, AppState>,
    projects: Vec<ProjectRow>,
) -> CommandResult<Vec<ProjectRow>> {
    let store = lock(&state)?;
    for project in &projects {
        checked_folder(&project.path)?;
        store.put_back_project(project)?;
    }
    Ok(store.projects()?)
}

/// Gives a project a name on Home. Its folder keeps its name.
#[tauri::command]
pub fn rename_project(
    state: tauri::State<'_, AppState>,
    path: String,
    name: String,
) -> CommandResult<Vec<ProjectRow>> {
    let store = lock(&state)?;
    known_project(&store, &path)?;
    store.rename_project(&path, &name)?;
    Ok(store.projects()?)
}

/// Moves a project's folder to the Recycle Bin and takes it off Home. The Recycle Bin keeps it
/// until the user empties it; the project's runs stay in the history.
#[tauri::command]
pub fn trash_project(
    state: tauri::State<'_, AppState>,
    path: String,
) -> CommandResult<Vec<ProjectRow>> {
    crate::data::refuse_while_busy(&state)?;
    let store = lock(&state)?;
    let folder = known_project(&store, &path)?;
    trash_folder(&folder)?;
    store.remove_project(&path)?;
    Ok(store.projects()?)
}

#[cfg(windows)]
fn trash_folder(folder: &std::path::Path) -> CommandResult<()> {
    trash::delete(folder).map_err(|error| {
        crate::CommandError(format!(
            "The folder could not be moved to the Recycle Bin: {error}"
        ))
    })
}

#[cfg(not(windows))]
fn trash_folder(_folder: &std::path::Path) -> CommandResult<()> {
    fail("Moving a folder to the trash works on Windows only.")
}

/// Shows a project's folder in the file manager. Only a folder on Home can be shown.
#[tauri::command]
pub fn reveal_project(state: tauri::State<'_, AppState>, path: String) -> CommandResult<()> {
    let folder = known_project(&*lock(&state)?, &path)?;
    let program = if cfg!(windows) {
        "explorer.exe"
    } else if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    std::process::Command::new(program)
        .arg(&folder)
        .spawn()
        .map(|_| ())
        .map_err(|error| {
            crate::CommandError(format!("The file manager could not be opened: {error}"))
        })
}

/// The user opened a project from Home.
#[tauri::command]
pub fn open_project_mark(state: tauri::State<'_, AppState>, path: String) -> CommandResult<()> {
    let store = lock(&state)?;
    known_project(&store, &path)?;
    Ok(store.mark_project_opened(&path)?)
}

#[tauri::command(async)]
pub fn list_runs(
    state: tauri::State<'_, AppState>,
    project: String,
) -> CommandResult<Vec<SessionSummary>> {
    Ok(lock(&state)?.sessions(Some(&project), 200)?)
}

#[tauri::command(async)]
pub fn run_detail(state: tauri::State<'_, AppState>, id: String) -> CommandResult<RunDetail> {
    let running = state
        .engine
        .as_ref()
        .map(|engine| engine.is_running(&id))
        .unwrap_or(false);
    let store = lock(&state)?;
    let session = store.session(&id).ok().flatten();
    let tasks = if session.is_some() {
        store.tasks(&id).unwrap_or_default()
    } else {
        Vec::new()
    };
    let (events, older) = store.recent_events(&id, EVENT_LIMIT)?;
    // In the order the steps were drawn, so the tree lists them the way the workflow reads.
    let step_agents: Vec<AgentDefinition> = session
        .as_ref()
        .and_then(|session| session.workflow.as_ref())
        .map(|definition| {
            let mut steps = workflow::steps(definition);
            definition
                .nodes
                .iter()
                .filter_map(|node| steps.remove(node.id()))
                .map(|step| step.agent)
                .collect()
        })
        .unwrap_or_default();
    Ok(RunDetail {
        session,
        tasks,
        events,
        older_events: older as u32,
        running,
        allow_shell: store.setting(&shell_key(&id))?.unwrap_or(false),
        step_agents,
    })
}

#[tauri::command(async)]
pub fn start_run(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    project: String,
    requirement: String,
    allow_shell: bool,
    workflow_id: Option<String>,
    teams: Vec<String>,
) -> CommandResult<String> {
    crate::pcs::refuse_while_pulling(&state)?;
    let engine = engine(&state)?;
    let git = crate::projects::git(&state)?;
    let (id, options) = {
        let store = lock(&state)?;
        let folder = known_project(&store, &project)?;
        let setup = crate::setup::load(&store, &project);
        if let Some(setup) = &setup {
            // Nothing is recorded for a run whose accounts are gone.
            crate::setup::run_accounts(&store, &state.data_dir, setup)?;
        }
        // A plain run works with the teams the user chose, and only those, or with every agent when
        // the user chose that. A workflow's steps name their own agents.
        let everyone = teams == [ALL_AGENTS];
        let teams = if everyone { Vec::new() } else { teams };
        if workflow_id.is_none() && !everyone {
            if teams.is_empty() {
                return fail("Choose at least one team for this run.");
            }
            let known = store.teams()?;
            if let Some(missing) = teams
                .iter()
                .find(|id| !known.iter().any(|team| &team.id == *id && team.enabled))
            {
                return fail(format!("The team '{missing}' is not available."));
            }
        }
        let chosen = match &workflow_id {
            Some(workflow_id) => Some(
                store
                    .workflow(&project, workflow_id)?
                    .ok_or_else(|| crate::CommandError("That workflow no longer exists.".into()))?,
            ),
            None => None,
        };
        drop(store);
        let setup = match &setup {
            Some(setup) => Some(crate::setup::for_run(
                setup,
                &git.projects(&folder, false)?,
            )?),
            None => None,
        };
        let id = match &chosen {
            Some(definition) => engine.create_workflow_run(&folder, &requirement, definition)?,
            None => engine.create_run(&folder, &requirement)?,
        };
        let store = lock(&state)?;
        store.set_setting(&shell_key(&id), &allow_shell)?;
        store.set_setting(&teams_key(&id), &teams)?;
        if let Some(setup) = &setup {
            store.set_setting(&setup_key(&id), setup)?;
        }
        (id.clone(), options(&store, &state.data_dir, &id)?)
    };
    spawn_run(app, engine, id.clone(), options);
    Ok(id)
}

/// `now` stops the current task too (its changes are undone and it goes back to the queue);
/// otherwise the run stops after it.
#[tauri::command]
pub fn pause_run(state: tauri::State<'_, AppState>, id: String, now: bool) -> CommandResult<bool> {
    Ok(engine(&state)?.pause(&id, now))
}

#[tauri::command]
pub fn resume_run(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    id: String,
) -> CommandResult<()> {
    crate::pcs::refuse_while_pulling(&state)?;
    let engine = engine(&state)?;
    if engine.is_running(&id) {
        return fail("This run is already working.");
    }
    let options = options(&*lock(&state)?, &state.data_dir, &id)?;
    spawn_run(app, engine, id, options);
    Ok(())
}

/// Failed and cancelled tasks go back to the queue and the run continues; completed work stays.
#[tauri::command]
pub fn retry_run(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    id: String,
    allow_shell: bool,
) -> CommandResult<()> {
    crate::pcs::refuse_while_pulling(&state)?;
    let engine = engine(&state)?;
    engine.retry(&id)?;
    // Retry uses "Let agents run commands" as it is now, not as it was when the run began.
    lock(&state)?.set_setting(&shell_key(&id), &allow_shell)?;
    let options = options(&*lock(&state)?, &state.data_dir, &id)?;
    spawn_run(app, engine, id, options);
    Ok(())
}

/// Ends the run for good. A working run is paused at once first, which undoes its current task.
#[tauri::command]
pub async fn stop_run(state: tauri::State<'_, AppState>, id: String) -> CommandResult<()> {
    let engine = engine(&state)?;
    if engine.pause(&id, true) {
        let mut waited = Duration::ZERO;
        while engine.is_running(&id) {
            if waited > Duration::from_secs(60) {
                return fail("The run did not stop within a minute. Try again.");
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
            waited += Duration::from_millis(100);
        }
    }
    Ok(engine.cancel(&id)?)
}

/// Puts the project back as it was before the run. The window asks the user first.
#[tauri::command]
pub async fn undo_run(state: tauri::State<'_, AppState>, id: String) -> CommandResult<Vec<Change>> {
    crate::pcs::refuse_while_pulling(&state)?;
    let engine = engine(&state)?;
    // Git can take a while in a large project; the window stays usable meanwhile.
    match tauri::async_runtime::spawn_blocking(move || engine.undo(&id)).await {
        Ok(undone) => Ok(undone?),
        Err(_) => fail("NOAH could not finish the undo. Try again."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_real_folders_below_a_drive_root_are_projects() {
        let dir = std::env::temp_dir();
        assert!(checked_folder(&dir.display().to_string()).is_ok());
        assert!(checked_folder("relative/folder").is_err());
        assert!(
            checked_folder(&dir.join("noah-missing-folder-9f1").display().to_string()).is_err()
        );
        let root = std::path::Path::new(&dir)
            .ancestors()
            .last()
            .unwrap()
            .display()
            .to_string();
        assert!(checked_folder(&root).is_err());
    }
}
