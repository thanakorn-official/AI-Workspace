//! The Agents page: specialists and the Orchestrator.

use crate::{AppState, CommandResult, ORCHESTRATOR_KEY, fail, lock, orchestrator};
use noah_core::agent_pack::{self, AgentPack};
use noah_core::agents::{AgentDefinition, ORCHESTRATOR_ID};
use noah_core::teams::Team;

#[tauri::command(async)]
pub fn list_agents(state: tauri::State<'_, AppState>) -> CommandResult<Vec<AgentDefinition>> {
    Ok(lock(&state)?.agents()?)
}

/// Saves an agent. `create` refuses to replace an agent that already has the id.
#[tauri::command]
pub fn save_agent(
    state: tauri::State<'_, AppState>,
    agent: AgentDefinition,
    create: bool,
) -> CommandResult<Vec<AgentDefinition>> {
    if agent.id == ORCHESTRATOR_ID {
        return fail("This id belongs to the Orchestrator. Choose another.");
    }
    agent.validate()?;
    let store = lock(&state)?;
    let existing = store.agents()?;
    let previous = existing.iter().find(|item| item.id == agent.id);
    if create && previous.is_some() {
        return fail(format!(
            "An agent with the id '{}' already exists.",
            agent.id
        ));
    }
    if !create && previous.is_none() {
        return fail("This agent no longer exists.");
    }
    let mut agent = agent;
    // Whether an agent shipped with NOAH is NOAH's to say, not the window's.
    agent.built_in = previous.is_some_and(|item| item.built_in);
    store.save_agent(&agent)?;
    Ok(store.agents()?)
}

#[tauri::command]
pub fn delete_agent(
    state: tauri::State<'_, AppState>,
    id: String,
) -> CommandResult<Vec<AgentDefinition>> {
    let store = lock(&state)?;
    store.delete_agent(&id)?;
    Ok(store.agents()?)
}

/// Puts the built-in agents back as shipped; agents the user made are kept.
#[tauri::command]
pub fn reset_agents(state: tauri::State<'_, AppState>) -> CommandResult<Vec<AgentDefinition>> {
    let mut store = lock(&state)?;
    store.reset_built_in_agents()?;
    Ok(store.agents()?)
}

#[tauri::command(async)]
pub fn get_orchestrator(state: tauri::State<'_, AppState>) -> CommandResult<AgentDefinition> {
    orchestrator(&*lock(&state)?)
}

#[tauri::command]
pub fn save_orchestrator(
    state: tauri::State<'_, AppState>,
    agent: AgentDefinition,
) -> CommandResult<AgentDefinition> {
    if agent.id != ORCHESTRATOR_ID {
        return fail("The Orchestrator's id cannot change.");
    }
    agent.validate()?;
    let mut agent = agent;
    agent.built_in = true;
    agent.enabled = true;
    let store = lock(&state)?;
    store.set_setting(ORCHESTRATOR_KEY, &agent)?;
    orchestrator(&store)
}

#[tauri::command(async)]
pub fn list_teams(state: tauri::State<'_, AppState>) -> CommandResult<Vec<Team>> {
    Ok(lock(&state)?.teams()?)
}

#[tauri::command]
pub fn save_team(state: tauri::State<'_, AppState>, team: Team) -> CommandResult<Vec<Team>> {
    let store = lock(&state)?;
    store.save_team(&team)?;
    Ok(store.teams()?)
}

#[tauri::command]
pub fn delete_team(state: tauri::State<'_, AppState>, id: String) -> CommandResult<Vec<Team>> {
    let store = lock(&state)?;
    store.delete_team(&id)?;
    Ok(store.teams()?)
}

#[cfg(windows)]
async fn open_csv(window: &tauri::WebviewWindow) -> Option<std::path::PathBuf> {
    rfd::AsyncFileDialog::new()
        .set_parent(window)
        .add_filter("Agents (CSV)", &["csv"])
        .pick_file()
        .await
        .map(|file| file.path().to_path_buf())
}

#[cfg(not(windows))]
async fn open_csv(_window: &tauri::WebviewWindow) -> Option<std::path::PathBuf> {
    None
}

/// Replaces every agent and team (the Noah Team stays) with the ones in a CSV file the user picks
/// in the system's dialog. Returns the new agents and teams, or `None` if they cancelled. A file
/// that is not valid changes nothing.
#[tauri::command]
pub async fn import_agents(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> CommandResult<Option<AgentPack>> {
    crate::data::refuse_while_busy(&state)?;
    let Some(path) = open_csv(&window).await else {
        return Ok(None);
    };
    const MAX_BYTES: u64 = 8 * 1024 * 1024;
    let size = std::fs::metadata(&path)
        .map_err(|error| crate::CommandError::from(format!("Could not read the file: {error}")))?
        .len();
    if size > MAX_BYTES {
        return fail("The file is larger than 8 MB.");
    }
    let bytes = std::fs::read(&path)
        .map_err(|error| crate::CommandError::from(format!("Could not read the file: {error}")))?;
    let Ok(text) = String::from_utf8(bytes) else {
        return fail("The file must be saved as UTF-8 text.");
    };
    let pack = agent_pack::from_csv(&text)
        .map_err(|error| crate::CommandError::from(error.to_string()))?;
    let mut store = lock(&state)?;
    store.replace_agents_and_teams(&pack.agents, &pack.teams)?;
    Ok(Some(AgentPack {
        agents: store.agents()?,
        teams: store.teams()?,
    }))
}
