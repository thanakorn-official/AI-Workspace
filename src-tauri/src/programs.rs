//! Opens the NOAH programs that do what AI Workspace leaves to them: NOAH connects AI providers and
//! installs programs, and Chat answers questions that belong to no project.

use crate::{CommandError, CommandResult};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;
use ts_rs::TS;

const NOAH_PAGE: &str = "https://github.com/thanakorn-official/NOAH/releases/latest";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum NoahProgram {
    Noah,
    Chat,
}

/// What was opened, so the window can say what is left to do.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum Opened {
    /// The program that was asked for.
    Program,
    /// It is not installed; NOAH, which can install it, was opened.
    Noah,
    /// NOAH is not installed either; its download page was opened.
    Page,
}

/// Where the installers put the programs, below the user's local application data.
fn find(local: &Path, program: NoahProgram) -> Option<(Opened, PathBuf)> {
    let noah = local.join("NOAH").join("noah-hub.exe");
    // It was called "NOAH Chat" until 1.0.2, and a copy from then is updated where it is.
    let chat = ["Chat", "NOAH Chat"].map(|folder| local.join(folder).join("noah-chat.exe"));
    let chat = chat.into_iter().find(|exe| exe.is_file());
    let (asked, instead) = match program {
        NoahProgram::Noah => (Some(noah), None),
        NoahProgram::Chat => (chat, Some(noah)),
    };
    if let Some(exe) = asked.filter(|exe| exe.is_file()) {
        return Some((Opened::Program, exe));
    }
    instead
        .filter(|exe| exe.is_file())
        .map(|exe| (Opened::Noah, exe))
}

#[tauri::command(async)]
pub fn open_noah_program(program: NoahProgram) -> CommandResult<Opened> {
    let found = std::env::var_os("LOCALAPPDATA")
        .filter(|local| !local.is_empty())
        .and_then(|local| find(Path::new(&local), program));
    let (opened, mut command) = match found {
        Some((opened, exe)) => (opened, Command::new(exe)),
        None => {
            let mut browser = Command::new("explorer.exe");
            browser.arg(NOAH_PAGE);
            (Opened::Page, browser)
        }
    };
    command
        .spawn()
        .map(|_| opened)
        .map_err(|error| CommandError(format!("The program could not be opened: {error}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_opens_itself_or_noah_which_can_install_it() {
        let folder = tempfile::tempdir().unwrap();
        let local = folder.path();
        assert_eq!(find(local, NoahProgram::Chat), None);
        assert_eq!(find(local, NoahProgram::Noah), None);

        let put = |folder: &str, exe: &str| {
            std::fs::create_dir_all(local.join(folder)).unwrap();
            let exe = local.join(folder).join(exe);
            std::fs::write(&exe, "").unwrap();
            exe
        };
        let noah = put("NOAH", "noah-hub.exe");
        let found = |program| find(local, program).unwrap();
        assert_eq!(found(NoahProgram::Chat), (Opened::Noah, noah.clone()));
        assert_eq!(found(NoahProgram::Noah), (Opened::Program, noah));

        let chat = put("NOAH Chat", "noah-chat.exe");
        assert_eq!(found(NoahProgram::Chat), (Opened::Program, chat));
        let chat = put("Chat", "noah-chat.exe");
        assert_eq!(found(NoahProgram::Chat), (Opened::Program, chat));
    }
}
