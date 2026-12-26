//! The Git tab: the projects in the opened folder, what each changed, and committing it. The window
//! names a project and files from the list it was given; Git checks both again.

use std::path::PathBuf;
use std::sync::Arc;

use noah_gitops::{Git, GitError, ProjectInfo};

use crate::runs::known_project;
use crate::{AppState, CommandError, CommandResult, fail, lock};

/// The most of one file's change the window shows.
const CHANGE_LIMIT: usize = 100_000;

pub fn git(state: &AppState) -> CommandResult<Arc<Git>> {
    state.git.clone().map_err(CommandError)
}

/// Git work on a folder the user added, on a thread of its own: the window stays usable.
async fn in_folder<T: Send + 'static>(
    state: &AppState,
    project: &str,
    work: impl FnOnce(&Git, PathBuf) -> Result<T, GitError> + Send + 'static,
) -> CommandResult<T> {
    let folder = known_project(&*lock(state)?, project)?;
    let git = git(state)?;
    match tauri::async_runtime::spawn_blocking(move || work(&git, folder)).await {
        Ok(done) => Ok(done?),
        Err(_) => fail("Git could not finish. Try again."),
    }
}

/// A run reads and writes the same files, so a commit in the middle of one could take half of its
/// work.
pub fn refuse_while_running(state: &AppState) -> CommandResult<()> {
    if state
        .engine
        .as_ref()
        .is_ok_and(|engine| engine.anything_running())
    {
        return fail("Wait until the run finishes, or pause it, then try again.");
    }
    Ok(())
}

#[tauri::command]
pub async fn list_folder_projects(
    state: tauri::State<'_, AppState>,
    project: String,
) -> CommandResult<Vec<ProjectInfo>> {
    in_folder(&state, &project, |git, folder| git.projects(&folder, true)).await
}

/// How one changed file differs from the newest commit.
#[tauri::command]
pub async fn project_file_change(
    state: tauri::State<'_, AppState>,
    project: String,
    path: String,
    file: String,
) -> CommandResult<String> {
    in_folder(&state, &project, move |git, folder| {
        git.file_change(&folder, &path, &file, CHANGE_LIMIT)
    })
    .await
}

/// Commits the chosen files of one project in the user's name. Nothing is pushed.
#[tauri::command]
pub async fn commit_project(
    state: tauri::State<'_, AppState>,
    project: String,
    path: String,
    files: Vec<String>,
    message: String,
) -> CommandResult<String> {
    refuse_while_running(&state)?;
    in_folder(&state, &project, move |git, folder| {
        git.commit(&folder, &path, &files, &message)
    })
    .await
}

/// Starts Git in a project that has none.
#[tauri::command]
pub async fn start_project_git(
    state: tauri::State<'_, AppState>,
    project: String,
    path: String,
) -> CommandResult<()> {
    refuse_while_running(&state)?;
    in_folder(&state, &project, move |git, folder| {
        git.start(&folder, &path)
    })
    .await
}
