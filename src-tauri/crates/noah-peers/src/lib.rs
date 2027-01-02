//! AI Workspace on the user's other PCs. Cast is connected to those PCs and says who is there; this
//! asks them, through Cast, about the projects they share.
//!
//! A PC only ever answers questions about projects its user shares. Nothing another PC sends can
//! write a file here: bringing a project up to date is always started on the PC that changes.

mod link;
mod wire;

use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use castnoah_share::door::{self, Visits};
use castnoah_share::secret::{hex, unhex};
use castnoah_share::wire::{Around, Closed, Id, Near, Place};
use noah_gitops::{Git, PartState};
use serde::Serialize;
use serde::de::DeserializeOwned;

pub use castnoah_share::door::folder as cast_folder;
pub use link::{Link, Receiver, Sender};
pub use wire::{Answer, Doing, FarNote, FarProject, Look, Offer, Question};

/// The most a question or an answer may hold, apart from files.
const LONGEST: usize = 8 * 1024 * 1024;
/// Questions answered at the same time.
const MOST_AT_ONCE: usize = 12;

#[derive(Debug, thiserror::Error)]
pub enum PeerError {
    #[error("That PC is not connected now. Open Cast there, then try again.")]
    Away,
    /// Also when AI Workspace there is from before it used Cast.
    #[error("AI Workspace is not open on that PC. Open the newest version there, then try again.")]
    NobodyHome,
    #[error("That PC does not let this one use its projects. Allow it in Cast on that PC.")]
    NotAllowed,
    #[error("The connection to the other PC was lost. Try again.")]
    Lost(#[from] io::Error),
    /// In the other PC's words.
    #[error("{0}")]
    Refused(String),
    #[error("The other PC has a different version of AI Workspace. Update both, then try again.")]
    Version,
}

pub type Result<T> = std::result::Result<T, PeerError>;

/// What answers the questions of the other PCs.
pub trait Host: Send + Sync + 'static {
    /// Answers one question of the PC named `from` on `reply`. An error is told to the other PC in these words.
    fn answer(
        &self,
        from: &str,
        question: Question,
        reply: &mut Reply,
    ) -> std::result::Result<(), String>;
}

/// The way back to the PC that asked.
pub struct Reply<'l> {
    link: &'l mut Link,
    /// A stream ended halfway; what is sent now would be taken for its rest.
    cut: bool,
}

impl Reply<'_> {
    pub fn say(&mut self, answer: &Answer) -> std::result::Result<(), String> {
        say(self.link, answer).map_err(|error| error.to_string())
    }

    /// Sends what `write` writes, after the answer it belongs to.
    pub fn stream(
        &mut self,
        write: impl FnOnce(&mut dyn Write) -> std::result::Result<(), String>,
    ) -> std::result::Result<(), String> {
        self.cut = true;
        let mut out = self.link.sender();
        write(&mut out)?;
        out.finish().map_err(|error| error.to_string())?;
        self.cut = false;
        Ok(())
    }
}

fn say<T: Serialize>(link: &mut Link, message: &T) -> io::Result<()> {
    link.send(&serde_json::to_vec(message)?)
}

fn hear<T: DeserializeOwned>(link: &mut Link) -> Result<T> {
    let message = link.receive(LONGEST)?;
    serde_json::from_slice(&message).map_err(|_| PeerError::Version)
}

/// A name for a project that no other has. `None` when Windows has no random numbers to give.
pub fn new_id() -> Option<String> {
    Id::random().map(|id| hex(&id.0))
}

/// How Cast stands on this PC.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Cast {
    /// Not open, or not installed.
    #[default]
    Closed,
    /// Its user has not connected this PC to others.
    Off,
    NoKey,
    /// It should be connected and cannot be; Cast says why.
    Stuck,
    On,
}

/// A PC that Cast is connected to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Peer {
    pub id: String,
    pub name: String,
    pub address: String,
    /// Whether it lets this PC use its projects. `None` when its Cast is too old to say.
    pub lets: Option<bool>,
    /// Whether this PC lets it use the projects here.
    pub allowed: bool,
}

impl From<&Near> for Peer {
    fn from(near: &Near) -> Self {
        Self {
            id: hex(&near.id.0),
            name: near.name.clone(),
            address: near.address.clone(),
            lets: near.lets.map(|rights| rights.projects),
            allowed: near.allowed.projects,
        }
    }
}

type Known = Arc<Mutex<Option<Around>>>;

fn held(known: &Known) -> MutexGuard<'_, Option<Around>> {
    known.lock().unwrap_or_else(PoisonError::into_inner)
}

pub struct Peers {
    /// Where Cast says how to reach it.
    folder: PathBuf,
    known: Known,
    _visits: Visits,
}

impl Peers {
    /// `folder` is Cast's own. `changed` is called, on another thread, when there is something new to
    /// see. Cast may be opened and closed at any time.
    pub fn start(
        folder: PathBuf,
        host: Arc<dyn Host>,
        changed: impl Fn() + Send + 'static,
    ) -> io::Result<Peers> {
        let known = Known::default();
        let news = {
            let known = known.clone();
            move |around| {
                *held(&known) = around;
                changed();
            }
        };
        let busy = AtomicUsize::new(0);
        let answer = move |caller: door::Caller| {
            // The other PC sees a lost connection when there are too many, or when this fails.
            if busy.fetch_add(1, SeqCst) < MOST_AT_ONCE {
                if let Ok(mut link) = Link::new(caller.stream) {
                    let _ = serve(&mut link, host.as_ref(), &caller.name);
                    link.hang_up();
                }
            } else {
                let _ = caller.stream.shutdown(Shutdown::Both);
            }
            busy.fetch_sub(1, SeqCst);
        };
        Ok(Peers {
            _visits: Visits::start(folder.clone(), news, answer)?,
            folder,
            known,
        })
    }

    pub fn cast(&self) -> Cast {
        match &*held(&self.known) {
            None => Cast::Closed,
            Some(around) if !around.has_key => Cast::NoKey,
            Some(around) if !around.on => Cast::Off,
            Some(around) if around.stuck => Cast::Stuck,
            Some(_) => Cast::On,
        }
    }

    /// The PCs that are connected now, by name.
    pub fn linked(&self) -> Vec<Peer> {
        let known = held(&self.known);
        let near = known.iter().flat_map(|around| &around.near);
        let mut linked: Vec<Peer> = near.map(Peer::from).collect();
        linked.sort_by(|a, b| (&a.name, &a.id).cmp(&(&b.name, &b.id)));
        linked
    }

    /// How to ask a PC; can be used after the lock on `self` is gone.
    pub fn line_to(&self, id: &str) -> Result<Line> {
        let id = unhex(id).and_then(|id| Some(Id(id.try_into().ok()?)));
        Ok(Line {
            id: id.ok_or(PeerError::Away)?,
            folder: self.folder.clone(),
        })
    }
}

/// The way to one PC.
#[derive(Debug, Clone)]
pub struct Line {
    folder: PathBuf,
    id: Id,
}

impl Line {
    /// Asks a question and reads the answer. Files that belong to it follow on the link.
    pub fn ask(&self, question: &Question) -> Result<(Answer, Link)> {
        let stream =
            door::visit(&self.folder, self.id, Place::Projects).map_err(|why| match why {
                Closed::NotAllowed => PeerError::NotAllowed,
                Closed::NobodyHome => PeerError::NobodyHome,
                Closed::Away | Closed::Stopped => PeerError::Away,
            })?;
        let mut link = Link::new(stream)?;
        link.wait_longer()?;
        say(&mut link, question)?;
        match hear(&mut link)? {
            Answer::Refused(why) => Err(PeerError::Refused(why)),
            answer => Ok((answer, link)),
        }
    }
}

/// Sends the files of an offer, after the offer itself, without what the other PC has.
pub fn send_parts(
    git: &Git,
    folder: &Path,
    parts: &[PartState],
    haves: &BTreeMap<String, Vec<String>>,
    reply: &mut Reply,
) -> std::result::Result<(), String> {
    for part in parts {
        let have = haves.get(&part.path).map(Vec::as_slice).unwrap_or_default();
        let commit = part.at.as_deref().unwrap_or_default();
        reply.stream(|out| {
            if have.iter().any(|have| have == commit) {
                return Ok(());
            }
            git.share_pack(folder, &part.path, commit, have, out)
                .map_err(|error| error.to_string())
        })?;
    }
    Ok(())
}

/// Asks for a project and takes in its files, without changing any in `folder` yet:
/// [`Git::share_merge`] does that. Only repositories that are not here at all are started.
pub fn fetch(line: &Line, git: &Git, project: &str, folder: &Path) -> Result<Offer> {
    let refused = |error: noah_gitops::GitError| PeerError::Refused(error.to_string());
    let question = Question::Get {
        project: project.to_string(),
        haves: git.share_haves(folder).map_err(refused)?,
    };
    let (answer, mut link) = line.ask(&question)?;
    let Answer::Offer(offer) = answer else {
        return Err(PeerError::Version);
    };
    for part in &offer.parts {
        receive_stream(&mut link, |files| git.share_receive(folder, part, files))?
            .map_err(refused)?;
    }
    Ok(*offer)
}

/// Reads the files that follow an answer.
pub fn receive_stream<T>(link: &mut Link, read: impl FnOnce(&mut dyn Read) -> T) -> Result<T> {
    let mut stream = link.receiver();
    let done = read(&mut stream);
    stream.finish()?;
    Ok(done)
}

fn serve(link: &mut Link, host: &dyn Host, from: &str) -> Result<()> {
    let question = match hear(link) {
        Ok(question) => question,
        Err(PeerError::Version) => {
            let why = PeerError::Version.to_string();
            return Ok(say(link, &Answer::Refused(why))?);
        }
        Err(error) => return Err(error),
    };
    link.wait_longer()?;
    let mut reply = Reply { link, cut: false };
    if let Err(why) = host.answer(from, question, &mut reply)
        && !reply.cut
    {
        reply.say(&Answer::Refused(why)).map_err(io::Error::other)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_project_gets_an_id_of_its_own() {
        let id = new_id().unwrap();
        assert_eq!(id.len(), 32);
        assert_ne!(new_id().unwrap(), id);
    }
}
