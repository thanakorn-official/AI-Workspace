//! AI Workspace updates itself from its own releases, with or without NOAH. The shared kit decides
//! when; here it is kept from closing the program while a run or an answer is being worked on.

use crate::{AppState, CommandResult, data, lock};
use noah_kit::selfupdate::{After, SelfUpdate, State};
use tauri::{AppHandle, Manager};

const AUTO_KEY: &str = "updates.auto";

/// Whether updates are downloaded and installed on their own. On, unless the user turned it off.
pub fn automatic(app: &AppHandle) -> bool {
    app.try_state::<AppState>()
        .and_then(|state| lock(&state).ok()?.setting(AUTO_KEY).ok()?)
        .unwrap_or(true)
}

#[tauri::command(async)]
pub fn auto_update(app: AppHandle) -> bool {
    automatic(&app)
}

#[tauri::command(async)]
pub fn set_auto_update(state: tauri::State<'_, AppState>, on: bool) -> CommandResult<()> {
    Ok(lock(&state)?.set_setting(AUTO_KEY, &on)?)
}

#[tauri::command]
pub fn self_update_state(updater: tauri::State<'_, SelfUpdate>) -> State {
    updater.state()
}

#[tauri::command]
pub async fn self_update_check(
    app: AppHandle,
    updater: tauri::State<'_, SelfUpdate>,
) -> CommandResult<()> {
    updater.check(&app, automatic(&app)).await;
    Ok(())
}

/// Installs the update now, which closes AI Workspace and opens it again.
#[tauri::command]
pub async fn self_update_install(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    updater: tauri::State<'_, SelfUpdate>,
) -> CommandResult<()> {
    data::refuse_while_busy(&state)?;
    updater.check(&app, true).await;
    // The download can take a while, and a run may have started meanwhile.
    data::refuse_while_busy(&state)?;
    updater.install(&app, After::Show);
    Ok(())
}

/// The window was closed: a downloaded update goes in now.
pub fn window_closed(app: &AppHandle) {
    if automatic(app) {
        app.state::<SelfUpdate>().install_quietly(app, After::Quit);
    }
}
