//! Settings → Data: backups, restoring one, and the JSON export. Files are chosen in the system's
//! own dialogs; the window never hands NOAH a path to write to or restore from.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use noah_store::{BackupInfo, Store, inspect_backup, replace_with_backup};

use crate::{AppState, CommandError, CommandResult, fail, lock};

/// The backup the user picked and saw described, waiting for them to confirm the restore.
#[derive(Default)]
pub struct DataState {
    chosen: Mutex<Option<PathBuf>>,
}

pub fn busy(state: &AppState) -> bool {
    let running = state
        .engine
        .as_ref()
        .is_ok_and(|engine| engine.anything_running());
    running || state.chat.busy()
}

pub(crate) fn refuse_while_busy(state: &AppState) -> CommandResult<()> {
    if busy(state) {
        return fail("Wait until the run or chat answer finishes, or pause it, then try again.");
    }
    Ok(())
}

/// A file name the window suggested, kept to safe characters.
fn file_name(suggested: &str, extension: &str) -> String {
    let stem: String = suggested
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(80)
        .collect();
    let stem = if stem.is_empty() { "noah".into() } else { stem };
    format!("{stem}.{extension}")
}

/// A timestamp safe for file names, from the store's clock.
fn stamp() -> String {
    noah_store::now()
        .chars()
        .filter(char::is_ascii_digit)
        .take(14)
        .collect()
}

#[cfg(windows)]
async fn save_dialog(
    window: &tauri::WebviewWindow,
    name: String,
    filter: (&str, &str),
) -> Option<PathBuf> {
    rfd::AsyncFileDialog::new()
        .set_parent(window)
        .set_file_name(name)
        .add_filter(filter.0, &[filter.1])
        .save_file()
        .await
        .map(|file| file.path().to_path_buf())
}

#[cfg(not(windows))]
async fn save_dialog(
    _window: &tauri::WebviewWindow,
    _name: String,
    _filter: (&str, &str),
) -> Option<PathBuf> {
    None
}

#[cfg(windows)]
async fn open_dialog(window: &tauri::WebviewWindow) -> Option<PathBuf> {
    rfd::AsyncFileDialog::new()
        .set_parent(window)
        .add_filter("AI Workspace backup", &["sqlite"])
        .pick_file()
        .await
        .map(|file| file.path().to_path_buf())
}

#[cfg(not(windows))]
async fn open_dialog(_window: &tauri::WebviewWindow) -> Option<PathBuf> {
    None
}

/// Saves a backup where the user chooses. Returns where, or `None` if they cancelled.
#[tauri::command]
pub async fn backup_data(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AppState>,
    suggested_name: String,
) -> CommandResult<Option<String>> {
    refuse_while_busy(&state)?;
    let Some(target) = save_dialog(
        &window,
        file_name(&suggested_name, "sqlite"),
        ("AI Workspace backup", "sqlite"),
    )
    .await
    else {
        return Ok(None);
    };
    refuse_while_busy(&state)?;
    lock(&state)?.backup_to(&target)?;
    Ok(Some(target.display().to_string()))
}

/// Saves everything as JSON where the user chooses.
#[tauri::command]
pub async fn export_data(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AppState>,
    suggested_name: String,
) -> CommandResult<Option<String>> {
    let Some(target) = save_dialog(
        &window,
        file_name(&suggested_name, "json"),
        ("JSON", "json"),
    )
    .await
    else {
        return Ok(None);
    };
    let export = lock(&state)?.export_json(env!("CARGO_PKG_VERSION"))?;
    let text = serde_json::to_string_pretty(&export)?;
    let partial = target.with_extension("json.partial");
    std::fs::write(&partial, text)
        .map_err(|error| CommandError(format!("Could not write {}: {error}", partial.display())))?;
    std::fs::rename(&partial, &target)
        .map_err(|error| CommandError(format!("Could not write {}: {error}", target.display())))?;
    Ok(Some(target.display().to_string()))
}

/// Lets the user pick a backup and describes it; nothing changes until they confirm.
#[tauri::command]
pub async fn choose_backup(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> CommandResult<Option<BackupInfo>> {
    let Some(path) = open_dialog(&window).await else {
        return Ok(None);
    };
    let info = inspect_backup(&path)?;
    *state
        .data
        .chosen
        .lock()
        .map_err(|_| CommandError("Try again.".into()))? = Some(path);
    Ok(Some(info))
}

/// Replaces NOAH's data with the chosen backup. The data as it was is saved to `backups/` first.
/// Returns where that copy is.
#[tauri::command]
pub fn restore_backup(state: tauri::State<'_, AppState>) -> CommandResult<String> {
    refuse_while_busy(&state)?;
    let Some(backup) = state
        .data
        .chosen
        .lock()
        .map_err(|_| CommandError("Try again.".into()))?
        .take()
    else {
        return fail("Choose a backup first.");
    };
    let live = state.data_dir.join("noah.sqlite");
    let safety = state
        .data_dir
        .join("backups")
        .join(format!("noah-before-restore-{}.sqlite", stamp()));
    let mut store = lock(&state)?;
    let restored = restore(&mut store, &backup, &live, &safety);
    // The CLIs follow the accounts chosen in the data now in use.
    if let Ok(mut homes) = state.accounts.lock() {
        homes.clear();
    }
    crate::accounts::apply_all(&store, &state.accounts, &state.data_dir);
    restored?;
    Ok(safety.display().to_string())
}

/// Holds the store's lock throughout, so nothing can use the database while it is replaced.
fn restore(store: &mut Store, backup: &Path, live: &Path, safety: &Path) -> CommandResult<()> {
    inspect_backup(backup)?;
    store.backup_to(safety)?;
    // Closing the connection lets the file be replaced.
    *store = Store::open_in_memory()?;
    match replace_with_backup(backup, live) {
        Ok(()) => {
            *store = Store::open(live)?;
            Ok(())
        }
        Err(error) => {
            // Nothing was replaced: carry on with the data as it was.
            *store = Store::open(live)?;
            Err(error.into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suggested_names_keep_safe_characters_only() {
        assert_eq!(
            file_name("noah-backup-2026-12-19", "sqlite"),
            "noah-backup-2026-12-19.sqlite"
        );
        assert_eq!(file_name("..\\..\\Windows\\x", "json"), "Windowsx.json");
        assert_eq!(file_name("", "json"), "noah.json");
    }

    #[test]
    fn a_restore_keeps_the_data_it_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("noah.sqlite");
        let mut store = Store::open(&live).unwrap();
        let backup = dir.path().join("empty.sqlite");
        store.backup_to(&backup).unwrap();
        store
            .create_session(&noah_store::NewSession {
                id: "later",
                project_path: "C:/a",
                requirement: "Made after the backup",
                workflow_name: None,
                workflow: None,
            })
            .unwrap();
        let safety = dir.path().join("backups").join("before.sqlite");
        restore(&mut store, &backup, &live, &safety).unwrap();
        assert!(store.session("later").unwrap().is_none());
        assert_eq!(inspect_backup(&safety).unwrap().runs, 1);

        // A file that is not a backup changes nothing.
        let junk = dir.path().join("junk.sqlite");
        std::fs::write(&junk, "x").unwrap();
        assert!(restore(&mut store, &junk, &live, &dir.path().join("b2.sqlite")).is_err());
        assert_eq!(store.sessions(None, 10).unwrap().len(), 0);
        assert!(
            store.schema_version().unwrap() > 0,
            "the store is still open on the file"
        );
    }
}
