//! PCs with the same key, all on this computer: nothing here is reachable from the network.

use std::net::{Ipv4Addr, TcpListener};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::time::{Duration, Instant};

use noah_gitops::{Git, Pulled};
use noah_peers::{
    Answer, FarProject, Host, Key, Offer, PeerError, Peers, Question, Reply, Settings, fetch,
    new_id, receive_stream, send_parts,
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

/// A port that is free, and so is the next one. No two tests get the same, and Windows hands out only
/// higher ones by itself.
fn port() -> u16 {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let first = 20_000 + (std::process::id() % 900) as usize * 20;
    loop {
        let port = (first + NEXT.fetch_add(2, SeqCst)) as u16;
        let free = |port| TcpListener::bind(("127.0.0.1", port)).is_ok();
        if free(port) && free(port + 1) {
            return port;
        }
    }
}

fn start(name: &'static str, key: &Key, port: u16, to: &[u16]) -> (Peers, Arc<AtomicUsize>) {
    let changes = Arc::new(AtomicUsize::new(0));
    let count = changes.clone();
    let settings = Settings {
        id: new_id().unwrap(),
        name: name.into(),
        key: key.clone(),
        addresses: to.iter().map(|port| format!("127.0.0.1:{port}")).collect(),
        at: Ipv4Addr::LOCALHOST,
        port,
        search: false,
    };
    let peers = Peers::start(settings, Arc::new(Desk(name)), move || {
        count.fetch_add(1, SeqCst);
    });
    (peers.unwrap(), changes)
}

fn until(what: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_secs(15);
    while !what() {
        assert!(Instant::now() < end, "it never happened");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_pc_with_the_key_is_found_asked_and_missed() {
    let key = Key::random().unwrap();
    let (at_desk, at_laptop) = (port(), port());
    let (desk, _) = start("desk", &key, at_desk, &[]);
    let (laptop, changes) = start("laptop", &key, at_laptop, &[at_desk]);
    until(|| !laptop.linked().is_empty());
    let found = laptop.linked().remove(0);
    assert_eq!(found.name, "desk");
    assert!(changes.load(SeqCst) > 0);

    // The desk was started with its own port, so the question goes there.
    let to = ([127, 0, 0, 1], at_desk + 1).into();
    let line = noah_peers::Line::new(to, &key);
    let (answer, mut link) = line.ask(&Question::List).unwrap();
    assert!(matches!(&answer, Answer::List(list) if list[0].name == "desk"));
    let length = receive_stream(&mut link, |files| {
        std::io::copy(files, &mut std::io::sink()).unwrap()
    });
    assert_eq!(length.unwrap(), 200_000);
    let look = Question::Look {
        project: "x".into(),
    };
    let refused = line.ask(&look).err().unwrap();
    assert_eq!(refused.to_string(), "That project is not shared.");

    let stranger = noah_peers::Line::new(to, &Key::random().unwrap());
    assert!(matches!(
        stranger.ask(&Question::List),
        Err(PeerError::Lost(_))
    ));

    drop(desk);
    until(|| laptop.linked().is_empty());
    assert!(matches!(laptop.line_to(&found.id), Err(PeerError::Away)));
    assert!(matches!(line.ask(&Question::List), Err(PeerError::Away)));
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
    // More than one encrypted message holds, and nothing that packs well.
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

    let key = Key::random().unwrap();
    let port = port();
    let settings = Settings {
        id: new_id().unwrap(),
        name: "desk".into(),
        key: key.clone(),
        addresses: Vec::new(),
        at: Ipv4Addr::LOCALHOST,
        port,
        search: false,
    };
    let host = Folder {
        git: there,
        folder: theirs.clone(),
    };
    let _desk = Peers::start(settings, Arc::new(host), || {}).unwrap();
    let line = noah_peers::Line::new(([127, 0, 0, 1], port + 1).into(), &key);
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

#[test]
fn a_pc_can_connect_anew_while_others_are_linked() {
    let key = Key::random().unwrap();
    let (at_desk, at_laptop) = (port(), port());
    let (laptop, _) = start("laptop", &key, at_laptop, &[at_desk]);
    // As when the user changes the key or an address: the same port is used again at once.
    for _ in 0..3 {
        let (desk, _) = start("desk", &key, at_desk, &[]);
        until(|| !desk.linked().is_empty() && !laptop.linked().is_empty());
        drop(desk);
    }
}
