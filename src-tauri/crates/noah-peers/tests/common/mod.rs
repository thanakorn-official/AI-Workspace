//! What Cast does for AI Workspace, on its own: PCs that have one key, all on this computer. It moves
//! no pointer and opens no window.

use std::io;
use std::net::Ipv4Addr;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;

use castnoah_share::door::{Door, House};
use castnoah_share::key::Key;
use castnoah_share::layout::Layout;
use castnoah_share::mesh::Options;
use castnoah_share::node::{Clipboard, Desk, News, Node, Setup};
use castnoah_share::steer::Allowed;
use castnoah_share::visit::Within;
use castnoah_share::wire::{self, Around, Closed, Edge, Id, Near, Place, Rights};

struct Nothing;

impl Desk for Nothing {
    fn hide(&mut self) {}
    fn show(&mut self, _: Option<Edge>) {}
    fn welcome(&mut self, _: Edge) {}
    fn farewell(&mut self) {}
    fn step(&mut self, _: i32, _: i32) -> Option<Edge> {
        None
    }
    fn button(&mut self, _: u8, _: bool) {}
    fn wheel(&mut self, _: bool, _: i16) {}
    fn press(&mut self, _: wire::Key, _: bool) {}
}

impl Clipboard for Nothing {
    fn copied(&mut self) -> Option<(u32, String)> {
        None
    }
    fn take(&mut self, _: &str) -> Option<u32> {
        None
    }
}

struct OfNode(Arc<Node>);

impl House for OfNode {
    fn around(&self) -> Around {
        let view = self.0.view();
        let near = view.linked.into_iter().map(|pc| {
            let (allowed, lets) = view.rights.get(&pc.id).copied().unwrap_or_default();
            Near {
                id: pc.id,
                name: pc.name,
                address: pc.address.to_string(),
                lets,
                allowed,
            }
        });
        Around {
            on: true,
            has_key: true,
            stuck: false,
            near: near.collect(),
        }
    }

    fn enter(&self, id: Id, to: Place) -> Result<Within, Closed> {
        self.0.mesh().enter(id, to)
    }
}

pub struct Cast {
    node: Arc<Node>,
    door: Arc<Mutex<Option<Arc<Door>>>>,
}

impl Cast {
    /// `folder` is where Cast keeps its things, `call` the port of another one to connect to.
    pub fn open(
        folder: &Path,
        number: u8,
        name: &str,
        key: &Key,
        call: Option<u16>,
    ) -> io::Result<Cast> {
        let door = Arc::new(Mutex::new(None::<Arc<Door>>));
        let behind = door.clone();
        let setup = Setup {
            me: Id([number; 16]),
            name: name.into(),
            key: key.clone(),
            layout: Layout::default(),
            allowed: Allowed::default(),
            options: Options {
                at: Ipv4Addr::LOCALHOST,
                port: 0,
                calls: false,
                addresses: call
                    .iter()
                    .map(|port| format!("127.0.0.1:{port}"))
                    .collect(),
            },
        };
        let node = Node::start(setup, Nothing, Nothing, move |news| {
            let door = behind.lock().unwrap_or_else(PoisonError::into_inner);
            let Some(door) = door.clone() else { return };
            match news {
                News::Changed => door.changed(),
                News::Visited(visitor) => {
                    thread::spawn(move || door.receive(visitor, "the other PC"));
                }
                _ => {}
            }
        })?;
        let node = Arc::new(node);
        let opened = Door::open(folder, OfNode(node.clone()))?;
        *door.lock().unwrap_or_else(PoisonError::into_inner) = Some(Arc::new(opened));
        Ok(Cast { node, door })
    }

    pub fn port(&self) -> u16 {
        self.node.port()
    }

    /// Whether the PC with that number may use the projects here.
    pub fn allow(&self, number: u8, projects: bool) {
        let rights = Rights {
            projects,
            ..Rights::default()
        };
        self.node
            .handle()
            .with(|steer| steer.allow(Id([number; 16]), rights));
    }
}

impl Drop for Cast {
    fn drop(&mut self) {
        let door = self
            .door
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        drop(door);
    }
}
