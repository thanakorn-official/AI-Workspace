//! The user's PCs that have the same key: finds them, says who is there, and lets each one ask the
//! others about the projects they share.
//!
//! A PC only ever answers questions about projects its user shares. Nothing another PC sends can
//! write a file here: bringing a project up to date is always started on the PC that changes.

mod link;
mod wire;

use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use multi_desk_share::mesh::{Event, Mesh, Options};
use multi_desk_share::secret::{hex, unhex};
use multi_desk_share::wire::Id;
use noah_gitops::{Git, PartState};
use serde::Serialize;
use serde::de::DeserializeOwned;

pub use link::{Link, Receiver, Sender};
pub use multi_desk_share::key::Key;
pub use multi_desk_share::secret::{seal, unseal};
pub use wire::{Answer, Doing, FarNote, FarProject, Look, Offer, Question};

/// Where the PCs find each other. Questions go to the port after it. Multi-Desk has its own.
pub const PORT: u16 = 45_992;
/// The most a question or an answer may hold, apart from files.
const LONGEST: usize = 8 * 1024 * 1024;
const DIAL: Duration = Duration::from_secs(4);
const TICK: Duration = Duration::from_millis(100);
/// Questions answered at the same time.
const MOST_AT_ONCE: usize = 12;

#[derive(Debug, thiserror::Error)]
pub enum PeerError {
    #[error("That PC is not connected now. Open AI Workspace there, then try again.")]
    Away,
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
    /// Answers one question on `reply`. An error is told to the other PC in these words.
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

/// Which PC this is, as text that can be stored. `None` when Windows has no random numbers to give.
pub fn new_id() -> Option<String> {
    // Two halves of a key are as random as anything, and need no other source.
    let key = Key::random()?;
    Some(hex(&key.sign(b"id")[..16]))
}

pub struct Settings {
    pub id: String,
    /// What the other PCs call this one.
    pub name: String,
    pub key: Key,
    /// Names or addresses of PCs that are not found by themselves.
    pub addresses: Vec<String>,
    /// `UNSPECIFIED` for all networks. Then Windows asks the user once whether it may.
    pub at: Ipv4Addr,
    pub port: u16,
    /// Whether to look for the others in the network.
    pub search: bool,
}

/// A PC that is connected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Peer {
    pub id: String,
    pub name: String,
    pub address: String,
}

pub struct Peers {
    mesh: Mesh,
    secret: [u8; 32],
    port: u16,
    over: Arc<AtomicBool>,
    listening: Option<JoinHandle<()>>,
}

/// An address with this program's port, unless it has one.
fn with_port(address: &str, port: u16) -> String {
    match address.rsplit_once(':') {
        Some((_, given)) if given.parse::<u16>().is_ok() => address.to_string(),
        _ => format!("{address}:{port}"),
    }
}

impl Peers {
    /// `changed` is called, on another thread, when a PC comes or goes.
    pub fn start(
        settings: Settings,
        host: Arc<dyn Host>,
        changed: impl Fn() + Send + Sync + 'static,
    ) -> io::Result<Peers> {
        let id = unhex(&settings.id)
            .and_then(|id| Some(Id(id.try_into().ok()?)))
            .ok_or(io::ErrorKind::InvalidInput)?;
        // The questions have a secret of their own, made from the key.
        let secret = settings.key.sign(b"ai workspace projects 1");
        let port = settings.port;
        let listener = TcpListener::bind((settings.at, port + 1))?;
        listener.set_nonblocking(true)?;
        let options = Options {
            at: settings.at,
            port,
            calls: settings.search,
            addresses: settings
                .addresses
                .iter()
                .map(|address| with_port(address, PORT))
                .collect(),
        };
        let mesh = Mesh::start(id, settings.name, settings.key, options, move |event| {
            if !matches!(event, Event::Said(..)) {
                changed();
            }
        })?;
        let over = Arc::new(AtomicBool::new(false));
        let listening = {
            let over = over.clone();
            thread::spawn(move || listen(&listener, &secret, &host, &over))
        };
        Ok(Peers {
            mesh,
            secret,
            port,
            over,
            listening: Some(listening),
        })
    }

    /// The PCs that are connected now, by name.
    pub fn linked(&self) -> Vec<Peer> {
        let mut linked: Vec<Peer> = self
            .mesh
            .linked()
            .into_iter()
            .map(|peer| Peer {
                id: hex(&peer.id.0),
                name: peer.name,
                address: peer.address.to_string(),
            })
            .collect();
        linked.sort_by(|a, b| (&a.name, &a.id).cmp(&(&b.name, &b.id)));
        linked
    }

    /// How to ask a PC; can be used after the lock on `self` is gone.
    pub fn line_to(&self, id: &str) -> Result<Line> {
        let peer = self.mesh.linked().into_iter();
        let peer = peer.into_iter().find(|peer| hex(&peer.id.0) == id);
        let peer = peer.ok_or(PeerError::Away)?;
        Ok(Line {
            to: SocketAddr::new(peer.address, self.port + 1),
            secret: self.secret,
        })
    }
}

impl Drop for Peers {
    fn drop(&mut self) {
        self.over.store(true, SeqCst);
        if let Some(listening) = self.listening.take() {
            let _ = listening.join();
        }
    }
}

/// The way to one PC.
#[derive(Debug, Clone)]
pub struct Line {
    to: SocketAddr,
    secret: [u8; 32],
}

impl Line {
    /// For tests and for PCs whose port differs.
    pub fn new(to: SocketAddr, key: &Key) -> Self {
        Self {
            to,
            secret: key.sign(b"ai workspace projects 1"),
        }
    }

    /// Asks a question and reads the answer. Files that belong to it follow on the link.
    pub fn ask(&self, question: &Question) -> Result<(Answer, Link)> {
        let stream = TcpStream::connect_timeout(&self.to, DIAL).map_err(|_| PeerError::Away)?;
        let mut link = Link::open(stream, &self.secret, true)?;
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

fn listen(listener: &TcpListener, secret: &[u8; 32], host: &Arc<dyn Host>, over: &AtomicBool) {
    let busy = Arc::new(AtomicUsize::new(0));
    while !over.load(SeqCst) {
        let Ok((stream, from)) = listener.accept() else {
            thread::sleep(TICK);
            continue;
        };
        if busy.fetch_add(1, SeqCst) >= MOST_AT_ONCE {
            busy.fetch_sub(1, SeqCst);
            continue;
        }
        let (secret, host, busy) = (*secret, host.clone(), busy.clone());
        thread::spawn(move || {
            // The other PC sees a lost connection when this fails.
            let _ = serve(stream, &secret, host.as_ref(), &from.ip().to_string());
            busy.fetch_sub(1, SeqCst);
        });
    }
}

fn serve(stream: TcpStream, secret: &[u8; 32], host: &dyn Host, from: &str) -> Result<()> {
    stream.set_nonblocking(false)?;
    let mut link = Link::open(stream, secret, false)?;
    let question = match hear(&mut link) {
        Ok(question) => question,
        Err(PeerError::Version) => {
            let why = PeerError::Version.to_string();
            return Ok(say(&mut link, &Answer::Refused(why))?);
        }
        Err(error) => return Err(error),
    };
    link.wait_longer()?;
    let mut reply = Reply {
        link: &mut link,
        cut: false,
    };
    if let Err(why) = host.answer(from, question, &mut reply)
        && !reply.cut
    {
        say(&mut link, &Answer::Refused(why))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_gets_this_programs_port() {
        assert_eq!(with_port("laptop", PORT), "laptop:45992");
        assert_eq!(with_port("100.64.0.9", PORT), "100.64.0.9:45992");
        assert_eq!(with_port("laptop:5000", PORT), "laptop:5000");
    }

    #[test]
    fn every_pc_gets_an_id_of_its_own() {
        let id = new_id().unwrap();
        assert_eq!(id.len(), 32);
        assert_ne!(new_id().unwrap(), id);
    }
}
