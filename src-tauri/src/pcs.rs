//! Working on one project from several PCs. Cast connects the PCs and keeps what each one lets the
//! others do; each shows the projects its user shares, and brings its own copy up to date when the
//! user asks.
//!
//! What another PC sends is taken in only by a command of this window. This PC answers questions
//! about shared projects and never changes anything because of one.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use noah_core::project_key;
use noah_core::setup::ProjectSetup;
use noah_core::shared::{NoteDraft, tidy};
use noah_gitops::{Git, PartPull, Prefer, PullUndo, Pulled, Standing};
use noah_peers::{
    Answer, Cast, Doing, FarNote, FarProject, Host, Line, Look, Offer, Peer, PeerError, Peers,
    Question, Reply,
};
use noah_store::{NewNote, NoteFile, ProjectRow, Store};
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};
use ts_rs::TS;

use crate::programs::cast_is_installed;
use crate::runs::{add_project, choose_folder, known_project};
use crate::{AppState, CommandError, CommandResult, fail, lock, projects, setup};

/// Sent when a PC comes or goes, and when Cast on this one is opened, closed or set up.
pub const PCS_EVENT: &str = "noah://pcs";
const SHARED_KEY: &str = "projects.shared";
const NOT_SHARED: &str = "That project is not shared on the other PC any more.";
/// The most a project's memory may hold, as in the Memory view.
const MEMORY_LIMIT: usize = 20_000;

#[derive(Default)]
pub struct PcsState {
    peers: Mutex<Option<Peers>>,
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

/// How Cast stands on this PC.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum CastNow {
    Missing,
    /// Not open, or from before it connected PCs.
    Closed,
    Off,
    NoKey,
    /// It cannot connect; its own window says why.
    Stuck,
    On,
}

/// A PC that Cast is connected to.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LinkedPc {
    pc: Pc,
    /// Whether it lets this PC use its projects. `None` when its Cast is too old to say.
    lets: Option<bool>,
    /// Whether this PC lets it use the projects shared here.
    allowed: bool,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Pcs {
    cast: CastNow,
    /// What the other PCs call this one.
    name: String,
    linked: Vec<LinkedPc>,
}

/// What the other PCs share, and which of them could not say.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FarProjects {
    projects: Vec<FarProjectRow>,
    problems: Vec<PcProblem>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PcProblem {
    pc: String,
    why: String,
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

// ----- the way there

impl PcsState {
    fn line(&self, pc: &str) -> Result<Line, PeerError> {
        let peers = held(&self.peers);
        peers.as_ref().ok_or(PeerError::Away)?.line_to(pc)
    }

    /// The PCs that let this one ask.
    fn open_to_us(&self) -> Vec<Pc> {
        let peers = held(&self.peers);
        let linked = peers.as_ref().map(Peers::linked).unwrap_or_default();
        let open = linked.into_iter().filter(|peer| peer.lets == Some(true));
        open.map(Pc::from).collect()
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

/// Until 2.4 AI Workspace connected the PCs itself, with a key in this file. Whoever had turned that
/// off does not share anything through Cast unasked.
fn leave_own_connection(file: &Path, store: &Store) -> CommandResult<()> {
    let Ok(text) = std::fs::read_to_string(file) else {
        return Ok(());
    };
    let was: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
    if was["on"] != true {
        let none: [SharedProject; 0] = [];
        store.set_setting(SHARED_KEY, &none)?;
    }
    Ok(std::fs::remove_file(file)?)
}

/// Stays in touch with Cast, whenever that is open.
pub fn connect(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    let left = lock(&state)
        .and_then(|store| leave_own_connection(&state.data_dir.join("pcs.json"), &store));
    if let Err(CommandError(why)) = left {
        eprintln!("The connection of an earlier version is still there: {why}");
        return;
    }
    // A window under test never meets the Cast of the user.
    let folder = match crate::test_dir() {
        Some(dir) => Some(dir.join("CastNoah")),
        None => noah_peers::cast_folder(),
    };
    let handle = app.clone();
    let host = Arc::new(Answers { app: app.clone() });
    let changed = move || {
        let _ = handle.emit(PCS_EVENT, ());
    };
    match folder.map(|folder| Peers::start(folder, host, changed)) {
        Some(Ok(peers)) => *held(&state.pcs.peers) = Some(peers),
        Some(Err(error)) => eprintln!("AI Workspace cannot be reached by Cast: {error}"),
        None => {}
    }
    let _ = app.emit(PCS_EVENT, ());
}

fn info(state: &PcsState) -> Pcs {
    let peers = held(&state.peers);
    let cast = match peers.as_ref().map(Peers::cast).unwrap_or_default() {
        Cast::Closed if cast_is_installed() => CastNow::Closed,
        Cast::Closed => CastNow::Missing,
        Cast::Off => CastNow::Off,
        Cast::NoKey => CastNow::NoKey,
        Cast::Stuck => CastNow::Stuck,
        Cast::On => CastNow::On,
    };
    let linked = peers.as_ref().map(Peers::linked).unwrap_or_default();
    let linked = linked.into_iter().map(|peer| LinkedPc {
        lets: peer.lets,
        allowed: peer.allowed,
        pc: peer.into(),
    });
    Pcs {
        cast,
        name: this_pc(),
        linked: linked.collect(),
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

#[tauri::command(async)]
pub fn pcs(state: tauri::State<'_, AppState>) -> Pcs {
    info(&state.pcs)
}

// ----- projects on several PCs

#[tauri::command]
pub async fn far_projects(app: tauri::AppHandle) -> CommandResult<FarProjects> {
    away(move || {
        let state = app.state::<AppState>();
        let asked = ask_all(&state.pcs, &Question::List);
        let store = lock(&state)?;
        let here = shared(&store)?;
        let mine = store.projects()?;
        let (mut rows, mut problems) = (Vec::new(), Vec::new());
        for (pc, answer) in asked {
            let list = match answer {
                Ok(Answer::List(list)) => list,
                answer => {
                    let why = answer.err().unwrap_or(PeerError::Version).to_string();
                    problems.push(PcProblem { pc: pc.name, why });
                    continue;
                }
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
        Ok(FarProjects {
            projects: rows,
            problems,
        })
    })
    .await
}

/// Asks every PC that lets this one ask, at the same time.
fn ask_all(state: &PcsState, question: &Question) -> Vec<(Pc, Result<Answer, PeerError>)> {
    let pcs = state.open_to_us();
    std::thread::scope(|scope| {
        let asked: Vec<_> = pcs
            .iter()
            .map(|pc| scope.spawn(|| Ok(state.line(&pc.id)?.ask(question)?.0)))
            .collect();
        let answers: Vec<_> = asked
            .into_iter()
            .map(|one| one.join().unwrap_or(Err(PeerError::Away)))
            .collect();
        pcs.iter().cloned().zip(answers).collect()
    })
}

/// A PC that does not have the project, or where nobody answers now, is no problem.
fn has_no_say(why: &PeerError) -> bool {
    match why {
        PeerError::Refused(why) => why == NOT_SHARED,
        PeerError::Away | PeerError::NobodyHome | PeerError::NotAllowed => true,
        PeerError::Lost(_) | PeerError::Version => false,
    }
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
        for (pc, answer) in ask_all(&state.pcs, &Question::Look { project: id }) {
            let (standing, problem, doing) = match answer {
                Ok(Answer::Look(look)) => match git.share_standing(&folder, &look.parts) {
                    Ok(standing) => (Some(standing), None, look.doing),
                    Err(error) => (None, Some(error.to_string()), look.doing),
                },
                Ok(_) => (None, Some(PeerError::Version.to_string()), None),
                Err(why) if has_no_say(&why) => continue,
                Err(why) => (None, Some(why.to_string()), None),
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
        for (pc, answer) in ask_all(&state.pcs, &look) {
            let look = match answer {
                Ok(Answer::Look(look)) => look,
                Ok(_) => continue,
                Err(why) if has_no_say(&why) => continue,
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
        let open = state.pcs.open_to_us();
        let Some(from) = open.into_iter().find(|open| open.id == pc) else {
            return Err(PeerError::Away.into());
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
    fn projects_stay_shared_only_if_the_old_connection_was_on() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("pcs.json");
        let store = Store::open_in_memory().unwrap();
        set_shared(&store, "C:/a", Some("1".into())).unwrap();
        // Nothing was there: a new user, or one who came over already.
        leave_own_connection(&file, &store).unwrap();
        std::fs::write(&file, r#"{ "on": true, "key": "x" }"#).unwrap();
        leave_own_connection(&file, &store).unwrap();
        assert_eq!(shared(&store).unwrap().len(), 1);
        assert!(!file.exists());
        for was in [r#"{ "on": false, "key": "x" }"#, "half a fi"] {
            set_shared(&store, "C:/a", Some("1".into())).unwrap();
            std::fs::write(&file, was).unwrap();
            leave_own_connection(&file, &store).unwrap();
            assert!(shared(&store).unwrap().is_empty() && !file.exists());
        }
    }
}
