//! Bringing a project up to date between the user's PCs.
//!
//! Each repository in the folder, and the files that belong to none, is a *part* and is exchanged on
//! its own. The state a PC hands out is a commit made from its working files, uncommitted ones
//! included, that follows on from the state it handed out or took over before and from its newest
//! commit. Git can then tell what each PC changed since they last agreed, however many PCs there are.
//!
//! Taking over a state changes the working files. The branch moves only when it just has to go
//! forward; two histories that went apart are left for the user's own Git. Everything is read with
//! the user's line endings, so files that differ only in those count as the same.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::{MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::projects::is_repository;
use crate::{Git, GitError, Result, clean, several};

/// The state this PC handed out or took over last.
const SHARED: &str = "refs/noah/shared";
/// What arrived from another PC, so Git's cleanup leaves it alone until it is taken over.
const INCOMING: &str = "refs/noah/incoming";
const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/// Commits a PC says it has, so the other one sends only what is new.
const MAX_HAVES: usize = 400;

/// How one part of a project stands on a PC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PartState {
    /// Relative to the project folder, with `/` separators; "" for the folder itself.
    pub path: String,
    /// False for the files of the folder that are in no repository.
    pub repo: bool,
    pub branch: Option<String>,
    /// The newest commit; `None` when there is none or its history is incomplete.
    pub head: Option<String>,
    /// The working files.
    pub tree: String,
    /// A commit that holds exactly those files, when there is one.
    pub at: Option<String>,
    /// Where the repository was cloned from.
    pub origin: Option<String>,
}

/// How this PC's project compares with another PC's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Standing {
    Same,
    /// The other PC has something this one does not.
    Theirs,
    /// Only this PC has something new.
    Ours,
}

/// Whose version to take for files both PCs changed in the same place.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Prefer {
    Ours,
    Theirs,
}

/// What taking over the other PC's state did to one part.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PartPull {
    pub path: String,
    /// Files that were written or deleted.
    pub files: u32,
    /// Commits the branch went forward.
    pub commits: u32,
    /// The files are up to date but the histories went apart, or the PCs are on different branches.
    pub apart: bool,
    /// The part was not on this PC before.
    pub added: bool,
    /// Left alone: files are there already, but not as the same kind of project.
    pub skipped: bool,
}

/// What it takes to go back to before.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PullUndo {
    before: String,
    parts: Vec<PartUndo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PartUndo {
    path: String,
    shared: Option<String>,
    /// The branch that went forward, from where and to where.
    moved: Option<(String, Option<String>, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Pulled {
    Done {
        parts: Vec<PartPull>,
        undo: PullUndo,
    },
    /// Nothing was changed: both PCs changed these files in the same place.
    Clash(Vec<String>),
}

/// A part of the project on this PC.
#[derive(Clone)]
struct Place {
    path: String,
    work: PathBuf,
    /// The store that stands in for a repository, for files that are in none.
    store: Option<PathBuf>,
    /// Filters off and the user's line endings on.
    settings: Vec<String>,
    /// Repositories inside this part, relative to it.
    inner: Vec<String>,
}

/// One entry of a comparison of two trees: what is there now, or `None` when it was deleted.
type Entry = Option<(String, String)>;

/// How one part comes out when both states are put together.
struct Plan {
    place: Place,
    theirs: PartState,
    ours: PartState,
    shared: Option<String>,
    ours_at: String,
    result: String,
    clashes: Vec<String>,
}

fn is_id(text: &str) -> bool {
    text.len() == 40 && text.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// A part's path as another PC sent it.
fn is_inside(path: &str) -> bool {
    path.is_empty()
        || (!path.contains([':', '\\'])
            && path.split('/').count() <= 8
            && Path::new(path).components().all(|part| {
                matches!(part, Component::Normal(name) if !name.eq_ignore_ascii_case(".git"))
            }))
}

/// An address a repository can be cloned from again, without a name and password in it.
fn plain_address(address: &str) -> Option<String> {
    let address = address.trim();
    if let Some((kind, rest)) = address.split_once("://") {
        if !matches!(kind, "https" | "http" | "ssh") {
            return None;
        }
        let (host, path) = rest.split_once('/')?;
        let (user, host) = match host.rsplit_once('@') {
            Some((user, host)) => (Some(user), host),
            None => (None, host),
        };
        // `git@` is no secret; anything with a password, or before an https address, may be.
        let user = user
            .filter(|user| kind == "ssh" && !user.contains(':'))
            .map(|user| format!("{user}@"))
            .unwrap_or_default();
        let fine = !host.is_empty() && !host.starts_with('-') && !user.starts_with('-');
        return fine.then(|| format!("{kind}://{user}{host}/{path}"));
    }
    // git@host:path
    let (host, path) = address.split_once(':')?;
    let fine = host.contains('@') && !address.starts_with('-') && !path.starts_with(':');
    fine.then(|| address.to_string())
}

impl Git {
    /// Each part has one index file for this, so only one exchange works at a time.
    fn exchanging(&self) -> MutexGuard<'_, ()> {
        self.exchange.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The parts of the project in `folder`, the folder itself first.
    fn places(&self, folder: &Path) -> Result<Vec<Place>> {
        let folder = clean(folder.canonicalize()?);
        let whole = self.open(&folder, false)?;
        if !whole.prefix.is_empty() {
            return Err(GitError::Invalid(
                "This project is a folder inside a larger Git repository. Add that repository's own folder to AI Workspace and share it instead."
                    .into(),
            ));
        }
        let settings = |filters: &[String], work: &Path| -> Vec<String> {
            let mut settings = filters.to_vec();
            settings.extend(self.line_endings(work));
            settings
        };
        let Some(joint) = &whole.joint else {
            return Ok(vec![Place {
                path: String::new(),
                settings: settings(&whole.filter_overrides, &whole.root),
                work: whole.root,
                store: None,
                inner: Vec::new(),
            }]);
        };
        Ok(joint
            .parts()
            .map(|(path, repo)| {
                let work = match path {
                    "" => whole.root.clone(),
                    path => whole.root.join(path),
                };
                let filters = repo.map_or(&[][..], |repo| &repo.filter_overrides);
                Place {
                    path: path.to_string(),
                    settings: settings(filters, &work),
                    work,
                    store: repo.is_none().then(|| joint.store().to_path_buf()),
                    inner: joint.inside(path),
                }
            })
            .collect())
    }

    /// A repository of the project, to move commits in and out of: that needs none of the settings,
    /// which take a while to find out. `None` when only [`Git::places`] can tell.
    fn repository_at(&self, folder: &Path, path: &str) -> Option<Place> {
        let folder = clean(folder.canonicalize().ok()?);
        let work = clean(folder.join(path).canonicalize().ok()?);
        // Not through a link to somewhere else.
        let here = work == folder.join(path) && work.join(".git").is_dir();
        here.then(|| Place {
            path: path.to_string(),
            work,
            store: None,
            settings: Vec::new(),
            inner: Vec::new(),
        })
    }

    /// Runs Git in a part, with `input` for it to read. Returns the exit code and what it wrote.
    fn at(
        &self,
        place: &Place,
        index: Option<&Path>,
        args: &[&str],
        input: Option<&[u8]>,
    ) -> Result<(i32, Vec<u8>)> {
        let mut command = self.command(&place.work, true);
        command.args(&place.settings).args(args);
        if let Some(store) = &place.store {
            command
                .env("GIT_DIR", store)
                .env("GIT_WORK_TREE", &place.work);
        }
        if let Some(index) = index {
            command.env("GIT_INDEX_FILE", index);
        }
        if input.is_some() {
            command.stdin(Stdio::piped());
        }
        let mut child = command.spawn()?;
        let writer = child.stdin.take().zip(input.map(<[u8]>::to_vec));
        let writer = writer.map(|(mut stdin, input)| {
            // On a thread of its own: Git may answer before it has read everything.
            std::thread::spawn(move || stdin.write_all(&input))
        });
        let output = child.wait_with_output()?;
        if let Some(writer) = writer {
            // Git stopping early shows in its exit code.
            let _ = writer.join();
        }
        let code = output.status.code().unwrap_or(-1);
        if code != 0 && !output.stderr.is_empty() {
            let detail = String::from_utf8_lossy(&output.stderr);
            return Err(GitError::Failed {
                command: args.first().copied().unwrap_or_default().into(),
                detail: detail.trim().chars().take(500).collect(),
            });
        }
        Ok((code, output.stdout))
    }

    fn text_at(&self, place: &Place, args: &[&str]) -> Result<String> {
        match self.at(place, None, args, None)? {
            (0, out) => Ok(String::from_utf8_lossy(&out).trim().to_string()),
            _ => Err(GitError::Failed {
                command: args.first().copied().unwrap_or_default().into(),
                detail: String::new(),
            }),
        }
    }

    fn id_at(&self, place: &Place, name: &str) -> Option<String> {
        self.text_at(place, &["rev-parse", "--verify", "--quiet", name])
            .ok()
            .filter(|id| is_id(id))
    }

    fn follows(&self, place: &Place, earlier: &str, later: &str) -> bool {
        earlier == later
            || self
                .at(
                    place,
                    None,
                    &["merge-base", "--is-ancestor", earlier, later],
                    None,
                )
                .is_ok_and(|(code, _)| code == 0)
    }

    /// The working files of a part as a tree. The index is kept, so the next time only files that
    /// changed are read.
    fn working_tree(&self, place: &Place, head: Option<&str>) -> Result<String> {
        let dir = self.stores.join("share");
        std::fs::create_dir_all(&dir)?;
        let index = dir.join(format!("{}.index", several::folder_name(&place.work)));
        // Left by an exchange that was cut off; no other one is working now.
        let _ = std::fs::remove_file(index.with_extension("index.lock"));
        let run = |args: &[&str]| self.at(place, Some(&index), args, None);
        match head {
            Some(head) => {
                if !index.is_file() || run(&["read-tree", "-m", head]).is_err() {
                    let _ = std::fs::remove_file(&index);
                    run(&["read-tree", head])?;
                }
            }
            None if index.is_file() => {
                // Files that are ignored by now.
                let (_, ignored) = run(&[
                    "ls-files",
                    "-z",
                    "--cached",
                    "--ignored",
                    "--exclude-standard",
                ])?;
                if !ignored.is_empty() {
                    self.at(
                        place,
                        Some(&index),
                        &["update-index", "-z", "--force-remove", "--stdin"],
                        Some(&ignored),
                    )?;
                }
            }
            None => {
                run(&["read-tree", "--empty"])?;
            }
        }
        let settings: Vec<&str> = place.settings.iter().map(String::as_str).collect();
        let mut env = vec![("GIT_INDEX_FILE", index.as_path())];
        if let Some(store) = &place.store {
            env.push(("GIT_DIR", store));
            env.push(("GIT_WORK_TREE", &place.work));
        }
        several::add_all(self, &place.work, &settings, &env, &place.inner)
    }

    fn part_state(&self, place: &Place) -> Result<PartState> {
        let repo = place.store.is_none();
        let head = repo.then(|| self.id_at(place, "HEAD")).flatten();
        let ask = |args: &'static [&'static str]| move || self.text_at(place, args);
        // Reading the files takes the longest, so the small questions are asked meanwhile.
        let (tree, whole, branch, origin) = std::thread::scope(|scope| {
            let small = repo.then(|| {
                (
                    scope.spawn(ask(&["rev-parse", "--is-shallow-repository"])),
                    scope.spawn(ask(&["symbolic-ref", "--quiet", "--short", "HEAD"])),
                    scope.spawn(ask(&["config", "--local", "--get", "remote.origin.url"])),
                )
            });
            let tree = self.working_tree(place, head.as_deref())?;
            let Some((shallow, branch, origin)) = small else {
                return Ok((tree, true, None, None));
            };
            let gone = || GitError::Invalid(GONE.into());
            // The commits before the oldest one it has are missing, so it cannot be handed on.
            let whole = shallow.join().map_err(|_| gone())?? == "false";
            let branch = branch.join().map_err(|_| gone())?.ok();
            let origin = origin.join().map_err(|_| gone())?.ok();
            Ok::<_, GitError>((
                tree,
                whole,
                branch,
                origin.as_deref().and_then(plain_address),
            ))
        })?;
        let head = head.filter(|_| whole);
        let holds = |commit: &String| {
            self.id_at(place, &format!("{commit}^{{tree}}")).as_ref() == Some(&tree)
        };
        let follows_head = |commit: &String| match &head {
            Some(head) => self.follows(place, head, commit),
            None => true,
        };
        let at = self
            .id_at(place, SHARED)
            .filter(|commit| holds(commit) && follows_head(commit))
            .or_else(|| head.clone().filter(holds));
        Ok(PartState {
            path: place.path.clone(),
            repo,
            branch,
            head,
            tree,
            at,
            origin,
        })
    }

    /// Like [`Git::part_state`], and makes the commit that holds the working files.
    fn part_offer(&self, place: &Place) -> Result<PartState> {
        let mut state = self.part_state(place)?;
        if state.at.is_none() {
            let shared = self.id_at(place, SHARED);
            let mut args = vec!["commit-tree", &state.tree, "-m", "NOAH: shared state"];
            if let Some(shared) = &shared {
                args.extend(["-p", shared]);
            }
            let known = |head: &&String| {
                shared
                    .as_ref()
                    .is_none_or(|shared| !self.follows(place, head, shared))
            };
            if let Some(head) = state.head.as_ref().filter(known) {
                args.extend(["-p", head]);
            }
            state.at = Some(self.text_at(place, &args)?);
        }
        if let Some(at) = &state.at {
            self.text_at(place, &["update-ref", SHARED, at])?;
        }
        Ok(state)
    }

    /// How the project stands now. Nothing in the folder or in its branches changes.
    pub fn share_look(&self, folder: &Path) -> Result<Vec<PartState>> {
        let _working = self.exchanging();
        let places = self.places(folder)?;
        several::each(&places, |place| self.part_state(place))
            .into_iter()
            .collect()
    }

    /// The project as it is handed to another PC: every part with the commit that holds its files.
    /// Files in no repository come last: a new folder has no place for them before.
    pub fn share_offer(&self, folder: &Path) -> Result<Vec<PartState>> {
        let _working = self.exchanging();
        let mut places = self.places(folder)?;
        places.sort_by_key(|place| place.store.is_some());
        several::each(&places, |place| self.part_offer(place))
            .into_iter()
            .collect()
    }

    /// Whether another PC, whose project stands as in `theirs`, has something this one does not.
    pub fn share_standing(&self, folder: &Path, theirs: &[PartState]) -> Result<Standing> {
        let _working = self.exchanging();
        let mut standing = Standing::Same;
        let places = self.places(folder)?;
        let states = several::each(theirs, |part| {
            place_of(&places, part)
                .map(|place| Ok::<_, GitError>((place, self.part_state(place)?)))
                .transpose()
        });
        for (part, state) in theirs.iter().zip(states) {
            let Some((place, ours)) = state? else {
                // A folder that cannot take the part would be reported as new for ever.
                if is_free(&folder.join(&part.path)) && part.repo {
                    return Ok(Standing::Theirs);
                }
                continue;
            };
            // The newest thing this PC has: anything behind it was taken over already.
            let newest: Vec<String> = [
                self.id_at(place, SHARED),
                ours.at.clone(),
                ours.head.clone(),
            ]
            .into_iter()
            .flatten()
            .collect();
            let known = |commit: &String| {
                newest
                    .iter()
                    .any(|newest| self.follows(place, commit, newest))
            };
            let files = part.tree == ours.tree || part.at.as_ref().is_some_and(known);
            let history = part.head.as_ref().is_none_or(known);
            if !files || !history {
                return Ok(Standing::Theirs);
            }
            if part.tree != ours.tree || part.head != ours.head {
                standing = Standing::Ours;
            }
        }
        let known = |place: &Place| theirs.iter().any(|part| part.path == place.path);
        if standing == Standing::Same && !places.iter().all(known) {
            standing = Standing::Ours;
        }
        Ok(standing)
    }

    /// The commits this PC has in each part, for the other one to leave out.
    pub fn share_haves(&self, folder: &Path) -> Result<BTreeMap<String, Vec<String>>> {
        let _working = self.exchanging();
        if !folder.is_dir() || self.open(folder, false).is_err() {
            return Ok(BTreeMap::new());
        }
        several::each(&self.places(folder)?, |place| {
            let mut commits: Vec<String> = self.id_at(place, SHARED).into_iter().collect();
            let whole = place.store.is_some()
                || self.text_at(place, &["rev-parse", "--is-shallow-repository"])? == "false";
            if whole {
                let most = format!("--max-count={}", MAX_HAVES / 2);
                let list = ["rev-list", &most, "--branches", "--remotes"];
                let listed = self.text_at(place, &list).unwrap_or_default();
                commits.extend(listed.lines().map(String::from));
            }
            Ok((place.path.clone(), commits))
        })
        .into_iter()
        .collect()
    }

    /// Writes everything `commit` needs that a PC with the commits in `haves` does not have.
    pub fn share_pack(
        &self,
        folder: &Path,
        path: &str,
        commit: &str,
        haves: &[String],
        out: &mut dyn Write,
    ) -> Result<()> {
        let place = match self.repository_at(folder, path) {
            Some(place) => place,
            None => self
                .places(folder)?
                .into_iter()
                .find(|place| place.path == path)
                .ok_or_else(|| GitError::Invalid(GONE.into()))?,
        };
        let place = &place;
        let asked: String = haves
            .iter()
            .filter(|have| is_id(have))
            .take(MAX_HAVES)
            .map(|have| format!("{have}\n"))
            .collect();
        let check = ["cat-file", "--batch-check=%(objecttype) %(objectname)"];
        let (_, found) = self.at(place, None, &check, Some(asked.as_bytes()))?;
        let mut wanted = format!("{commit}\n");
        for line in String::from_utf8_lossy(&found).lines() {
            if let Some(have) = line.strip_prefix("commit ") {
                wanted.push_str(&format!("^{have}\n"));
            }
        }
        let mut command = self.command(&place.work, true);
        command.args([
            "pack-objects",
            "--revs",
            "--stdout",
            "--thin",
            "--delta-base-offset",
            "--quiet",
        ]);
        if let Some(store) = &place.store {
            command.env("GIT_DIR", store);
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(wanted.as_bytes())?;
        }
        let copied = match child.stdout.take() {
            Some(mut stdout) => std::io::copy(&mut stdout, out),
            None => Ok(0),
        };
        if copied.is_err() {
            let _ = child.kill();
        }
        let status = child.wait()?;
        copied?;
        if status.success() {
            Ok(())
        } else {
            Err(GitError::Failed {
                command: "pack-objects".into(),
                detail: "The project could not be read.".into(),
            })
        }
    }

    /// Takes in what [`Git::share_pack`] wrote on the other PC. A repository that is not here yet is
    /// started. False when the part cannot be here, and nothing was read from `input` then.
    pub fn share_receive(
        &self,
        folder: &Path,
        part: &PartState,
        input: &mut dyn Read,
    ) -> Result<bool> {
        let _working = self.exchanging();
        let damaged = || GitError::Invalid("What the other PC sent is damaged. Try again.".into());
        let commit = part
            .at
            .as_deref()
            .filter(|at| is_id(at))
            .ok_or_else(damaged)?;
        if !is_inside(&part.path) || part.head.as_ref().is_some_and(|head| !is_id(head)) {
            return Err(damaged());
        }
        let known = part
            .repo
            .then_some(part.path.as_str())
            .and_then(|path| self.repository_at(folder, path))
            .or_else(|| {
                let places = self.places(folder).unwrap_or_default();
                place_of(&places, part).cloned()
            });
        let place = match known {
            Some(place) => place,
            None => {
                let dir = folder.join(&part.path);
                if !part.repo || !is_free(&dir) {
                    return Ok(false);
                }
                std::fs::create_dir_all(&dir)?;
                self.run(&dir, &["init", "--quiet", "--initial-branch=main"], &[])?;
                let dir = clean(dir.canonicalize()?);
                let started = Place {
                    path: part.path.clone(),
                    settings: self.line_endings(&dir),
                    work: dir,
                    store: None,
                    inner: Vec::new(),
                };
                if let Some(origin) = part.origin.as_deref().and_then(plain_address) {
                    self.text_at(&started, &["remote", "add", "--", "origin", &origin])?;
                }
                started
            }
        };
        let place = &place;
        let mut first = [0; 1];
        if input.read(&mut first)? == 1 {
            let mut command = self.command(&place.work, true);
            command.args(["index-pack", "--stdin", "--fix-thin"]);
            if let Some(store) = &place.store {
                command.env("GIT_DIR", store);
            }
            let mut child = command
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?;
            let copied = match child.stdin.take() {
                Some(mut stdin) => stdin
                    .write_all(&first)
                    .and_then(|()| std::io::copy(input, &mut stdin).map(drop)),
                None => Ok(()),
            };
            let status = child.wait()?;
            copied?;
            if !status.success() {
                return Err(damaged());
            }
        }
        // Nothing is taken over unless all of it is here.
        let list = ["rev-list", "--objects", "--quiet", commit, "--not", "--all"];
        self.text_at(place, &list).map_err(|_| damaged())?;
        self.text_at(place, &["update-ref", INCOMING, commit])?;
        Ok(true)
    }

    /// What differs between two trees, by path.
    fn entries(&self, place: &Place, from: &str, to: &str) -> Result<BTreeMap<String, Entry>> {
        let args = ["diff-tree", "-r", "-z", "--raw", "--no-renames", from, to];
        let (_, out) = self.at(place, None, &args, None)?;
        let out = String::from_utf8_lossy(&out);
        let mut fields = out.split('\0').filter(|field| !field.is_empty());
        let mut entries = BTreeMap::new();
        while let (Some(about), Some(path)) = (fields.next(), fields.next()) {
            let about: Vec<&str> = about.trim_start_matches(':').split(' ').collect();
            let [_, mode, _, id, kind] = about[..] else {
                continue;
            };
            // A link to another repository has no files here.
            if mode != "160000" {
                let entry = (kind != "D").then(|| (mode.to_string(), id.to_string()));
                entries.insert(path.to_string(), entry);
            }
        }
        Ok(entries)
    }

    /// Both versions of a text file in one, or `None` when they changed the same lines.
    fn merged_text(
        &self,
        place: &Place,
        base: &str,
        ours: &str,
        theirs: &str,
    ) -> Result<Option<String>> {
        let scratch = tempfile::Builder::new().prefix("noah-merge-").tempdir()?;
        let mut names = Vec::new();
        for (name, id) in [("ours", ours), ("base", base), ("theirs", theirs)] {
            let (_, text) = self.at(place, None, &["cat-file", "blob", id], None)?;
            let file = scratch.path().join(name);
            std::fs::write(&file, text)?;
            names.push(file.to_string_lossy().into_owned());
        }
        let args = ["merge-file", "-p", "-q", &names[0], &names[1], &names[2]];
        // Git also refuses here when the file is not text.
        let Ok((0, text)) = self.at(place, None, &args, None) else {
            return Ok(None);
        };
        let (_, id) = self.at(place, None, &["hash-object", "-w", "--stdin"], Some(&text))?;
        Ok(Some(String::from_utf8_lossy(&id).trim().to_string()))
    }

    fn plan(&self, place: Place, theirs: PartState, prefer: Option<Prefer>) -> Result<Plan> {
        let shared = self.id_at(&place, SHARED);
        let ours = self.part_offer(&place)?;
        let (Some(ours_at), Some(theirs_at)) = (ours.at.clone(), theirs.at.clone()) else {
            return Err(GitError::Invalid(GONE.into()));
        };
        let mut plan = Plan {
            place,
            theirs,
            ours,
            shared,
            result: ours_at.clone(),
            ours_at,
            clashes: Vec::new(),
        };
        let place = &plan.place;
        if self.follows(place, &theirs_at, &plan.ours_at) {
            return Ok(plan);
        }
        let nothing_here =
            plan.ours.head.is_none() && plan.shared.is_none() && plan.ours.tree == EMPTY_TREE;
        if nothing_here || self.follows(place, &plan.ours_at, &theirs_at) {
            plan.result = theirs_at;
            return Ok(plan);
        }
        let base = self
            .text_at(place, &["merge-base", &plan.ours_at, &theirs_at])
            .unwrap_or_else(|_| EMPTY_TREE.into());
        let mine = self.entries(place, &base, &plan.ours_at)?;
        let other = self.entries(place, &base, &theirs_at)?;
        let mut take: BTreeMap<String, Entry> = BTreeMap::new();
        for (path, theirs) in other {
            let Some(ours) = mine.get(&path) else {
                take.insert(path, theirs);
                continue;
            };
            if *ours == theirs {
                continue;
            }
            let before = self.id_at(place, &format!("{base}:{path}"));
            if let (Some((mode, ours)), Some((_, theirs)), Some(before)) = (ours, &theirs, before)
                && let Some(both) = self.merged_text(place, &before, ours, theirs)?
            {
                take.insert(path, Some((mode.clone(), both)));
                continue;
            }
            match prefer {
                None => plan.clashes.push(path),
                Some(Prefer::Ours) => {}
                Some(Prefer::Theirs) => {
                    take.insert(path, theirs);
                }
            }
        }
        if !plan.clashes.is_empty() {
            return Ok(plan);
        }
        let scratch = tempfile::Builder::new().prefix("noah-index-").tempdir()?;
        let index = scratch.path().join("index");
        self.at(place, Some(&index), &["read-tree", &plan.ours_at], None)?;
        // Deleted ones first, so a file can take the place of a folder.
        let mut lines = String::new();
        for (path, _) in take.iter().filter(|(_, entry)| entry.is_none()) {
            lines.push_str(&format!("0 {}\t{path}\0", "0".repeat(40)));
        }
        for (path, entry) in &take {
            if let Some((mode, id)) = entry {
                lines.push_str(&format!("{mode} {id}\t{path}\0"));
            }
        }
        let update = ["update-index", "-z", "--index-info"];
        self.at(place, Some(&index), &update, Some(lines.as_bytes()))?;
        let (_, tree) = self.at(place, Some(&index), &["write-tree"], None)?;
        let tree = String::from_utf8_lossy(&tree).trim().to_string();
        let both = [
            "commit-tree",
            &tree,
            "-m",
            "NOAH: both PCs together",
            "-p",
            &plan.ours_at,
            "-p",
            &theirs_at,
        ];
        plan.result = self.text_at(place, &both)?;
        Ok(plan)
    }

    /// Puts what arrived together with what is here. All parts change or none does.
    pub fn share_merge(
        &self,
        folder: &Path,
        theirs: &[PartState],
        prefer: Option<Prefer>,
    ) -> Result<Pulled> {
        let _working = self.exchanging();
        let places = self.places(folder)?;
        let planned = several::each(theirs, |part| {
            let Some(place) = place_of(&places, part) else {
                return Ok(None);
            };
            // Only what has arrived.
            if self.id_at(place, INCOMING) != part.at {
                return Ok(None);
            }
            if place.store.is_none()
                && let Some(reason) =
                    self.busy(&self.open_one(&place.work, false)?, false, false)?
            {
                return Err(GitError::Invalid(reason));
            }
            self.plan(place.clone(), part.clone(), prefer).map(Some)
        });
        let mut plans = Vec::new();
        let mut skipped = Vec::new();
        for (part, plan) in theirs.iter().zip(planned) {
            match plan? {
                Some(plan) => plans.push(plan),
                None => skipped.push(part.path.clone()),
            }
        }
        let clashes: Vec<String> = plans
            .iter()
            .flat_map(|plan| {
                plan.clashes
                    .iter()
                    .map(|file| match plan.place.path.as_str() {
                        "" => file.clone(),
                        path => format!("{path}/{file}"),
                    })
            })
            .collect();
        if !clashes.is_empty() {
            return Ok(Pulled::Clash(clashes));
        }

        let whole = self.open(folder, false)?;
        let before = whole.snapshot("NOAH: before taking over another PC's work")?;
        let before = whole.keep("pull/before", &before)?;
        let mut undo = PullUndo {
            before,
            parts: Vec::new(),
        };
        let mut parts = Vec::new();
        let mut failed = None;
        for (plan, taken) in plans
            .iter()
            .zip(several::each(&plans, |plan| self.take_over(plan)))
        {
            let moved = match taken {
                Ok((part, moved)) => {
                    parts.push(part);
                    moved
                }
                // Such as a file another program has open.
                Err(error) => {
                    failed = Some(error);
                    None
                }
            };
            undo.parts.push(PartUndo {
                path: plan.place.path.clone(),
                shared: plan.shared.clone(),
                moved,
            });
        }
        if let Some(error) = failed {
            let _ = self.go_back(folder, &undo);
            return Err(error);
        }
        parts.extend(skipped.into_iter().map(|path| PartPull {
            path,
            files: 0,
            commits: 0,
            apart: false,
            added: false,
            skipped: true,
        }));
        Ok(Pulled::Done { parts, undo })
    }

    #[allow(clippy::type_complexity)]
    fn take_over(
        &self,
        plan: &Plan,
    ) -> Result<(PartPull, Option<(String, Option<String>, String)>)> {
        let place = &plan.place;
        let changes = self.entries(place, &plan.ours_at, &plan.result)?;
        self.write_files(place, &plan.result, &changes)?;
        let mut done = PartPull {
            path: place.path.clone(),
            files: changes.len() as u32,
            commits: 0,
            apart: false,
            added: plan.ours.head.is_none()
                && plan.shared.is_none()
                && plan.ours.tree == EMPTY_TREE,
            skipped: false,
        };
        let mut moved = None;
        if let Some(to) = &plan.theirs.head {
            let from = self.id_at(place, "HEAD");
            let forward = from
                .as_ref()
                .is_none_or(|from| from != to && self.follows(place, from, to));
            let behind = from
                .as_ref()
                .is_some_and(|from| self.follows(place, to, from));
            // A branch without a commit yet takes the other PC's name.
            let branch = match (&from, &plan.ours.branch, &plan.theirs.branch) {
                (None, _, theirs) => {
                    let name = theirs.clone().unwrap_or_else(|| "main".into());
                    let check = ["check-ref-format", "--branch", &name];
                    self.text_at(place, &check).is_ok().then_some(name)
                }
                (Some(_), Some(ours), Some(theirs)) if ours == theirs => Some(ours.clone()),
                _ => None,
            };
            match branch.filter(|_| forward) {
                Some(branch) => {
                    let reference = format!("refs/heads/{branch}");
                    let old = from.clone().unwrap_or_else(|| "0".repeat(40));
                    let note = "NOAH: brought up to date from another PC";
                    if from.is_none() {
                        self.text_at(place, &["symbolic-ref", "HEAD", &reference])?;
                    }
                    self.text_at(place, &["update-ref", "-m", note, &reference, to, &old])?;
                    // What is staged was meant for the commit before.
                    self.text_at(place, &["reset", "--quiet"])?;
                    let range = match &from {
                        Some(from) => format!("{from}..{to}"),
                        None => to.clone(),
                    };
                    let count = self.text_at(place, &["rev-list", "--count", &range])?;
                    done.commits = count.parse().unwrap_or(0);
                    moved = Some((branch, from, to.clone()));
                }
                None => done.apart = !behind,
            }
        }
        self.text_at(place, &["update-ref", SHARED, &plan.result])?;
        Ok((done, moved))
    }

    fn write_files(
        &self,
        place: &Place,
        from: &str,
        changes: &BTreeMap<String, Entry>,
    ) -> Result<()> {
        let mut folders = BTreeSet::new();
        for (path, _) in changes.iter().filter(|(_, entry)| entry.is_none()) {
            let full = place.work.join(path);
            if full.is_file() || full.is_symlink() {
                std::fs::remove_file(&full)?;
            }
            folders.extend(full.ancestors().skip(1).map(Path::to_path_buf));
        }
        // The deepest ones first; only empty ones go.
        for folder in folders.iter().rev() {
            if *folder != place.work && folder.starts_with(&place.work) {
                let _ = std::fs::remove_dir(folder);
            }
        }
        let written: String = changes
            .iter()
            .filter(|(_, entry)| entry.is_some())
            .map(|(path, _)| format!("{path}\0"))
            .collect();
        if !written.is_empty() {
            let source = format!("--source={from}");
            let args = [
                "restore",
                &source,
                "--worktree",
                "--pathspec-from-file=-",
                "--pathspec-file-nul",
            ];
            self.at(place, None, &args, Some(written.as_bytes()))?;
        }
        Ok(())
    }

    /// Goes back to before the last time another PC's state was taken over. Returns how many files
    /// were put back.
    pub fn share_undo(&self, folder: &Path, undo: &PullUndo) -> Result<usize> {
        let _working = self.exchanging();
        self.go_back(folder, undo)
    }

    fn go_back(&self, folder: &Path, undo: &PullUndo) -> Result<usize> {
        let changes = self
            .open_holding(folder, &undo.before)?
            .undo_to(&undo.before)?;
        let places = self.places(folder)?;
        for part in &undo.parts {
            let Some(place) = places.iter().find(|place| place.path == part.path) else {
                continue;
            };
            if let Some((branch, from, to)) = &part.moved
                && self.id_at(place, "HEAD").as_ref() == Some(to)
            {
                let reference = format!("refs/heads/{branch}");
                let note = "NOAH: undo";
                match from {
                    Some(from) => {
                        self.text_at(place, &["update-ref", "-m", note, &reference, from, to])?;
                        self.text_at(place, &["reset", "--quiet"])?;
                    }
                    None => {
                        self.text_at(place, &["update-ref", "-d", &reference, to])?;
                        self.text_at(place, &["read-tree", "--empty"])?;
                    }
                }
            }
            match &part.shared {
                Some(shared) => self.text_at(place, &["update-ref", SHARED, shared])?,
                None => self.text_at(place, &["update-ref", "-d", SHARED])?,
            };
        }
        Ok(changes.len())
    }
}

/// The part here that is the same part as on the other PC.
fn place_of<'p>(places: &'p [Place], part: &PartState) -> Option<&'p Place> {
    places
        .iter()
        .find(|place| place.path == part.path && place.store.is_none() == part.repo)
}

/// Whether a repository can be started there: nothing is in the way.
fn is_free(dir: &Path) -> bool {
    match std::fs::read_dir(dir) {
        Ok(mut entries) => entries.next().is_none(),
        Err(_) => !dir.exists() && !is_repository(dir),
    }
}

const GONE: &str = "That project is no longer in this folder.";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_is_handed_on_without_its_password() {
        let plain = |address: &str| plain_address(address);
        assert_eq!(
            plain("https://me:secret@github.com/a/b.git").as_deref(),
            Some("https://github.com/a/b.git")
        );
        assert_eq!(
            plain("https://token@github.com/a/b").as_deref(),
            Some("https://github.com/a/b")
        );
        assert_eq!(
            plain("ssh://git@host:22/a").as_deref(),
            Some("ssh://git@host:22/a")
        );
        assert_eq!(
            plain("git@github.com:a/b.git").as_deref(),
            Some("git@github.com:a/b.git")
        );
        for refused in [
            "ext::sh -c calc",
            "file:///C:/a",
            "C:/repos/a",
            "--upload-pack=calc@x:y",
            "ssh://-oProxyCommand=calc/a",
            "",
        ] {
            assert_eq!(plain(refused), None, "{refused}");
        }
    }

    #[test]
    fn a_part_stays_inside_the_folder() {
        for fine in ["", "shop", "apps/api"] {
            assert!(is_inside(fine), "{fine}");
        }
        for refused in [
            "..",
            "a/../..",
            "/a",
            "C:/a",
            "a\\b",
            "a/.git",
            ".GIT/hooks",
        ] {
            assert!(!is_inside(refused), "{refused}");
        }
    }
}
