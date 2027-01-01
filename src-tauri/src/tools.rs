//! Terminals and programs the user opens from a project, in its folder, and which of them are still open.
//!
//! Only the user's press opens one. The window names a tool by the id it was given here, never a file or arguments.
//! A program often hands over to one that runs already, so what is open is told by its window, not by the process that
//! was started: the first new window that fits belongs to the press.

use crate::runs::known_project;
use crate::{AppState, CommandError, CommandResult, fail, lock};
use noah_kit::apps::{self, App};
use noah_kit::windows_open::{self, Window};
use noah_providers::console;
use noah_store::Store;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use ts_rs::TS;

pub const EVENT: &str = "noah://tools";
const OWN_KEY: &str = "tools.own";
const OPEN_KEY: &str = "tools.open";
/// More programs of the user's own than this nobody finds anything in.
const MOST_OWN: usize = 24;

/// How often is looked while a window is on its way, and later.
const SOON: Duration = Duration::from_millis(300);
const LATER: Duration = Duration::from_millis(1500);
/// After this, a program that was running already has come to the front.
const HANDED_OVER: Duration = Duration::from_secs(3);
/// After this, no window will come.
const GIVE_UP: Duration = Duration::from_secs(30);
/// As long as this, a first window may still be followed by the real one.
const YOUNG: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum ToolKind {
    Terminal,
    Program,
}

/// Something that can be opened from a project.
#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Tool {
    id: String,
    name: String,
    kind: ToolKind,
    /// The user took it from the Start menu. It opens as it does from there, not in the folder.
    own: bool,
    /// The address of its picture.
    picture: Option<String>,
}

/// Something that was opened and still is.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct OpenTool {
    key: u32,
    tool: String,
    name: String,
    project: String,
    since: String,
    /// What its window says, once there is one.
    title: Option<String>,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ToolsEvent {
    open: Vec<OpenTool>,
    /// The names of those that were started and never showed a window.
    unseen: Vec<String>,
}

/// A program of the Start menu.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct StartApp {
    path: String,
    name: String,
}

enum How {
    /// A console of its own that starts in the folder.
    Console,
    /// With these arguments; `{}` stands for the folder.
    With(&'static [&'static str]),
}

struct Known {
    id: &'static str,
    name: &'static str,
    kind: ToolKind,
    /// Where installers put it: a variable of the environment and the way from there.
    at: &'static [(&'static str, &'static str)],
    how: How,
}

const LOCAL: &str = "LOCALAPPDATA";
const FILES: &str = "ProgramFiles";
const FILES_X86: &str = "ProgramFiles(x86)";
const WINDOWS: &str = "SystemRoot";

const KNOWN: &[Known] = &[
    Known {
        id: "windows-terminal",
        name: "Windows Terminal",
        kind: ToolKind::Terminal,
        at: &[(LOCAL, r"Microsoft\WindowsApps\wt.exe")],
        how: How::With(&["-w", "new", "-d", "{}"]),
    },
    Known {
        id: "pwsh",
        name: "PowerShell 7",
        kind: ToolKind::Terminal,
        at: &[
            (FILES, r"PowerShell\7\pwsh.exe"),
            (LOCAL, r"Microsoft\WindowsApps\pwsh.exe"),
        ],
        how: How::Console,
    },
    Known {
        id: "powershell",
        name: "Windows PowerShell",
        kind: ToolKind::Terminal,
        at: &[(WINDOWS, r"System32\WindowsPowerShell\v1.0\powershell.exe")],
        how: How::Console,
    },
    Known {
        id: "cmd",
        name: "Command Prompt",
        kind: ToolKind::Terminal,
        at: &[(WINDOWS, r"System32\cmd.exe")],
        how: How::Console,
    },
    Known {
        id: "git-bash",
        name: "Git Bash",
        kind: ToolKind::Terminal,
        at: &[
            (FILES, r"Git\git-bash.exe"),
            (LOCAL, r"Programs\Git\git-bash.exe"),
            (FILES_X86, r"Git\git-bash.exe"),
        ],
        how: How::With(&["--cd={}"]),
    },
    Known {
        id: "vscode",
        name: "Visual Studio Code",
        kind: ToolKind::Program,
        at: &[
            (LOCAL, r"Programs\Microsoft VS Code\Code.exe"),
            (FILES, r"Microsoft VS Code\Code.exe"),
        ],
        how: How::With(&["{}"]),
    },
    Known {
        id: "vscode-insiders",
        name: "VS Code Insiders",
        kind: ToolKind::Program,
        at: &[(
            LOCAL,
            r"Programs\Microsoft VS Code Insiders\Code - Insiders.exe",
        )],
        how: How::With(&["{}"]),
    },
    Known {
        id: "cursor",
        name: "Cursor",
        kind: ToolKind::Program,
        at: &[
            (LOCAL, r"Programs\cursor\Cursor.exe"),
            (FILES, r"cursor\Cursor.exe"),
        ],
        how: How::With(&["{}"]),
    },
    Known {
        id: "windsurf",
        name: "Windsurf",
        kind: ToolKind::Program,
        at: &[(LOCAL, r"Programs\Windsurf\Windsurf.exe")],
        how: How::With(&["{}"]),
    },
    Known {
        id: "zed",
        name: "Zed",
        kind: ToolKind::Program,
        at: &[(LOCAL, r"Programs\Zed\Zed.exe")],
        how: How::With(&["{}"]),
    },
    Known {
        id: "sublime",
        name: "Sublime Text",
        kind: ToolKind::Program,
        at: &[(FILES, r"Sublime Text\sublime_text.exe")],
        how: How::With(&["{}"]),
    },
    Known {
        id: "android-studio",
        name: "Android Studio",
        kind: ToolKind::Program,
        at: &[(FILES, r"Android\Android Studio\bin\studio64.exe")],
        how: How::With(&["{}"]),
    },
    Known {
        id: "explorer",
        name: "File Explorer",
        kind: ToolKind::Program,
        at: &[(WINDOWS, "explorer.exe")],
        how: How::With(&["{}"]),
    },
];

/// Windows may show any console in one of these instead of its own.
const CONSOLES: &[&str] = &["windowsterminal.exe", "openconsole.exe", "conhost.exe"];

impl Known {
    fn file(&self, var: impl Fn(&str) -> Option<PathBuf>) -> Option<PathBuf> {
        let all = self.at.iter();
        all.filter_map(|(from, way)| Some(var(from)?.join(way)))
            // The Store puts links there that lead nowhere by themselves, but Windows starts them.
            .find(|file| file.symlink_metadata().is_ok())
    }

    fn command(&self, file: &Path, folder: &Path) -> Command {
        let mut command = Command::new(file);
        command.current_dir(folder);
        // Started from a terminal of VS Code, this program has it, and every editor of that kind would be Node instead.
        command.env_remove("ELECTRON_RUN_AS_NODE");
        match self.how {
            How::Console => {}
            How::With(arguments) => {
                let folder = folder.to_string_lossy();
                // Windows Terminal takes a semicolon for the end of a command.
                let folder = match self.id {
                    "windows-terminal" => folder.replace(';', r"\;"),
                    _ => folder.into_owned(),
                };
                command.args(arguments.iter().map(|one| one.replace("{}", &folder)));
            }
        }
        command
    }

    /// The names of the files its window may belong to.
    fn files(&self, file: &Path) -> Vec<String> {
        let mut files = vec![name_of(&file.to_string_lossy())];
        match self.id {
            "windows-terminal" => files.push("windowsterminal.exe".into()),
            // Its installer asks whether it has a window of its own or the console of Windows.
            "git-bash" => files.extend(["mintty.exe", "bash.exe", "cmd.exe"].map(String::from)),
            _ => {}
        }
        if matches!(self.how, How::Console) || self.id == "git-bash" {
            files.extend(CONSOLES.iter().map(|one| (*one).to_owned()));
        }
        files
    }
}

fn name_of(path: &str) -> String {
    path.rsplit(['\\', '/'])
        .next()
        .unwrap_or_default()
        .to_lowercase()
}

fn variable(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// How to tell the window of what was started.
#[derive(Clone, Debug, Default)]
struct Mark {
    /// One of these files, in small letters.
    files: Vec<String>,
    /// Or the program that the Start menu knows by this path. Where windows do not say that, the first new one of a
    /// process that had none fits as well.
    app: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Found {
    id: String,
    process: u32,
}

#[derive(Clone, Debug)]
struct Entry {
    key: u32,
    tool: String,
    name: String,
    project: String,
    since: String,
    mark: Mark,
    window: Option<Found>,
    title: Option<String>,
    /// What was there before it. None for those of an earlier start of this program.
    start: Option<(Instant, Vec<Found>)>,
}

/// An entry as it is kept while this program is closed.
#[derive(Debug, Serialize, Deserialize)]
struct Kept {
    tool: String,
    name: String,
    project: String,
    since: String,
    window: Found,
}

impl Entry {
    fn is_new(&self, window: &Window) -> bool {
        (self.start.as_ref())
            .is_some_and(|(_, before)| before.iter().all(|one| one.id != window.id))
    }

    /// Surely its window.
    fn is_its(&self, window: &Window, app_of: impl Fn(&str) -> Option<String>) -> bool {
        match &self.mark.app {
            None => self.mark.files.contains(&name_of(&window.path)),
            Some(app) => {
                window.path == *app
                    || app_of(&window.id).is_some_and(|known_as| apps::app(&known_as) == *app)
            }
        }
    }

    /// A window that was there before can be the one: programs bring their open window to the front. A console never
    /// goes into another one, which has someone else's work in it. Only Windows Terminal takes it in as a tab.
    fn may_hand_over_to(&self, window: &Window) -> bool {
        let is_console = self.mark.files.iter().any(|file| file == "conhost.exe");
        !is_console || name_of(&window.path) == "windowsterminal.exe"
    }

    /// For a program of the Start menu whose windows do not say what they belong to.
    fn may_be_its(&self, window: &Window) -> bool {
        let (Some(_), Some((_, before))) = (&self.mark.app, &self.start) else {
            return false;
        };
        before.iter().all(|one| one.process != window.process)
    }

    fn take(&mut self, window: &Window) {
        self.window = Some(Found {
            id: window.id.clone(),
            process: window.process,
        });
        self.title = Some(window.title.clone());
    }
}

/// Brings what is known up to date with the windows there are, the front one first. Gives back the names of those
/// that were started and never showed one.
fn settle(
    entries: &mut Vec<Entry>,
    windows: &[Window],
    now: Instant,
    app_of: impl Fn(&str) -> Option<String>,
) -> Vec<String> {
    let windows: Vec<&Window> = (windows.iter())
        .filter(|window| window.process != std::process::id())
        .collect();
    let mut taken: HashSet<String> = (entries.iter())
        .filter_map(|entry| Some(entry.window.as_ref()?.id.clone()))
        .collect();
    let mut unseen = Vec::new();
    entries.retain_mut(|entry| {
        let age = (entry.start.as_ref()).map(|(since, _)| now.duration_since(*since));
        let free = |window: &&&Window| !taken.contains(&window.id);
        if let Some(had) = entry.window.clone() {
            let same = |window: &&&Window| window.id == had.id && window.process == had.process;
            if let Some(window) = windows.iter().find(same) {
                entry.title = Some(window.title.clone());
                return true;
            }
            // What a program shows while it starts is followed by its real window.
            let next = (windows.iter().filter(free))
                .find(|window| window.process == had.process && entry.is_new(window));
            return match next.filter(|_| age.is_some_and(|age| age < YOUNG)) {
                Some(window) => {
                    taken.insert(window.id.clone());
                    entry.take(window);
                    true
                }
                None => false,
            };
        }
        let Some(age) = age else { return false };
        let new = || (windows.iter().filter(free)).filter(|window| entry.is_new(window));
        let mut found = (new().find(|window| entry.is_its(window, &app_of)))
            .or_else(|| new().find(|window| entry.may_be_its(window)));
        if found.is_none() && age > HANDED_OVER {
            // No new window: one that was there before came to the front with the folder.
            let front = windows.iter().find(|window| window.front);
            found = front
                .filter(|window| entry.is_its(window, &app_of) && entry.may_hand_over_to(window));
            if found.is_some_and(|window| taken.contains(&window.id)) {
                return false;
            }
        }
        if let Some(window) = found {
            taken.insert(window.id.clone());
            entry.take(window);
            return true;
        }
        if age > GIVE_UP {
            unseen.push(entry.name.clone());
            return false;
        }
        true
    });
    unseen
}

#[derive(Default)]
struct Open {
    entries: Vec<Entry>,
    last: u32,
    watching: bool,
}

#[derive(Default)]
pub struct ToolsState {
    open: Mutex<Open>,
    /// Each picture is drawn once.
    pictures: Mutex<HashMap<String, Option<String>>>,
}

fn held<T>(what: &Mutex<T>) -> MutexGuard<'_, T> {
    what.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl Open {
    fn told(&self) -> Vec<OpenTool> {
        let all = self.entries.iter().rev();
        all.map(|entry| OpenTool {
            key: entry.key,
            tool: entry.tool.clone(),
            name: entry.name.clone(),
            project: entry.project.clone(),
            since: entry.since.clone(),
            title: entry.title.clone(),
        })
        .collect()
    }

    fn kept(&self) -> Vec<Kept> {
        (self.entries.iter())
            .filter_map(|entry| {
                Some(Kept {
                    tool: entry.tool.clone(),
                    name: entry.name.clone(),
                    project: entry.project.clone(),
                    since: entry.since.clone(),
                    window: entry.window.clone()?,
                })
            })
            .collect()
    }

    fn add(&mut self, mut entry: Entry) {
        self.last += 1;
        entry.key = self.last;
        self.entries.push(entry);
    }
}

/// Takes up again what was open when this program was closed.
pub fn resume(app: &AppHandle) {
    let state = app.state::<AppState>();
    let kept: Vec<Kept> = lock(&state)
        .ok()
        .and_then(|store| store.setting(OPEN_KEY).ok()?)
        .unwrap_or_default();
    if kept.is_empty() {
        return;
    }
    let mut open = held(&state.tools.open);
    for one in kept {
        open.add(Entry {
            key: 0,
            tool: one.tool,
            name: one.name,
            project: one.project,
            since: one.since,
            mark: Mark::default(),
            window: Some(one.window),
            title: None,
            start: None,
        });
    }
    settle(
        &mut open.entries,
        &windows_open::all(),
        Instant::now(),
        windows_open::app_of,
    );
    drop(open);
    watch(app);
}

/// Looks after the windows as long as there is one to look after.
fn watch(app: &AppHandle) {
    {
        let state = app.state::<AppState>();
        let mut open = held(&state.tools.open);
        if open.watching {
            return;
        }
        open.watching = true;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let state = app.state::<AppState>();
        let mut told = Vec::new();
        let mut kept: Option<Vec<Found>> = None;
        loop {
            let windows = windows_open::all();
            let (now_open, unseen, pending, keep) = {
                let mut open = held(&state.tools.open);
                let now = Instant::now();
                let unseen = settle(&mut open.entries, &windows, now, windows_open::app_of);
                let pending = open.entries.iter().any(|entry| entry.window.is_none());
                open.watching = !open.entries.is_empty();
                (open.told(), unseen, pending, open.kept())
            };
            let found: Vec<Found> = keep.iter().map(|one| one.window.clone()).collect();
            if kept.as_ref() != Some(&found) {
                if let Ok(store) = lock(&state) {
                    let _ = store.set_setting(OPEN_KEY, &keep);
                }
                kept = Some(found);
            }
            let done = now_open.is_empty();
            if now_open != told || !unseen.is_empty() || done {
                let open = now_open.clone();
                let _ = app.emit(EVENT, ToolsEvent { open, unseen });
                told = now_open;
            }
            if done {
                return;
            }
            std::thread::sleep(if pending { SOON } else { LATER });
        }
    });
}

fn own(store: &Store) -> CommandResult<Vec<StartApp>> {
    Ok(store.setting(OWN_KEY)?.unwrap_or_default())
}

impl ToolsState {
    fn picture(&self, path: &str) -> Option<String> {
        if let Some(picture) = held(&self.pictures).get(path) {
            return picture.clone();
        }
        let picture = apps::draw(path).map(|picture| apps::address(&picture));
        held(&self.pictures).insert(path.to_owned(), picture.clone());
        picture
    }
}

fn all(state: &AppState) -> CommandResult<Vec<Tool>> {
    let own = own(&*lock(state)?)?;
    let known = (KNOWN.iter()).filter_map(|known| Some((known, known.file(variable)?)));
    let known = known.map(|(known, file)| Tool {
        id: known.id.into(),
        name: known.name.into(),
        kind: known.kind,
        own: false,
        picture: state.tools.picture(&file.to_string_lossy()),
    });
    let own = own.into_iter().map(|app| Tool {
        picture: state.tools.picture(&app.path),
        id: app.path,
        name: app.name,
        kind: ToolKind::Program,
        own: true,
    });
    Ok(known.chain(own).collect())
}

#[tauri::command(async)]
pub fn list_tools(state: tauri::State<'_, AppState>) -> CommandResult<Vec<Tool>> {
    all(&state)
}

#[tauri::command(async)]
pub fn start_menu_apps() -> Vec<StartApp> {
    let all = apps::apps().into_iter();
    all.map(|App { path, name }| StartApp { path, name })
        .collect()
}

/// Keeps the programs the user ticked. Only what the Start menu has now, or what was kept before, can be.
#[tauri::command(async)]
pub fn save_own_tools(
    state: tauri::State<'_, AppState>,
    paths: Vec<String>,
) -> CommandResult<Vec<Tool>> {
    let mut known = start_menu_apps();
    let store = lock(&state)?;
    known.extend(own(&store)?);
    let chosen = chosen(&known, &paths)?;
    store.set_setting(OWN_KEY, &chosen)?;
    drop(store);
    all(&state)
}

fn chosen(known: &[StartApp], paths: &[String]) -> CommandResult<Vec<StartApp>> {
    let mut chosen: Vec<StartApp> = Vec::new();
    for path in paths {
        let Some(app) = known.iter().find(|app| app.path == *path) else {
            return fail("This program is not in the Start menu any more.");
        };
        if !chosen.contains(app) {
            chosen.push(app.clone());
        }
    }
    if chosen.len() > MOST_OWN {
        return fail("Choose up to 24 programs.");
    }
    Ok(chosen)
}

#[tauri::command(async)]
pub fn open_tools(state: tauri::State<'_, AppState>) -> Vec<OpenTool> {
    held(&state.tools.open).told()
}

/// Opens a tool for a project the user added.
#[tauri::command(async)]
pub fn open_tool(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    project: String,
    id: String,
) -> CommandResult<Vec<OpenTool>> {
    let (folder, own) = {
        let store = lock(&state)?;
        (known_project(&store, &project)?, own(&store)?)
    };
    let mut tool = prepared(&folder, &own, &id)?;
    let before = windows_open::all();
    console::start(&mut tool.command)
        .map_err(|error| CommandError(format!("The program could not be opened: {error}")))?;
    held(&state.tools.open).add(Entry {
        key: 0,
        tool: id,
        name: tool.name,
        project,
        since: noah_store::now(),
        mark: tool.mark,
        window: None,
        title: None,
        start: Some((
            Instant::now(),
            (before.into_iter())
                .map(|Window { id, process, .. }| Found { id, process })
                .collect(),
        )),
    });
    watch(&app);
    Ok(held(&state.tools.open).told())
}

/// What is opened, and how its window is told.
struct Prepared {
    name: String,
    mark: Mark,
    command: Command,
}

fn prepared(folder: &Path, own: &[StartApp], id: &str) -> CommandResult<Prepared> {
    if let Some(known) = KNOWN.iter().find(|known| known.id == id) {
        let Some(file) = known.file(variable) else {
            return fail("This program is not installed any more.");
        };
        let files = known.files(&file);
        let command = known.command(&file, folder);
        return Ok(Prepared {
            name: known.name.into(),
            mark: Mark { files, app: None },
            command,
        });
    }
    let Some(app) = own.iter().find(|app| app.path == id) else {
        return fail("Choose a program from the list.");
    };
    if !apps::is_there(&app.path) {
        return fail("This program is not installed any more.");
    }
    let mut command = Command::new("explorer.exe");
    command.arg(&app.path);
    let mark = Mark {
        files: Vec::new(),
        app: Some(app.path.clone()),
    };
    Ok(Prepared {
        name: app.name.clone(),
        mark,
        command,
    })
}

fn window_of(state: &AppState, key: u32) -> CommandResult<String> {
    let open = held(&state.tools.open);
    let entry = open.entries.iter().find(|entry| entry.key == key);
    // A number that Windows gave to another window since is not this one any more.
    let window = entry.and_then(|entry| entry.window.clone());
    match window.filter(|found| {
        (windows_open::all().iter()).any(|one| one.id == found.id && one.process == found.process)
    }) {
        Some(found) => Ok(found.id),
        None => fail("This window is closed already."),
    }
}

#[tauri::command(async)]
pub fn show_open_tool(state: tauri::State<'_, AppState>, key: u32) -> CommandResult<()> {
    windows_open::show(&window_of(&state, key)?);
    Ok(())
}

/// Asks the window to close, as its own X does: a program with unsaved work still asks.
#[tauri::command(async)]
pub fn close_open_tool(state: tauri::State<'_, AppState>, key: u32) -> CommandResult<()> {
    if windows_open::close(&window_of(&state, key)?) {
        return Ok(());
    }
    fail("Windows did not let AI Workspace close this program. Close it in its own window.")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(id: &str, process: u32, path: &str) -> Window {
        Window {
            id: id.into(),
            title: format!("window {id}"),
            front: false,
            small: false,
            path: path.into(),
            process,
        }
    }

    fn front(mut window: Window) -> Window {
        window.front = true;
        window
    }

    fn entry(mark: Mark, start: Instant, before: &[Window]) -> Entry {
        let before = before.iter().map(|one| Found {
            id: one.id.clone(),
            process: one.process,
        });
        Entry {
            key: 1,
            tool: "code".into(),
            name: "Code".into(),
            project: r"C:\work".into(),
            since: String::new(),
            mark,
            window: None,
            title: None,
            start: Some((start, before.collect())),
        }
    }

    fn files(name: &str) -> Mark {
        Mark {
            files: vec![name.into()],
            app: None,
        }
    }

    fn silent(_: &str) -> Option<String> {
        None
    }

    fn holds(entries: &[Entry]) -> Vec<Option<&str>> {
        let windows = entries.iter().map(|entry| entry.window.as_ref());
        windows.map(|found| Some(found?.id.as_str())).collect()
    }

    const CODE: &str = r"C:\Programs\Code.exe";

    #[test]
    fn a_new_window_of_the_program_is_the_one_that_was_opened() {
        let start = Instant::now();
        let old = window("1", 10, CODE);
        let mut all = vec![entry(files("code.exe"), start, std::slice::from_ref(&old))];
        // An older window of the same program, and a new one of another, are not it.
        let other = window("2", 11, r"C:\Programs\notes.exe");
        assert!(settle(&mut all, &[other.clone(), old.clone()], start, silent).is_empty());
        assert_eq!(holds(&all), [None]);
        let new = window("3", 10, CODE);
        settle(&mut all, &[other, old.clone(), new], start, silent);
        assert_eq!(holds(&all), [Some("3")]);
        assert_eq!(all[0].title.as_deref(), Some("window 3"));
        // Closed long after: gone, and the older one does not take its place.
        settle(&mut all, &[old], start + YOUNG * 2, silent);
        assert!(all.is_empty());
    }

    #[test]
    fn a_first_window_is_followed_by_the_real_one() {
        let start = Instant::now();
        let mut all = vec![entry(files("studio.exe"), start, &[])];
        settle(&mut all, &[window("1", 5, r"C:\studio.exe")], start, silent);
        settle(&mut all, &[window("2", 5, r"C:\studio.exe")], start, silent);
        assert_eq!(holds(&all), [Some("2")]);
    }

    #[test]
    fn two_presses_are_two_windows() {
        let start = Instant::now();
        let mut all = vec![
            entry(files("code.exe"), start, &[]),
            entry(files("code.exe"), start, &[]),
        ];
        let windows = [window("1", 10, CODE), window("2", 10, CODE)];
        settle(&mut all, &windows, start, silent);
        assert_eq!(holds(&all), [Some("1"), Some("2")]);
    }

    #[test]
    fn a_program_that_ran_already_comes_to_the_front() {
        let start = Instant::now();
        let old = front(window("1", 10, CODE));
        let fresh = || entry(files("code.exe"), start, std::slice::from_ref(&old));
        let mut all = vec![fresh()];
        settle(&mut all, std::slice::from_ref(&old), start, silent);
        assert_eq!(holds(&all), [None]);
        let later = start + HANDED_OVER * 2;
        settle(&mut all, std::slice::from_ref(&old), later, silent);
        assert_eq!(holds(&all), [Some("1")]);
        // Pressed again: it is in the list already.
        all.push(fresh());
        settle(&mut all, std::slice::from_ref(&old), later, silent);
        assert_eq!(holds(&all), [Some("1")]);
    }

    #[test]
    fn a_console_is_never_taken_for_another_one() {
        let start = Instant::now();
        let later = start + HANDED_OVER * 2;
        let found = |path: &str| {
            let old = front(window("1", 10, path));
            let mut mark = files("cmd.exe");
            mark.files
                .extend(CONSOLES.iter().map(|file| (*file).into()));
            let mut all = vec![entry(mark, start, std::slice::from_ref(&old))];
            settle(&mut all, &[old], later, silent);
            holds(&all)[0].is_some()
        };
        assert!(!found(r"C:\Windows\System32\cmd.exe"));
        assert!(found(r"C:\Apps\WindowsTerminal.exe"));
    }

    #[test]
    fn what_never_shows_a_window_is_said_once() {
        let start = Instant::now();
        let mut all = vec![entry(files("code.exe"), start, &[])];
        let late = start + GIVE_UP * 2;
        assert_eq!(settle(&mut all, &[], late, silent), ["Code"]);
        assert!(all.is_empty());
    }

    #[test]
    fn a_program_of_the_start_menu_is_known_by_its_name_or_by_being_new() {
        let start = Instant::now();
        let mark = || Mark {
            files: Vec::new(),
            app: Some(apps::app("Notes")),
        };
        let old = window("1", 10, r"C:\old.exe");
        let named = window("3", 12, r"C:\host.exe");
        let says = |id: &str| (id == "3").then(|| "Notes".to_owned());
        let windows = [window("2", 11, r"C:\new.exe"), old.clone(), named];
        let before = std::slice::from_ref(&old);
        let mut all = vec![entry(mark(), start, before)];
        settle(&mut all, &windows, start, says);
        assert_eq!(holds(&all), [Some("3")]);
        let mut all = vec![entry(mark(), start, before)];
        // Another window of a program that had one before tells nothing.
        settle(&mut all, &[window("4", 10, r"C:\old.exe")], start, silent);
        assert_eq!(holds(&all), [None]);
        settle(&mut all, &windows, start, silent);
        assert_eq!(holds(&all), [Some("2")]);
    }

    #[test]
    fn what_was_open_before_this_program_started_stays_only_with_the_same_process() {
        let now = Instant::now();
        let kept = |process| {
            let mut entry = entry(Mark::default(), now, &[]);
            entry.start = None;
            entry.window = Some(Found {
                id: "1".into(),
                process,
            });
            entry
        };
        let mut all = vec![kept(10), kept(11)];
        settle(&mut all, &[window("1", 10, CODE)], now, silent);
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].title.as_deref(), Some("window 1"));
    }

    fn words(command: &Command) -> Vec<String> {
        let all = command.get_args();
        all.map(|one| one.to_string_lossy().into_owned()).collect()
    }

    #[test]
    fn each_gets_the_folder_as_it_wants_it() {
        let known = |id: &str| KNOWN.iter().find(|known| known.id == id).unwrap();
        let folder = Path::new(r"C:\my work;x");
        let command = |id: &str| known(id).command(Path::new("a.exe"), folder);
        let terminal = command("windows-terminal");
        assert_eq!(words(&terminal), ["-w", "new", "-d", r"C:\my work\;x"]);
        assert_eq!(words(&command("git-bash")), [r"--cd=C:\my work;x"]);
        assert_eq!(words(&command("vscode")), [r"C:\my work;x"]);
        let cmd = command("cmd");
        assert!(words(&cmd).is_empty());
        assert_eq!(cmd.get_current_dir(), Some(folder));
        assert!(known("cmd").files(Path::new(r"C:\cmd.exe")).len() > 1);
    }

    #[test]
    fn only_what_is_installed_is_offered() {
        let folder = tempfile::tempdir().unwrap();
        let at = |_: &str| Some(folder.path().to_owned());
        assert!(KNOWN.iter().all(|known| known.file(at).is_none()));
        std::fs::write(folder.path().join("explorer.exe"), "").unwrap();
        let found: Vec<_> = (KNOWN.iter())
            .filter(|known| known.file(at).is_some())
            .map(|known| known.id)
            .collect();
        assert_eq!(found, ["explorer"]);
        let ids: HashSet<_> = KNOWN.iter().map(|known| known.id).collect();
        assert_eq!(ids.len(), KNOWN.len());
    }

    #[test]
    fn only_programs_from_a_list_can_be_opened_or_kept() {
        let app = |path: &str| StartApp {
            path: path.into(),
            name: path.into(),
        };
        let known = [app("a"), app("b")];
        let paths = |all: &[&str]| all.iter().map(|one| (*one).to_owned()).collect::<Vec<_>>();
        assert_eq!(
            chosen(&known, &paths(&["b", "b"])).unwrap(),
            [known[1].clone()]
        );
        assert!(chosen(&known, &paths(&[r"C:\evil.exe"])).is_err());
        let folder = Path::new(r"C:\");
        assert!(prepared(folder, &known, r"C:\Windows\System32\calc.exe").is_err());
        assert!(prepared(folder, &[], "a").is_err());
    }

    /// Opens real windows, so only where nobody works: `quiet.ps1`, or a computer of GitHub.
    #[test]
    #[ignore = "opens windows"]
    fn real_terminals_are_found_and_closed() {
        let folder = tempfile::tempdir().unwrap();
        for id in ["cmd", "powershell", "git-bash", "explorer"] {
            let Ok(mut tool) = prepared(folder.path(), &[], id) else {
                println!("{id}: not here");
                continue;
            };
            let name = tool.name.clone();
            let mut all = vec![entry(
                tool.mark.clone(),
                Instant::now(),
                &windows_open::all(),
            )];
            let mut child = console::start(&mut tool.command).unwrap();
            let until = Instant::now() + Duration::from_secs(15);
            while all.iter().any(|entry| entry.window.is_none()) && Instant::now() < until {
                std::thread::sleep(SOON);
                settle(
                    &mut all,
                    &windows_open::all(),
                    Instant::now(),
                    windows_open::app_of,
                );
            }
            let found = all[0].window.clone();
            println!("{name}: {found:?} {:?}", all[0].title);
            if found.is_none() {
                println!("{:#?}", windows_open::all());
            }
            let found = found.expect("no window");
            assert!(windows_open::close(&found.id));
            let is_there = || windows_open::all().iter().any(|one| one.id == found.id);
            let until = Instant::now() + Duration::from_secs(15);
            while is_there() && Instant::now() < until {
                std::thread::sleep(SOON);
            }
            assert!(!is_there(), "{name} is still open");
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}
