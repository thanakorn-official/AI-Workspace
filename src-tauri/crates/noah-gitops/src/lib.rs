//! NOAH's use of Git. Agents edit project files directly; Git is how NOAH sees what they changed and
//! how it puts things back.
//!
//! - A snapshot records the whole working folder (committed, uncommitted and new files, minus what
//!   `.gitignore` excludes) as a commit object, built with a temporary index. The user's branch,
//!   index and stash are never touched.
//! - Comparing two snapshots gives exactly the files that changed in between.
//! - Restoring writes files back from a snapshot (or deletes files the snapshot did not have).
//! - A folder that holds several repositories (or a repository with others inside it) is recorded as
//!   one: see [`several`].
//! - A worktree is a second working folder of the same repository, checked out at a snapshot, so a
//!   task can work beside others without touching the project folder. Its accepted changes are
//!   copied into the project folder with [`Repo::apply`].
//!
//! Git runs without the user's global and system config and with hooks pointed at a folder
//! that cannot exist, so nothing in the user's own Git setup runs as a side effect.

pub mod exchange;
pub mod projects;
pub mod scope;
mod several;

pub use exchange::{PartPull, PartState, Prefer, PullUndo, Pulled, Standing};
pub use projects::{ProjectInfo, RepoState};

use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, thiserror::Error)]
pub enum GitError {
    #[error("Git was not found. Install Git for Windows, then try again.")]
    NotFound,
    #[error("git {command} failed: {detail}")]
    Failed { command: String, detail: String },
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    Io(#[from] std::io::Error),
}

pub type Result<T> = std::result::Result<T, GitError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Change {
    /// Relative to the repository root, with `/` separators.
    pub path: String,
    pub kind: ChangeKind,
}

/// The Git program, and a hooks folder that cannot exist.
#[derive(Clone)]
pub struct Git {
    program: PathBuf,
    /// A path inside the Git program file. No folder can ever be made there, so Git finds no hooks,
    /// and nothing has to be created (or is left behind when NOAH is killed).
    hooks: PathBuf,
    /// Where the joint snapshots of folders with several repositories are kept.
    stores: PathBuf,
    /// Held while a project is exchanged with another PC.
    exchange: std::sync::Arc<std::sync::Mutex<()>>,
}

const IDENTITY: [(&str, &str); 4] = [
    ("GIT_AUTHOR_NAME", "NOAH"),
    ("GIT_AUTHOR_EMAIL", "noah@local.invalid"),
    ("GIT_COMMITTER_NAME", "NOAH"),
    ("GIT_COMMITTER_EMAIL", "noah@local.invalid"),
];

impl Git {
    /// Finds `git` on PATH.
    pub fn find(path_var: Option<&str>) -> Result<Self> {
        let file = if cfg!(windows) { "git.exe" } else { "git" };
        let separator = if cfg!(windows) { ';' } else { ':' };
        let program = path_var
            .unwrap_or("")
            .split(separator)
            .filter(|entry| Path::new(entry).is_absolute())
            .map(|entry| Path::new(entry).join(file))
            .find(|candidate| candidate.is_file())
            .ok_or(GitError::NotFound)?;
        Self::new(program)
    }

    pub fn new(program: PathBuf) -> Result<Self> {
        if !program.is_file() {
            return Err(GitError::NotFound);
        }
        let hooks = program.join("no-hooks");
        Ok(Self {
            program,
            hooks,
            stores: std::env::temp_dir().join("noah-snapshots"),
            exchange: Default::default(),
        })
    }

    /// Keeps joint snapshots in `dir` (the app uses a folder in its data folder).
    pub fn with_stores(mut self, dir: PathBuf) -> Self {
        self.stores = dir;
        self
    }

    /// `literal` takes every path as it is written; without it, a path can be an exclusion.
    fn command(&self, cwd: &Path, literal: bool) -> Command {
        let mut command = Command::new(&self.program);
        command
            .current_dir(cwd)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for key in [
            "PATH",
            "SYSTEMROOT",
            "TEMP",
            "TMP",
            "USERPROFILE",
            "HOME",
            "LOCALAPPDATA",
        ] {
            if let Ok(value) = std::env::var(key) {
                command.env(key, value);
            }
        }
        command
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("LC_ALL", "C")
            .envs(IDENTITY)
            .args([
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.autocrlf=false",
                "-c",
                "commit.gpgsign=false",
                "-c",
                "core.longpaths=true",
                "-c",
            ])
            .arg(format!("core.hooksPath={}", self.hooks.display()));
        if literal {
            command.arg("--literal-pathspecs");
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        command
    }

    fn run(&self, cwd: &Path, args: &[&str], env: &[(&str, &Path)]) -> Result<String> {
        self.run_with(cwd, args, env, true)
    }

    fn run_with(
        &self,
        cwd: &Path,
        args: &[&str],
        env: &[(&str, &Path)],
        literal: bool,
    ) -> Result<String> {
        let mut command = self.command(cwd, literal);
        command.args(args);
        for (key, value) in env {
            command.env(key, value);
        }
        let output = command.output()?;
        if !output.status.success() {
            return Err(GitError::Failed {
                command: verb(args),
                detail: String::from_utf8_lossy(&output.stderr)
                    .trim()
                    .chars()
                    .take(500)
                    .collect(),
            });
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    /// Opens the project folder. When there are repositories inside it, they are opened together with
    /// it, so a snapshot holds the files of all of them; nothing is created in the folder then.
    pub fn open(&self, project: &Path, create: bool) -> Result<Repo> {
        let folder = clean(project.canonicalize()?);
        if projects::repositories(&folder).is_empty() {
            return self.open_one(project, create);
        }
        several::open(self, &folder)
    }

    /// Opens the project folder the way it was opened when `reference` was kept: repositories may
    /// have been added to or taken out of the folder since.
    pub fn open_holding(&self, project: &Path, reference: &str) -> Result<Repo> {
        let first = self.open(project, false);
        if let Ok(repo) = &first
            && repo.resolve(reference).is_ok()
        {
            return first;
        }
        let holds = |repo: &Repo| repo.resolve(reference).is_ok();
        if let Some(repo) = self.open_one(project, false).ok().filter(holds) {
            return Ok(repo);
        }
        let folder = clean(project.canonicalize()?);
        if let Some(repo) = several::open_kept(self, &folder).filter(holds) {
            return Ok(repo);
        }
        first
    }

    /// The repository that holds `project`, creating one in `project` when there is none and
    /// `create` is true. A repository at a drive root is never used.
    fn open_one(&self, project: &Path, create: bool) -> Result<Repo> {
        let project = clean(project.canonicalize()?);
        let top = self
            .run(&project, &["rev-parse", "--show-toplevel"], &[])
            .ok()
            .map(|text| clean(PathBuf::from(text.trim())))
            .filter(|top| top.parent().is_some() || *top == project);
        let root = match top {
            Some(top) => top,
            None if create => {
                self.run(&project, &["init", "--quiet"], &[])?;
                project.clone()
            }
            None => {
                return Err(GitError::Invalid(
                    "the project folder is not in a Git repository".into(),
                ));
            }
        };
        let prefix = project
            .strip_prefix(&root)
            .ok()
            .map(|rest| rest.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        let filter_overrides = self.filter_overrides(&root);
        Ok(Repo {
            git: self.clone(),
            root,
            prefix,
            filter_overrides,
            joint: None,
        })
    }

    /// Clean/smudge filters and merge drivers in the repository's own config start programs; NOAH
    /// turns them off for its own Git calls so a snapshot never runs anything.
    fn filter_overrides(&self, root: &Path) -> Vec<String> {
        let pattern = r"^(filter\..*\.(clean|smudge|process|required)|merge\..*\.driver)$";
        let args = ["config", "--local", "--name-only", "--get-regexp", pattern];
        let names = self.run(root, &args, &[]).unwrap_or_default();
        let mut overrides = Vec::new();
        for key in names.lines().map(str::trim).filter(|key| !key.is_empty()) {
            let key_lower = key.to_lowercase();
            let is_switch = key_lower.starts_with("filter.") && key_lower.ends_with(".required");
            let value = if is_switch { "false" } else { "" };
            overrides.push("-c".to_string());
            overrides.push(format!("{key}={value}"));
        }
        overrides
    }
}

/// The Git command in `args`, past any `-c key=value`.
fn verb(args: &[&str]) -> String {
    let mut rest = args;
    while let ["-c", _, tail @ ..] = rest {
        rest = tail;
    }
    rest.first().copied().unwrap_or("").to_string()
}

/// Removes the `\\?\` prefix `canonicalize` adds on Windows, so paths compare with Git's output.
fn clean(path: PathBuf) -> PathBuf {
    let text = path
        .to_string_lossy()
        .replace('/', std::path::MAIN_SEPARATOR_STR);
    match text.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => PathBuf::from(rest),
        _ => PathBuf::from(text),
    }
}

pub struct Repo {
    git: Git,
    root: PathBuf,
    /// The project folder inside the repository ("" when the project is the repository root).
    prefix: String,
    filter_overrides: Vec<String>,
    /// Set when the folder holds several repositories.
    joint: Option<several::Joint>,
}

impl Repo {
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The project folder: the repository root, or the folder inside it the user chose.
    pub fn project_dir(&self) -> PathBuf {
        if self.prefix.is_empty() {
            self.root.clone()
        } else {
            self.root.join(&self.prefix)
        }
    }

    /// Checks out `snapshot` into a new working folder `dir` (which must not exist yet) and opens
    /// the project folder inside it. The project folder and its branch are not touched; Git only
    /// records the extra worktree under `.git/worktrees`.
    pub fn add_worktree(&self, dir: &Path, snapshot: &str) -> Result<Repo> {
        // The folder is not there yet, so the nearest one that is tells which folder it really is in:
        // the same path can be spelled in another case or with a short name.
        let there = dir.ancestors().find_map(|dir| dir.canonicalize().ok());
        if there.is_some_and(|there| clean(there).starts_with(&self.root)) {
            return Err(GitError::Invalid(
                "a worktree cannot be inside the project".into(),
            ));
        }
        if let Some(parent) = dir.parent() {
            std::fs::create_dir_all(parent)?;
        }
        if let Some(joint) = &self.joint {
            return self.add_joint_worktree(joint, dir, snapshot);
        }
        // Worktrees whose folders are gone (left by a crash) are forgotten first.
        let _ = self.run(&["worktree", "prune"]);
        let target = dir.to_string_lossy().into_owned();
        self.run(&[
            "worktree", "add", "--detach", "--force", "--quiet", &target, snapshot,
        ])?;
        let project = if self.prefix.is_empty() {
            dir.to_path_buf()
        } else {
            dir.join(&self.prefix)
        };
        std::fs::create_dir_all(&project)?;
        let repo = self.git.open_one(&project, false)?;
        if clean(dir.canonicalize()?) != repo.root {
            let _ = self.remove_worktree(dir);
            return Err(GitError::Invalid(
                "the new worktree did not open as its own folder".into(),
            ));
        }
        Ok(repo)
    }

    /// Removes a worktree made by [`Repo::add_worktree`], with whatever is in it.
    pub fn remove_worktree(&self, dir: &Path) -> Result<()> {
        let target = dir.to_string_lossy().into_owned();
        let removed = self.about_worktrees(&["remove", "--force", "--force", &target]);
        if removed.is_err() && dir.exists() {
            std::fs::remove_dir_all(dir)?;
        }
        self.about_worktrees(&["prune"])?;
        Ok(())
    }

    fn run(&self, args: &[&str]) -> Result<String> {
        let mut full: Vec<&str> = self.filter_overrides.iter().map(String::as_str).collect();
        full.extend_from_slice(args);
        match &self.joint {
            Some(joint) => self.git.run(&self.root, &full, &joint.env(&self.root)),
            None => self.git.run(&self.root, &full, &[]),
        }
    }

    fn about_worktrees(&self, args: &[&str]) -> Result<String> {
        let mut full = vec!["worktree"];
        full.extend_from_slice(args);
        match &self.joint {
            Some(joint) => self.git.run(joint.store(), &full, &[]),
            None => self.run(&full),
        }
    }

    fn run_with_index(&self, index: &Path, args: &[&str]) -> Result<String> {
        let mut full: Vec<&str> = self.filter_overrides.iter().map(String::as_str).collect();
        full.extend_from_slice(args);
        self.git
            .run(&self.root, &full, &[("GIT_INDEX_FILE", index)])
    }

    pub fn head(&self) -> Option<String> {
        self.run(&["rev-parse", "--verify", "--quiet", "HEAD"])
            .ok()
            .map(|text| text.trim().to_string())
    }

    /// Records the working folder as a commit object and returns its id. Nothing visible changes.
    pub fn snapshot(&self, message: &str) -> Result<String> {
        if let Some(joint) = &self.joint {
            return self.joint_snapshot(joint, message);
        }
        self.snapshot_without(message, &[])
    }

    /// A snapshot that leaves out the folders in `inner`: repositories of their own inside this one,
    /// which Git would record as a link, or refuse when they have no commit yet.
    fn snapshot_without(&self, message: &str, inner: &[String]) -> Result<String> {
        let scratch = tempfile::Builder::new().prefix("noah-index-").tempdir()?;
        let index = scratch.path().join("index");
        let head = self.head();
        if let Some(head) = &head {
            self.run_with_index(&index, &["read-tree", head])?;
        }
        let overrides: Vec<&str> = self.filter_overrides.iter().map(String::as_str).collect();
        let env = [("GIT_INDEX_FILE", index.as_path())];
        let tree = several::add_all(&self.git, &self.root, &overrides, &env, inner)?;
        let mut args = vec!["commit-tree", tree.as_str(), "-m", message];
        if let Some(head) = &head {
            args.extend(["-p", head.as_str()]);
        }
        Ok(self.run(&args)?.trim().to_string())
    }

    /// Keeps a snapshot reachable under `refs/noah/...` so Git's cleanup never removes it.
    pub fn keep(&self, name: &str, commit: &str) -> Result<String> {
        let valid = !name.is_empty()
            && name.len() <= 200
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '/' | '.'))
            && !name.contains("..")
            && !name.starts_with('/')
            && !name.ends_with('/');
        if !valid {
            return Err(GitError::Invalid(format!(
                "'{name}' is not a valid checkpoint name"
            )));
        }
        let reference = format!("refs/noah/{name}");
        self.run(&["update-ref", &reference, commit])?;
        if let Some(joint) = &self.joint {
            self.keep_parts(joint, &reference, commit)?;
        }
        Ok(reference)
    }

    pub fn resolve(&self, reference: &str) -> Result<String> {
        Ok(self
            .run(&["rev-parse", "--verify", &format!("{reference}^{{commit}}")])?
            .trim()
            .to_string())
    }

    pub fn drop_ref(&self, reference: &str) -> Result<()> {
        if !reference.starts_with("refs/noah/") {
            return Err(GitError::Invalid(
                "only NOAH's own refs can be removed".into(),
            ));
        }
        self.run(&["update-ref", "-d", reference])?;
        match &self.joint {
            Some(joint) => self.drop_parts(joint, reference),
            None => Ok(()),
        }
    }

    /// Files that differ between two snapshots.
    pub fn changes(&self, from: &str, to: &str) -> Result<Vec<Change>> {
        let output = self.run(&[
            "diff-tree",
            "-r",
            "-z",
            "--no-renames",
            "--name-status",
            from,
            to,
        ])?;
        let mut parts = output.split('\0').filter(|part| !part.is_empty());
        let mut changes = Vec::new();
        while let (Some(status), Some(path)) = (parts.next(), parts.next()) {
            let kind = match status.chars().next() {
                Some('A') => ChangeKind::Added,
                Some('D') => ChangeKind::Deleted,
                _ => ChangeKind::Modified,
            };
            changes.push(Change {
                path: path.to_string(),
                kind,
            });
        }
        Ok(changes)
    }

    /// Takes a new snapshot and lists what changed since `from`.
    pub fn changes_since(&self, from: &str, message: &str) -> Result<(String, Vec<Change>)> {
        let now = self.snapshot(message)?;
        let changes = self.changes(from, &now)?;
        Ok((now, changes))
    }

    fn checked_path(&self, path: &str) -> Result<PathBuf> {
        let relative = Path::new(path);
        let safe = !path.is_empty()
            && relative
                .components()
                .all(|part| matches!(part, Component::Normal(_)))
            && !path.contains(':');
        if !safe {
            return Err(GitError::Invalid(format!(
                "'{path}' is not a path inside the project"
            )));
        }
        Ok(self.root.join(relative))
    }

    /// Puts the listed files back as they were in `snapshot`: changed and deleted files are
    /// rewritten, files the snapshot did not have are deleted. Only the working folder changes.
    pub fn restore(&self, snapshot: &str, changes: &[Change]) -> Result<()> {
        let mut rewrite: Vec<&str> = Vec::new();
        for change in changes {
            let full = self.checked_path(&change.path)?;
            match change.kind {
                ChangeKind::Added => {
                    if full.is_file() || full.is_symlink() {
                        std::fs::remove_file(&full)?;
                    }
                    self.remove_empty_parents(&full);
                }
                ChangeKind::Modified | ChangeKind::Deleted => rewrite.push(&change.path),
            }
        }
        for batch in rewrite.chunks(100) {
            let source = format!("--source={snapshot}");
            let mut args = vec!["restore", source.as_str(), "--worktree", "--"];
            args.extend(batch.iter().copied());
            self.run(&args)?;
        }
        Ok(())
    }

    /// Writes the listed changes, as they are in `snapshot`, into the working folder: added and
    /// modified files are written from the snapshot, deleted files are deleted. This is how a task
    /// that worked in a worktree hands its work to the project folder.
    pub fn apply(&self, snapshot: &str, changes: &[Change]) -> Result<()> {
        let mut write: Vec<&str> = Vec::new();
        for change in changes {
            let full = self.checked_path(&change.path)?;
            match change.kind {
                ChangeKind::Deleted => {
                    if full.is_file() || full.is_symlink() {
                        std::fs::remove_file(&full)?;
                    }
                    self.remove_empty_parents(&full);
                }
                ChangeKind::Added | ChangeKind::Modified => write.push(&change.path),
            }
        }
        for batch in write.chunks(100) {
            let source = format!("--source={snapshot}");
            let mut args = vec!["restore", source.as_str(), "--worktree", "--"];
            args.extend(batch.iter().copied());
            self.run(&args)?;
        }
        Ok(())
    }

    fn remove_empty_parents(&self, file: &Path) {
        let mut folder = file.parent();
        while let Some(dir) = folder {
            if dir == self.root || !dir.starts_with(&self.root) || std::fs::remove_dir(dir).is_err()
            {
                break;
            }
            folder = dir.parent();
        }
    }

    /// Returns the working folder to `snapshot` for every file NOAH can see (ignored files are left
    /// alone). Returns the files it put back.
    pub fn undo_to(&self, snapshot: &str) -> Result<Vec<Change>> {
        let (_, changes) = self.changes_since(snapshot, "NOAH: before undo")?;
        self.restore(snapshot, &changes)?;
        Ok(changes)
    }

    /// A unified diff between two snapshots, for reviewers, cut at `max_bytes`.
    pub fn diff(&self, from: &str, to: &str, paths: &[String], max_bytes: usize) -> Result<String> {
        let mut args = vec![
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--unified=3",
            from,
            to,
            "--",
        ];
        args.extend(paths.iter().map(String::as_str));
        let mut text = self.run(&args)?;
        if text.len() > max_bytes {
            let mut cut = max_bytes;
            while !text.is_char_boundary(cut) {
                cut -= 1;
            }
            text.truncate(cut);
            text.push_str("\n[diff cut short]\n");
        }
        Ok(text)
    }

    /// A repository path as seen from the project folder, or `None` when it lies outside it.
    pub fn project_path<'p>(&self, path: &'p str) -> Option<&'p str> {
        if self.prefix.is_empty() {
            return Some(path);
        }
        path.strip_prefix(self.prefix.as_str())?.strip_prefix('/')
    }

    /// The changes outside `scopes` (project-relative globs). Files outside the project folder are
    /// always outside scope.
    pub fn out_of_scope(&self, changes: &[Change], scopes: &[String]) -> Vec<Change> {
        changes
            .iter()
            .filter(|change| {
                !self
                    .project_path(&change.path)
                    .is_some_and(|path| scope::allowed(scopes, path))
            })
            .cloned()
            .collect()
    }
}
