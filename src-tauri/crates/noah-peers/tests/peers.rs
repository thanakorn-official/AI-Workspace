//! AI Workspace on two PCs that Cast connects, all on this computer: nothing here is reachable from the
//! network.

mod common;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::time::{Duration, Instant};

use castnoah_share::key::Key;
use common::Cast;
use noah_gitops::{Git, Pulled};
use noah_peers::{
    Answer, Cast as State, FarProject, Host, Line, Offer, PeerError, Peers, Question, Reply, fetch,
    receive_stream, send_parts,
};

struct Desk(&'static str);

impl Host for Desk {
    fn answer(&self, _: &str, question: Question, reply: &mut Reply) -> Result<(), String> {
        match question {
            Question::List => {
                reply.say(&Answer::List(vec![FarProject {
                    id: "p1".into(),
                    name: self.0.into(),
                }]))?;
                reply.stream(|out| out.write_all(&[9; 200_000]).map_err(|e| e.to_string()))
            }
            _ => Err("That project is not shared.".into()),
        }
    }
}

fn start(folder: &Path, host: impl Host) -> (Peers, Arc<AtomicUsize>) {
    let changes = Arc::new(AtomicUsize::new(0));
    let count = changes.clone();
    let peers = Peers::start(folder.into(), Arc::new(host), move || {
        count.fetch_add(1, SeqCst);
    });
    (peers.unwrap(), changes)
}

/// The way to the only other PC, once it answers.
fn line(peers: &Peers) -> Line {
    until(|| peers.linked().iter().any(|peer| peer.lets == Some(true)));
    let line = peers.line_to(&peers.linked()[0].id).unwrap();
    until(|| {
        !matches!(
            line.ask(&Question::List),
            Err(PeerError::Away | PeerError::NobodyHome)
        )
    });
    line
}

fn until(what: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_secs(15);
    while !what() {
        assert!(Instant::now() < end, "it never happened");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_pc_is_found_asked_and_missed() {
    let dir = tempfile::tempdir().unwrap();
    let (at_desk, at_laptop) = (dir.path().join("desk"), dir.path().join("laptop"));
    let key = Key::random().unwrap();
    // The programs may be there before Cast is.
    let (laptop, changes) = start(&at_laptop, Desk("laptop"));
    until(|| changes.load(SeqCst) > 0);
    assert_eq!(laptop.cast(), State::Closed);
    let cast = Cast::open(&at_desk, 1, "DESK", &key, None).unwrap();
    let near = Cast::open(&at_laptop, 2, "LAPTOP", &key, Some(cast.port())).unwrap();
    until(|| laptop.cast() == State::On && !laptop.linked().is_empty());
    let found = laptop.linked().remove(0);
    assert_eq!(found.name, "DESK");
    let line_to_desk = laptop.line_to(&found.id).unwrap();
    until(|| {
        matches!(
            line_to_desk.ask(&Question::List),
            Err(PeerError::NobodyHome)
        )
    });

    let (desk, _) = start(&at_desk, Desk("desk"));
    let there = line(&laptop);
    let (answer, mut link) = there.ask(&Question::List).unwrap();
    assert!(matches!(&answer, Answer::List(list) if list[0].name == "desk"));
    let length = receive_stream(&mut link, |files| {
        std::io::copy(files, &mut std::io::sink()).unwrap()
    });
    assert_eq!(length.unwrap(), 200_000);
    let look = Question::Look {
        project: "x".into(),
    };
    let refused = there.ask(&look).err().unwrap();
    assert_eq!(refused.to_string(), "That project is not shared.");

    // Its user takes the right back, in Cast.
    cast.allow(2, false);
    until(|| laptop.linked()[0].lets == Some(false));
    assert!(matches!(
        there.ask(&Question::List),
        Err(PeerError::NotAllowed)
    ));
    assert!(!desk.linked()[0].allowed);
    // The other way is another right.
    let (answer, _) = line(&desk).ask(&Question::List).unwrap();
    assert!(matches!(&answer, Answer::List(list) if list[0].name == "laptop"));
    cast.allow(2, true);
    until(|| there.ask(&Question::List).is_ok());

    drop(cast);
    until(|| laptop.linked().is_empty() && desk.cast() == State::Closed);
    assert!(matches!(there.ask(&Question::List), Err(PeerError::Away)));
    drop(near);
    until(|| laptop.cast() == State::Closed);
    assert!(matches!(laptop.line_to("nobody"), Err(PeerError::Away)));
}

/// Hands out one folder.
struct Folder {
    git: Git,
    folder: PathBuf,
}

impl Host for Folder {
    fn answer(&self, _: &str, question: Question, reply: &mut Reply) -> Result<(), String> {
        let Question::Get { project, haves } = question else {
            return Err("something else".into());
        };
        assert_eq!(project, "p1");
        let parts = self.git.share_offer(&self.folder).unwrap();
        reply.say(&Answer::Offer(Box::new(Offer {
            name: "shop".into(),
            parts: parts.clone(),
            memory: "Use tabs".into(),
            notes: Vec::new(),
            setup: None,
        })))?;
        send_parts(&self.git, &self.folder, &parts, &haves, reply)
    }
}

#[test]
fn a_project_crosses_the_connection_whole() {
    let dir = tempfile::tempdir().unwrap();
    let git = |name: &str| {
        Git::find(std::env::var("PATH").ok().as_deref())
            .unwrap()
            .with_stores(dir.path().join(name))
    };
    let (theirs, ours) = (dir.path().join("theirs"), dir.path().join("ours"));
    std::fs::create_dir_all(theirs.join("api")).unwrap();
    std::fs::create_dir_all(&ours).unwrap();
    // More than one part of a message holds, and nothing that packs well.
    let mut seed = 1_u32;
    let big: Vec<u8> = std::iter::repeat_with(|| {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (seed >> 24) as u8
    })
    .take(400_000)
    .collect();
    let there = git("their-data");
    std::fs::write(theirs.join("api/photo.bin"), &big).unwrap();
    std::fs::write(theirs.join("api/package.json"), "{}").unwrap();
    there.start(&theirs, "api").unwrap();
    std::fs::write(theirs.join("plan.md"), "plan").unwrap();

    let (at_desk, at_laptop) = (dir.path().join("desk"), dir.path().join("laptop"));
    let key = Key::random().unwrap();
    let cast = Cast::open(&at_desk, 1, "DESK", &key, None).unwrap();
    let _near = Cast::open(&at_laptop, 2, "LAPTOP", &key, Some(cast.port())).unwrap();
    let host = Folder {
        git: there,
        folder: theirs.clone(),
    };
    let _desk = start(&at_desk, host);
    let (laptop, _) = start(&at_laptop, Desk("laptop"));
    let line = line(&laptop);
    let here = git("our-data");
    // The second time there is nothing left to send.
    for _ in 0..2 {
        let offer = fetch(&line, &here, "p1", &ours).unwrap();
        assert_eq!(offer.memory, "Use tabs");
        let pulled = here.share_merge(&ours, &offer.parts, None).unwrap();
        assert!(matches!(pulled, Pulled::Done { .. }));
        assert_eq!(std::fs::read(ours.join("api/photo.bin")).unwrap(), big);
        assert_eq!(std::fs::read(ours.join("plan.md")).unwrap(), b"plan");
    }
}
