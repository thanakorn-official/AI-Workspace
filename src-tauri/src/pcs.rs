//! Working on one project from several PCs. The PCs that have the same key find each other; each
//! shows the projects its user shares, and brings its own copy up to date when the user asks.
//!
//! What another PC sends is taken in only by a command of this window. This PC answers questions
//! about shared projects and never changes anything because of one.

use std::io::ErrorKind;
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use noah_core::project_key;
use noah_core::setup::ProjectSetup;
use noah_core::shared::{NoteDraft, tidy};
use noah_gitops::{Git, PartPull, Prefer, PullUndo, Pulled, Standing};
use noah_peers::{
    Answer, Doing, FarNote, FarProject, Host, Key, Line, Look, Offer, Peer, Peers, Question, Reply,
};
use noah_store::{NewNote, NoteFile, ProjectRow, Store};
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};
use ts_rs::TS;

use crate::runs::{add_project, choose_folder, known_project};
use crate::{AppState, CommandError, CommandResult, fail, lock, projects, setup};

/// Sent when a PC comes or goes, and when this PC's own connection changes.
pub const PCS_EVENT: &str = "noah://pcs";
const SHARED_KEY: &str = "projects.shared";
const NOT_SHARED: &str = "That project is not shared on the other PC any more.";
const IN_USE: &str = "Another program uses the connection of AI Workspace (ports 45992 and 45993). It may be AI Workspace of another Windows user on this PC. Close it, then turn the connection off and on.";
/// The most a project's memory may hold, as in the Memory view.
const MEMORY_LIMIT: usize = 20_000;

/// How this PC is connected. In a file of its own, so the key is in no backup or export.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
struct Saved {
    on: bool,
    id: String,
    /// Sealed by Windows, so only this user of this PC can read it.
    key: Option<String>,
    addresses: Vec<String>,
}

#[derive(Default)]
pub struct PcsState {
    file: PathBuf,
    saved: Mutex<Saved>,
    peers: Mutex<Option<Peers>>,
    /// Why this PC is not connected although it should be.
    problem: Mutex<Option<String>>,
    /// Projects being brought up to date; runs wait for them.
    pulling: Arc<AtomicUsize>,
}

/// A project that the user's PCs have in common.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SharedProject {
    /// The same on every PC.
    id: String,
    /// The folder on this one.
    path: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UndoRecord {
    from: String,
    at: String,
    undo: PullUndo,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Pc {
    id: String,
    name: String,
    address: String,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Pcs {
    on: bool,
    /// What the other PCs call this one.
    name: String,
    has_key: bool,
    /// Multi-Desk on this PC has a key that can be used here too.
    multi_desk: bool,
    addresses: Vec<String>,
    linked: Vec<Pc>,
    problem: Option<String>,
}

/// A project on another PC.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FarProjectRow {
    pc: Pc,
    id: String,
    name: String,
    /// The folder it has on this PC already.
    here: Option<String>,
    /// A project here with the same name that is not connected to it yet.
    alike: Option<String>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PcStanding {
    pc: Pc,
    /// `None` when it could not be compared; `problem` says why.
    standing: Option<Standing>,
    problem: Option<String>,
    /// What the agents there are working on.
    doing: Option<PcDoing>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PcDoing {
    request: String,
    done: u32,
    tasks: u32,
}

/// How one project is shared, and how it compares with the other PCs.
#[derive(Debug, Clone, Default, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProjectSharing {
    shared: bool,
    /// The connected PCs that have it.
    pcs: Vec<PcStanding>,
    /// The PC it was last brought up to date from, when that can be undone.
    undo_from: Option<String>,
}

/// What one press of the button did.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PullResult {
    /// What came from each PC.
    pulled: Vec<PcPull>,
    /// Files this PC and another one changed in the same place. Nothing came from that PC.
    clash: Option<PcClash>,
    /// PCs that could not be asked, and why.
    problems: Vec<String>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PcPull {
    pc: String,
    parts: Vec<PartPull>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PcClash {
    pc: String,
    files: Vec<String>,
}

fn held<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn this_pc() -> String {
    std::env::var("COMPUTERNAME").unwrap_or_else(|_| "PC".into())
}

/// Multi-Desk's key on this PC. It is sealed for this Windows user, who is the one asking.
fn multi_desk_key() -> Option<Key> {
    let file = PathBuf::from(std::env::var_os("LOCALAPPDATA")?)
        .join("app.noah.multidesk")
        .join("pcs.json");
    let text = std::fs::read_to_string(file).ok()?;
    let settings: serde_json::Value = serde_json::from_str(&text).ok()?;
    sealed_key(&settings)
}

/// The sealed key anywhere in Multi-Desk's settings, whose shape is its own business.
fn sealed_key(settings: &serde_json::Value) -> Option<Key> {
    let settings = settings.as_object()?;
    if let Some(key) = settings.get("key").and_then(|key| key.as_str()) {
        return noah_peers::unseal(key);
    }
    settings.values().find_map(sealed_key)
}

// ----- the projects this PC shares

fn shared(store: &Store) -> CommandResult<Vec<SharedProject>> {
    Ok(store.setting(SHARED_KEY)?.unwrap_or_default())
}

fn shared_id(store: &Store, project: &str) -> CommandResult<Option<String>> {
    let key = project_key(project);
    Ok(shared(store)?
        .into_iter()
        .find(|shared| project_key(&shared.path) == key)
        .map(|shared| shared.id))
}

fn set_shared(store: &Store, project: &str, id: Option<String>) -> CommandResult<()> {
    let key = project_key(project);
    let mut all = shared(store)?;
    // One folder for each id, and one id for each folder.
    all.retain(|other| project_key(&other.path) != key && Some(&other.id) != id.as_ref());
    if let Some(id) = id {
        all.push(SharedProject {
            id,
            path: project.to_string(),
        });
    }
    Ok(store.set_setting(SHARED_KEY, &all)?)
}

/// The folder of a shared project, if it is still one of the user's projects.
fn shared_folder(store: &Store, id: &str) -> CommandResult<PathBuf> {
    let project = shared(store)?.into_iter().find(|shared| shared.id == id);
    let Some(project) = project else {
        return fail(NOT_SHARED);
    };
    known_project(store, &project.path)
}

fn name_of(store: &Store, project: &str) -> CommandResult<String> {
    let key = project_key(project);
    let row = store.projects()?.into_iter();
    let row = row.into_iter().find(|row| project_key(&row.path) == key);
    Ok(row.map(|row| shown_name(&row)).unwrap_or_default())
}

/// The name the user gave a project, or its folder's.
fn shown_name(row: &ProjectRow) -> String {
    let folder = Path::new(&row.path).file_name();
    let folder = folder.map(|name| name.to_string_lossy().into_owned());
    row.name.clone().or(folder).unwrap_or_default()
}

/// The run that is working in a project now.
fn doing(state: &AppState, store: &Store, project: &str) -> CommandResult<Option<Doing>> {
    let Ok(engine) = &state.engine else {
        return Ok(None);
    };
    let runs = store.sessions(Some(project), 50)?;
    let Some(run) = runs.iter().find(|run| engine.is_running(&run.id)) else {
        return Ok(None);
    };
    let tasks = store.tasks(&run.id).unwrap_or_default();
    let done = tasks
        .iter()
        .filter(|task| task.status.is_terminal())
        .count();
    Ok(Some(Doing {
        request: run.requirement.chars().take(300).collect(),
        done: done as u32,
        tasks: tasks.len() as u32,
    }))
}

// ----- answering the other PCs

struct Answers {
    app: tauri::AppHandle,
}

impl Host for Answers {
    fn answer(&self, _: &str, question: Question, reply: &mut Reply) -> Result<(), String> {
        let state = self.app.state::<AppState>();
        answer(&state, question, reply).map_err(|error| error.0)
    }
}

fn answer(state: &AppState, question: Question, reply: &mut Reply) -> CommandResult<()> {
    match question {
        Question::List => {
            let list = {
                let store = lock(state)?;
                let mut list = Vec::new();
                for project in shared(&store)? {
                    if known_project(&store, &project.path).is_ok() {
                        list.push(FarProject {
                            name: name_of(&store, &project.path)?,
                            id: project.id,
                        });
                    }
                }
                list
            };
            Ok(reply.say(&Answer::List(list))?)
        }
        Question::Look { project } => {
            let git = projects::git(state)?;
            let (folder, doing) = {
                let store = lock(state)?;
                let folder = shared_folder(&store, &project)?;
                let doing = doing(state, &store, &folder.display().to_string())?;
                (folder, doing)
            };
            let parts = git.share_look(&folder)?;
            Ok(reply.say(&Answer::Look(Look { parts, doing }))?)
        }
        Question::Get { project, haves } => {
            let git = projects::git(state)?;
            let (folder, mut offer) = {
                let store = lock(state)?;
                let folder = shared_folder(&store, &project)?;
                let path = folder.display().to_string();
                if doing(state, &store, &path)?.is_some() {
                    return fail(
                        "Agents are working on this project on the other PC. Wait until they finish, or pause them there.",
                    );
                }
                (folder, offer(&store, &path)?)
            };
            offer.parts = git.share_offer(&folder)?;
            let parts = offer.parts.clone();
            reply.say(&Answer::Offer(Box::new(offer)))?;
            noah_peers::send_parts(&git, &folder, &parts, &haves, reply)?;
            Ok(())
        }
    }
}

/// What goes with the files: the memory, the agents' notes and the setup.
fn offer(store: &Store, project: &str) -> CommandResult<Offer> {
    let folder = Path::new(project);
    let (notes, _) = noah_engine::sort_shared_notes(folder, store.shared_notes(project)?);
    Ok(Offer {
        name: name_of(store, project)?,
        parts: Vec::new(),
        memory: store.project_memory(project)?,
        // Oldest first, the order they are added in.
        notes: notes
            .into_iter()
            .rev()
            .map(|note| FarNote {
                source: note.source,
                text: note.text,
                files: note
                    .files
                    .into_iter()
                    .map(|file| (file.path, file.hash))
                    .collect(),
            })
            .collect(),
        setup: setup::load(store, project).and_then(|setup| serde_json::to_value(setup).ok()),
    })
}

// ----- connecting

impl PcsState {
    pub fn load(data_dir: &Path) -> Self {
        let file = data_dir.join("pcs.json");
        let saved = std::fs::read_to_string(&file)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        Self {
            file,
            saved: Mutex::new(saved),
            ..Self::default()
        }
    }

    fn save(&self, change: impl FnOnce(&mut Saved)) -> CommandResult<()> {
        let mut saved = held(&self.saved);
        let mut next = saved.clone();
        change(&mut next);
        let text = serde_json::to_string_pretty(&next)?;
        // Whole at once, so a crash never leaves half a file.
        let half = self.file.with_extension("json.new");
        std::fs::write(&half, text)?;
        std::fs::rename(&half, &self.file)?;
        *saved = next;
        Ok(())
    }

    fn key(&self) -> Option<Key> {
        held(&self.saved)
            .key
            .as_deref()
            .and_then(noah_peers::unseal)
    }

    fn line(&self, pc: &str) -> CommandResult<Line> {
        match &*held(&self.peers) {
            Some(peers) => Ok(peers.line_to(pc)?),
            None => fail("Connect this PC first."),
        }
    }

    fn linked(&self) -> Vec<Pc> {
        let peers = held(&self.peers);
        let linked = peers.as_ref().map(Peers::linked).unwrap_or_default();
        linked.into_iter().map(Pc::from).collect()
    }
}

impl From<Peer> for Pc {
    fn from(peer: Peer) -> Self {
        Self {
            id: peer.id,
            name: peer.name,
            address: peer.address,
        }
    }
}

/// Connects or disconnects, as the settings say. Takes a moment; not for the window's thread.
pub fn connect(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    let pcs = &state.pcs;
    let mut peers = held(&pcs.peers);
    // The old connection has to end before a new one can listen at the same place.
    drop(peers.take());
    *held(&pcs.problem) = None;
    let saved = held(&pcs.saved).clone();
    if saved.on {
        let handle = app.clone();
        let test = crate::test_address();
        let started = match pcs.key() {
            Some(key) => Peers::start(
                noah_peers::Settings {
                    id: saved.id,
                    name: this_pc(),
                    key,
                    addresses: saved.addresses,
                    at: test.map_or(Ipv4Addr::UNSPECIFIED, |at| *at.ip()),
                    port: test.map_or(noah_peers::PORT, |at| at.port()),
                    search: test.is_none(),
                },
                Arc::new(Answers { app: app.clone() }),
                move || {
                    let _ = handle.emit(PCS_EVENT, ());
                },
            )
            .map_err(|error| match error.kind() {
                ErrorKind::AddrInUse => IN_USE.into(),
                _ => format!("This PC could not be connected: {error}"),
            }),
            None => Err("Windows could not open the key of this PC. Enter it again.".into()),
        };
        match started {
            Ok(started) => *peers = Some(started),
            Err(why) => *held(&pcs.problem) = Some(why),
        }
    }
    drop(peers);
    let _ = app.emit(PCS_EVENT, ());
}

fn info(state: &AppState) -> Pcs {
    let saved = held(&state.pcs.saved).clone();
    Pcs {
        on: saved.on,
        name: this_pc(),
        has_key: saved.key.is_some(),
        multi_desk: multi_desk_key().is_some(),
        addresses: saved.addresses,
        linked: state.pcs.linked(),
        problem: held(&state.pcs.problem).clone(),
    }
}

/// Network and Git work, away from the window's thread.
async fn away<T: Send + 'static>(
    work: impl FnOnce() -> CommandResult<T> + Send + 'static,
) -> CommandResult<T> {
    match tauri::async_runtime::spawn_blocking(work).await {
        Ok(done) => done,
        Err(_) => fail("That could not finish. Try again."),
    }
}

async fn change(
    app: tauri::AppHandle,
    change: impl FnOnce(&mut Saved) + Send + 'static,
) -> CommandResult<Pcs> {
    away(move || {
        let state = app.state::<AppState>();
        state.pcs.save(change)?;
        connect(&app);
        Ok(info(&state))
    })
    .await
}

#[tauri::command(async)]
pub fn pcs(state: tauri::State<'_, AppState>) -> Pcs {
    info(&state)
}

#[tauri::command]
pub async fn connect_pcs(app: tauri::AppHandle, on: bool) -> CommandResult<Pcs> {
    if on && held(&app.state::<AppState>().pcs.saved).key.is_none() {
        return fail("Make a key or enter one first.");
    }
    change(app, move |saved| saved.on = on).await
}

async fn use_key(app: tauri::AppHandle, key: Key) -> CommandResult<Pcs> {
    let (Some(sealed), Some(id)) = (noah_peers::seal(&key), noah_peers::new_id()) else {
        return fail("Windows could not keep the key. Try again.");
    };
    change(app, move |saved| {
        saved.key = Some(sealed);
        saved.on = true;
        if saved.id.is_empty() {
            saved.id = id;
        }
    })
    .await
}

/// A key of its own for this user's PCs.
#[tauri::command]
pub async fn new_pcs_key(app: tauri::AppHandle) -> CommandResult<Pcs> {
    match Key::random() {
        Some(key) => use_key(app, key).await,
        None => fail("Windows could not make a key. Try again."),
    }
}

/// The key of another PC, as the user typed or pasted it.
#[tauri::command]
pub async fn enter_pcs_key(app: tauri::AppHandle, key: String) -> CommandResult<Pcs> {
    match Key::parse(&key) {
        Some(key) => use_key(app, key).await,
        None => fail("That key is not right. Copy it from the other PC and paste it here."),
    }
}

/// The key Multi-Desk uses on this PC.
#[tauri::command]
pub async fn use_multi_desk_key(app: tauri::AppHandle) -> CommandResult<Pcs> {
    match multi_desk_key() {
        Some(key) => use_key(app, key).await,
        None => fail("Multi-Desk has no key on this PC."),
    }
}

/// The key itself, for the user to copy to another PC. Only asked for when the user wants to see it.
#[tauri::command(async)]
pub fn show_pcs_key(state: tauri::State<'_, AppState>) -> CommandResult<String> {
    match state.pcs.key() {
        Some(key) => Ok(key.text()),
        None => fail("Make a key or enter one first."),
    }
}

/// PCs that are not found by themselves, such as those behind a VPN.
#[tauri::command]
pub async fn save_pc_addresses(
    app: tauri::AppHandle,
    addresses: Vec<String>,
) -> CommandResult<Pcs> {
    let mut kept: Vec<String> = Vec::new();
    for address in &addresses {
        let address = address.trim();
        let fine = |c: char| c.is_alphanumeric() || matches!(c, '.' | '-' | '_' | ':');
        if address.is_empty() || kept.iter().any(|other| other == address) {
            continue;
        }
        if address.chars().count() > 253 || !address.chars().all(fine) {
            return fail("Write the name or IP address of the PC, such as laptop or 100.64.0.9.");
        }
        kept.push(address.to_string());
    }
    if kept.len() > 20 {
        return fail("Up to 20 addresses can be kept.");
    }
    change(app, move |saved| saved.addresses = kept).await
}

// ----- projects on several PCs

#[tauri::command]
pub async fn far_projects(app: tauri::AppHandle) -> CommandResult<Vec<FarProjectRow>> {
    away(move || {
        let state = app.state::<AppState>();
        let asked = ask_all(&state.pcs, &state.pcs.linked(), &Question::List);
        let store = lock(&state)?;
        let here = shared(&store)?;
        let mine = store.projects()?;
        let mut rows = Vec::new();
        for (pc, answer) in asked {
            let Ok(Answer::List(list)) = answer else {
                continue;
            };
            for project in list {
                let folder = here
                    .iter()
                    .find(|shared| shared.id == project.id)
                    .filter(|shared| known_project(&store, &shared.path).is_ok());
                let connected = |path: &str| {
                    let key = project_key(path);
                    here.iter().any(|shared| project_key(&shared.path) == key)
                };
                let alike = mine
                    .iter()
                    .find(|row| {
                        shown_name(row).to_lowercase() == project.name.to_lowercase()
                            && !connected(&row.path)
                    })
                    .filter(|_| folder.is_none());
                rows.push(FarProjectRow {
                    pc: pc.clone(),
                    here: folder.map(|shared| shared.path.clone()),
                    alike: alike.map(|row| row.path.clone()),
                    id: project.id,
                    name: project.name,
                });
            }
        }
        Ok(rows)
    })
    .await
}

/// Asks several PCs at the same time.
fn ask_all(state: &PcsState, pcs: &[Pc], question: &Question) -> Vec<(Pc, Result<Answer, String>)> {
    std::thread::scope(|scope| {
        let asked: Vec<_> = pcs
            .iter()
            .map(|pc| {
                scope.spawn(move || {
                    let line = state.line(&pc.id).map_err(|error| error.0)?;
                    let (answer, _) = line.ask(question).map_err(|error| error.to_string())?;
                    Ok(answer)
                })
            })
            .collect();
        pcs.iter()
            .cloned()
            .zip(asked)
            .map(|(pc, one)| {
                let lost = || Err("That could not finish. Try again.".to_string());
                (pc, one.join().unwrap_or_else(|_| lost()))
            })
            .collect()
    })
}

/// Shares a project with the user's other PCs, or stops. Copies the others have stay theirs.
#[tauri::command]
pub async fn share_project(app: tauri::AppHandle, project: String, on: bool) -> CommandResult<()> {
    away(move || {
        let state = app.state::<AppState>();
        let folder = known_project(&*lock(&state)?, &project)?;
        if on {
            // Sharing needs Git, as a run does; this also says what cannot be shared.
            let git = projects::git(&state)?;
            git.open(&folder, true)?;
            git.share_look(&folder)?;
        }
        let store = lock(&state)?;
        let id = match (on, shared_id(&store, &project)?) {
            (false, _) => None,
            (true, Some(id)) => Some(id),
            (true, None) => match noah_peers::new_id() {
                Some(id) => Some(id),
                None => return fail("Windows could not make a key. Try again."),
            },
        };
        set_shared(&store, &project, id)
    })
    .await
}

/// The folders the other PCs may have, for the tick list.
#[tauri::command]
pub fn shared_projects(state: tauri::State<'_, AppState>) -> CommandResult<Vec<String>> {
    let store = lock(&state)?;
    Ok(shared(&store)?.into_iter().map(|one| one.path).collect())
}

fn undo_key(project: &str) -> String {
    format!("project_pull.{}", project_key(project))
}

#[tauri::command]
pub async fn project_sharing(
    app: tauri::AppHandle,
    project: String,
) -> CommandResult<ProjectSharing> {
    away(move || {
        let state = app.state::<AppState>();
        let (folder, id, undo) = {
            let store = lock(&state)?;
            let undo: Option<UndoRecord> = store.setting(&undo_key(&project)).ok().flatten();
            let undo = undo
                .map(|record| record.from)
                .filter(|from| !from.is_empty());
            let folder = known_project(&store, &project)?;
            (folder, shared_id(&store, &project)?, undo)
        };
        let Some(id) = id else {
            return Ok(ProjectSharing::default());
        };
        let git = projects::git(&state)?;
        let mut pcs = Vec::new();
        for (pc, answer) in ask_all(
            &state.pcs,
            &state.pcs.linked(),
            &Question::Look { project: id },
        ) {
            let (standing, problem, doing) = match answer {
                Ok(Answer::Look(look)) => match git.share_standing(&folder, &look.parts) {
                    Ok(standing) => (Some(standing), None, look.doing),
                    Err(error) => (None, Some(error.to_string()), look.doing),
                },
                Ok(_) => (None, Some(noah_peers::PeerError::Version.to_string()), None),
                // A PC that does not have the project is no problem.
                Err(why) if why == NOT_SHARED => continue,
                Err(why) => (None, Some(why), None),
            };
            pcs.push(PcStanding {
                pc,
                standing,
                problem,
                doing: doing.map(|doing| PcDoing {
                    request: doing.request,
                    done: doing.done,
                    tasks: doing.tasks,
                }),
            });
        }
        Ok(ProjectSharing {
            shared: true,
            pcs,
            undo_from: undo,
        })
    })
    .await
}

/// Counts this pull for as long as it works.
struct Pulling(Arc<AtomicUsize>);

impl Pulling {
    fn begin(state: &AppState) -> CommandResult<Self> {
        let pulling = Self(state.pcs.pulling.clone());
        let others = pulling.0.fetch_add(1, SeqCst);
        if others > 0 {
            return fail("A project is being brought up to date. Wait until that is done.");
        }
        // After counting, so a run that starts now sees it.
        projects::refuse_while_running(state)?;
        Ok(pulling)
    }
}

impl Drop for Pulling {
    fn drop(&mut self) {
        self.0.fetch_sub(1, SeqCst);
    }
}

/// A run must not start on files that are about to change.
pub fn refuse_while_pulling(state: &AppState) -> CommandResult<()> {
    if state.pcs.pulling.load(SeqCst) > 0 {
        return fail("A project is being brought up to date. Wait until that is done.");
    }
    Ok(())
}

/// Takes one project from one PC into `folder`.
fn pull_from(
    state: &AppState,
    git: &Git,
    pc: &Pc,
    id: &str,
    folder: &Path,
    prefer: Option<Prefer>,
) -> CommandResult<Pulled> {
    let line = state.pcs.line(&pc.id)?;
    let offer = noah_peers::fetch(&line, git, id, folder)?;
    let pulled = git.share_merge(folder, &offer.parts, prefer)?;
    if let Pulled::Done { undo, .. } = &pulled {
        let project = folder.display().to_string();
        let mut store = lock(state)?;
        let record = serde_json::json!({ "from": pc.name, "at": noah_store::now(), "undo": undo });
        store.set_setting(&undo_key(&project), &record)?;
        take_knowledge(&mut store, pc, &project, &offer)?;
    }
    Ok(pulled)
}

/// Two versions of the memory in one. `base` is the other PC's from the last time.
fn joined_memory(mine: &str, theirs: &str, base: &str) -> String {
    if theirs == mine || theirs == base || theirs.trim().is_empty() {
        return mine.to_string();
    }
    if mine == base || mine.trim().is_empty() {
        return theirs.to_string();
    }
    let known: Vec<&str> = mine.lines().map(str::trim).collect();
    let mut both = mine.trim_end().to_string();
    for line in theirs.lines() {
        if !line.trim().is_empty() && !known.contains(&line.trim()) {
            both.push('\n');
            both.push_str(line);
        }
    }
    if both.chars().count() > MEMORY_LIMIT {
        return mine.to_string();
    }
    both
}

/// The memory, the notes and the setup that came with a project.
fn take_knowledge(store: &mut Store, pc: &Pc, project: &str, offer: &Offer) -> CommandResult<()> {
    let base_key = format!("pulled_memory.{}.{}", pc.id, project_key(project));
    let base: String = store.setting(&base_key)?.unwrap_or_default();
    let mine = store.project_memory(project)?;
    let both = joined_memory(&mine, &offer.memory, &base);
    if both != mine && both.chars().count() <= MEMORY_LIMIT {
        store.set_project_memory(project, &both)?;
    }
    store.set_setting(&base_key, &offer.memory)?;

    let known: Vec<String> = store
        .shared_notes(project)?
        .into_iter()
        .map(|note| note.text)
        .collect();
    for note in offer.notes.iter().take(100) {
        let drafts = tidy(&[NoteDraft {
            text: note.text.clone(),
            files: note.files.iter().map(|(path, _)| path.clone()).collect(),
        }]);
        let Some(draft) = drafts
            .into_iter()
            .find(|draft| !known.contains(&draft.text))
        else {
            continue;
        };
        let hash = |path: &String| {
            let file = note.files.iter().find(|(name, _)| name == path)?;
            Some(NoteFile {
                path: path.clone(),
                hash: file.1.chars().take(64).collect(),
            })
        };
        let source: String = note.source.chars().take(200).collect();
        store.add_shared_notes(
            project,
            &format!("pc:{}", pc.id),
            None,
            &source,
            &[NewNote {
                files: draft.files.iter().filter_map(hash).collect(),
                text: draft.text,
            }],
        )?;
    }

    let theirs: Option<ProjectSetup> = offer
        .setup
        .clone()
        .and_then(|setup| serde_json::from_value(setup).ok())
        .filter(|setup: &ProjectSetup| setup.validate().is_ok());
    if let Some(theirs) = theirs {
        setup::suggest(store, project, &theirs)?;
    }
    Ok(())
}

/// The one button: brings a project up to date from every connected PC that has something new.
#[tauri::command]
pub async fn pull_project(
    app: tauri::AppHandle,
    project: String,
    prefer: Option<Prefer>,
) -> CommandResult<PullResult> {
    away(move || {
        let state = app.state::<AppState>();
        let _pulling = Pulling::begin(&state)?;
        let git = projects::git(&state)?;
        let (folder, id) = {
            let store = lock(&state)?;
            let folder = known_project(&store, &project)?;
            match shared_id(&store, &project)? {
                Some(id) => (folder, id),
                None => return fail("Share this project first."),
            }
        };
        let mut result = PullResult {
            pulled: Vec::new(),
            clash: None,
            problems: Vec::new(),
        };
        let look = Question::Look {
            project: id.clone(),
        };
        for (pc, answer) in ask_all(&state.pcs, &state.pcs.linked(), &look) {
            let look = match answer {
                Ok(Answer::Look(look)) => look,
                Ok(_) => continue,
                Err(why) if why == NOT_SHARED => continue,
                Err(why) => {
                    result.problems.push(format!("{}: {why}", pc.name));
                    continue;
                }
            };
            // Compared again for each PC: the one before may have had the same news.
            if git.share_standing(&folder, &look.parts)? != Standing::Theirs {
                continue;
            }
            match pull_from(&state, &git, &pc, &id, &folder, prefer) {
                Ok(Pulled::Done { parts, .. }) => result.pulled.push(PcPull { pc: pc.name, parts }),
                Ok(Pulled::Clash(files)) => {
                    result.clash = Some(PcClash { pc: pc.name, files });
                    break;
                }
                Err(CommandError(why)) => result.problems.push(format!("{}: {why}", pc.name)),
            }
        }
        Ok(result)
    })
    .await
}

/// A name for a folder, from the name a project has on another PC.
fn folder_name(name: &str) -> String {
    let kept: String = name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '-',
            c if c.is_control() => '-',
            c => c,
        })
        .take(80)
        .collect();
    let kept = kept.trim().trim_matches('.').trim().to_string();
    let first = kept.split('.').next().unwrap_or_default().to_uppercase();
    let reserved = matches!(first.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (first.len() == 4
            && (first.starts_with("COM") || first.starts_with("LPT"))
            && first.ends_with(|c: char| c.is_ascii_digit()));
    match kept.as_str() {
        "" => "project".into(),
        name if reserved => format!("{name}-project"),
        name => name.into(),
    }
}

/// Brings a project of another PC to this one, into a new folder inside the one the user picks.
/// `None` when the user picked none.
#[tauri::command]
pub async fn take_project(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    pc: String,
    id: String,
) -> CommandResult<Option<String>> {
    let Some(parent) = choose_folder(&window).await else {
        return Ok(None);
    };
    away(move || {
        let state = app.state::<AppState>();
        let _pulling = Pulling::begin(&state)?;
        let git = projects::git(&state)?;
        let linked = state.pcs.linked();
        let Some(from) = linked.into_iter().find(|linked| linked.id == pc) else {
            return Err(noah_peers::PeerError::Away.into());
        };
        let (answer, _) = state.pcs.line(&pc)?.ask(&Question::List)?;
        let name = match answer {
            Answer::List(list) => list.into_iter().find(|project| project.id == id),
            _ => None,
        };
        let Some(name) = name.map(|project| project.name) else {
            return fail(NOT_SHARED);
        };
        let folder = parent.join(folder_name(&name));
        if folder.exists() {
            return fail(
                "There is a folder with this name already. Pick another place, or add that folder to AI Workspace and connect it.",
            );
        }
        std::fs::create_dir(&folder)?;
        let path = folder.display().to_string();
        let taken = pull_from(&state, &git, &from, &id, &folder, None);
        if let Err(error) = taken {
            // Only what this call made.
            let _ = std::fs::remove_dir_all(&folder);
            return Err(error);
        }
        add_project(app.state::<AppState>(), path.clone())?;
        let store = lock(&state)?;
        // Too long a name keeps the folder's.
        let _ = store.rename_project(&path, &name);
        set_shared(&store, &path, Some(id))?;
        // Going back to an empty folder helps nobody.
        store.set_setting(&undo_key(&path), &serde_json::Value::Null)?;
        Ok(Some(path))
    })
    .await
}

/// Says that a project here and one on another PC are the same. Nothing is copied yet.
#[tauri::command]
pub async fn join_project(app: tauri::AppHandle, project: String, id: String) -> CommandResult<()> {
    away(move || {
        let state = app.state::<AppState>();
        let folder = known_project(&*lock(&state)?, &project)?;
        let git = projects::git(&state)?;
        git.open(&folder, true)?;
        git.share_look(&folder)?;
        let fine = id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit());
        if !fine {
            return fail(NOT_SHARED);
        }
        set_shared(&*lock(&state)?, &project, Some(id))
    })
    .await
}

/// Puts the project back as it was before it was last brought up to date.
#[tauri::command]
pub async fn undo_pull(app: tauri::AppHandle, project: String) -> CommandResult<u32> {
    away(move || {
        let state = app.state::<AppState>();
        let _pulling = Pulling::begin(&state)?;
        let git = projects::git(&state)?;
        let (folder, record) = {
            let store = lock(&state)?;
            let record: Option<UndoRecord> = store.setting(&undo_key(&project)).ok().flatten();
            (known_project(&store, &project)?, record)
        };
        let Some(record) = record else {
            return fail("There is nothing to undo.");
        };
        let files = git.share_undo(&folder, &record.undo)?;
        lock(&state)?.set_setting(&undo_key(&project), &serde_json::Value::Null)?;
        Ok(files as u32)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_gets_a_name_windows_allows() {
        for (name, folder) in [
            ("ร้านกาแฟ", "ร้านกาแฟ"),
            ("a/b: c?", "a-b- c-"),
            ("..", "project"),
            ("", "project"),
            ("con", "con-project"),
            ("COM1.txt", "COM1.txt-project"),
            ("Company", "Company"),
            (" name. ", "name"),
        ] {
            assert_eq!(folder_name(name), folder);
        }
    }

    #[test]
    fn nothing_written_in_the_memory_on_either_pc_is_lost() {
        assert_eq!(joined_memory("a", "b", "a"), "b");
        assert_eq!(joined_memory("a\nmine", "a", "a"), "a\nmine");
        assert_eq!(joined_memory("", "b", ""), "b");
        assert_eq!(joined_memory("a", "", ""), "a");
        assert_eq!(
            joined_memory("a\nmine", "a\ntheirs", "a"),
            "a\nmine\ntheirs"
        );
        let long = "x".repeat(MEMORY_LIMIT);
        assert_eq!(joined_memory(&long, "theirs", ""), long);
    }

    #[test]
    fn a_project_has_one_id_and_an_id_one_folder() {
        let store = Store::open_in_memory().unwrap();
        set_shared(&store, "C:/a", Some("1".into())).unwrap();
        set_shared(&store, "C:/b", Some("2".into())).unwrap();
        assert_eq!(shared_id(&store, "c:\\A\\").unwrap().as_deref(), Some("1"));
        set_shared(&store, "C:/c", Some("1".into())).unwrap();
        assert_eq!(shared_id(&store, "C:/a").unwrap(), None);
        set_shared(&store, "C:/b", None).unwrap();
        assert_eq!(shared(&store).unwrap().len(), 1);
    }

    #[test]
    fn what_another_pc_knows_is_added_once_and_cleaned() {
        let mut store = Store::open_in_memory().unwrap();
        let pc = Pc {
            id: "f".into(),
            name: "LAPTOP".into(),
            address: String::new(),
        };
        let note = |text: &str, file: &str| FarNote {
            source: "Task".into(),
            text: text.into(),
            files: vec![(file.into(), "1".into())],
        };
        let offer = Offer {
            name: "shop".into(),
            parts: Vec::new(),
            memory: "Use tabs".into(),
            notes: vec![note("Prices are in a.ts", "a.ts"), note("b", "../b")],
            setup: Some(serde_json::json!({ "from": "another version" })),
        };
        for _ in 0..2 {
            take_knowledge(&mut store, &pc, "C:/a", &offer).unwrap();
        }
        assert_eq!(store.project_memory("C:/a").unwrap(), "Use tabs");
        let notes = store.shared_notes("C:/a").unwrap();
        assert_eq!(notes.len(), 2);
        assert_eq!(notes[1].files[0].path, "a.ts");
        assert!(notes[0].files.is_empty(), "outside the project");
    }

    #[test]
    fn the_key_is_found_wherever_multi_desk_keeps_it() {
        let key = Key::random().unwrap();
        let sealed = noah_peers::seal(&key).unwrap();
        for settings in [
            serde_json::json!({ "language": "th", "pcs": { "on": true, "key": sealed } }),
            serde_json::json!({ "key": sealed }),
        ] {
            assert_eq!(sealed_key(&settings).unwrap().text(), key.text());
        }
        assert!(sealed_key(&serde_json::json!({ "pcs": { "key": null } })).is_none());
        assert!(sealed_key(&serde_json::json!([])).is_none());
    }
}
