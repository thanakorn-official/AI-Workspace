//! The projects in a folder: every repository in it, and the folders that are clearly a project of
//! their own. Also what each repository has changed, and committing it when the user asks.
//!
//! These calls work the way the user's own Git would: they use the user's name and line endings,
//! which NOAH's snapshots do not need. Nothing is ever pushed, and no hook or filter runs.

use std::path::Path;
use std::process::Command;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{Change, ChangeKind, Git, GitError, IDENTITY, Repo, Result, clean};

/// How far below the folder projects are looked for, and how much is looked at.
const MAX_DEPTH: usize = 4;
const MAX_FOLDERS: usize = 5_000;
const MAX_PROJECTS: usize = 60;

/// The most changed files listed for one repository.
const MAX_CHANGES: usize = 500;

/// Folders with packages and build results. A repository in there is not the user's project.
const SKIPPED: [&str; 12] = [
    "node_modules",
    "target",
    "build",
    "dist",
    "out",
    "bin",
    "obj",
    "vendor",
    "venv",
    "__pycache__",
    "_deps",
    "Pods",
];

/// Files that stand at the top of a project.
const MARKERS: [&str; 12] = [
    "package.json",
    "Cargo.toml",
    "pyproject.toml",
    "requirements.txt",
    "go.mod",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "composer.json",
    "Gemfile",
    "pubspec.yaml",
    "CMakeLists.txt",
];

/// The state of one repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RepoState {
    /// `None` when no branch is checked out.
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub has_commits: bool,
    /// The subject of the newest commit.
    pub last_commit: Option<String>,
    /// Files changed since the newest commit, relative to the repository.
    pub changes: Vec<Change>,
    /// Changed files left out of `changes` because there are too many.
    pub more: u32,
    /// Why nothing can be committed now, when it cannot.
    pub busy: Option<String>,
}

/// One project in the folder the user opened.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProjectInfo {
    /// Relative to the opened folder, with `/` separators; "" for the folder itself.
    pub path: String,
    pub name: String,
    /// Whether it is a repository of its own.
    pub repo: bool,
    /// The repository around it that holds its files, for a project that is not one itself.
    pub held_by: Option<String>,
    /// `None` when it is no repository, or when Git could not read it.
    pub state: Option<RepoState>,
    /// Why Git could not read the repository.
    pub problem: Option<String>,
}

struct Found {
    path: String,
    repo: bool,
}

pub(crate) fn is_repository(dir: &Path) -> bool {
    let git = dir.join(".git");
    git.join("HEAD").is_file()
        || std::fs::read_to_string(&git).is_ok_and(|text| text.starts_with("gitdir:"))
}

fn has_marker(dir: &Path) -> bool {
    MARKERS.iter().any(|name| dir.join(name).is_file())
}

/// Everything below `folder` that is a project, outer ones first. The folder itself is not listed.
fn find(folder: &Path) -> Vec<Found> {
    let mut found = Vec::new();
    // Folders still to look into, their depth, and whether a project's own marker is above them.
    let mut waiting = std::collections::VecDeque::from([(String::new(), 0, has_marker(folder))]);
    let mut looked = 0;
    while let Some((path, depth, marked)) = waiting.pop_front() {
        looked += 1;
        if looked > MAX_FOLDERS || found.len() >= MAX_PROJECTS {
            break;
        }
        let Ok(entries) = std::fs::read_dir(folder.join(&path)) else {
            continue;
        };
        // A link is not followed: it can lead out of the folder or around in circles.
        let mut names: Vec<String> = entries
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|name| !name.starts_with('.') && !SKIPPED.contains(&name.as_str()))
            .collect();
        names.sort();
        for name in names {
            let inner = if path.is_empty() {
                name
            } else {
                format!("{path}/{name}")
            };
            let dir = folder.join(&inner);
            let repo = is_repository(&dir);
            let marker = has_marker(&dir);
            // The parts of one project often have files like these too; they are not projects.
            if repo || (marker && !marked) {
                found.push(Found {
                    path: inner.clone(),
                    repo,
                });
            }
            if depth + 1 < MAX_DEPTH {
                waiting.push_back((inner, depth + 1, marked || marker));
            }
        }
    }
    found.truncate(MAX_PROJECTS);
    found
}

/// The repositories inside `folder`, outer ones first. The folder's own is not listed.
pub fn repositories(folder: &Path) -> Vec<String> {
    find(folder)
        .into_iter()
        .filter(|found| found.repo)
        .map(|found| found.path)
        .collect()
}

/// The deepest of `projects` that holds `path`; "" (the folder itself) when none does.
pub fn holder<'p>(projects: impl IntoIterator<Item = &'p str>, path: &str) -> &'p str {
    projects
        .into_iter()
        .filter(|project| {
            project.is_empty()
                || path
                    .strip_prefix(*project)
                    .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        })
        .max_by_key(|project| project.len())
        .unwrap_or("")
}

impl Git {
    /// The projects in `folder`, the folder itself first. `read` also asks Git about each one, which
    /// takes longer.
    pub fn projects(&self, folder: &Path, read: bool) -> Result<Vec<ProjectInfo>> {
        let folder = clean(folder.canonicalize()?);
        let name = |path: &str| {
            let dir = folder.join(path);
            dir.file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default()
        };
        // The folder can also be a part of a repository above it.
        let own = self.open_one(&folder, false).ok();
        let mut found = vec![Found {
            path: String::new(),
            repo: own.is_some(),
        }];
        found.extend(find(&folder));
        let repos: Vec<&str> = found
            .iter()
            .filter(|project| project.repo)
            .map(|project| project.path.as_str())
            .collect();
        let states: Vec<Option<Result<RepoState>>> = std::thread::scope(|scope| {
            let folder = &folder;
            let repos = &repos;
            let mut states = Vec::new();
            for batch in found.chunks(8) {
                let running: Vec<_> = batch
                    .iter()
                    .map(|project| {
                        (read && project.repo).then(|| {
                            scope.spawn(move || {
                                self.state(&folder.join(&project.path), repos, &project.path)
                            })
                        })
                    })
                    .collect();
                states.extend(running.into_iter().map(|one| {
                    one.map(|one| {
                        one.join().unwrap_or_else(|_| {
                            Err(GitError::Invalid("the project could not be read".into()))
                        })
                    })
                }));
            }
            states
        });
        Ok(found
            .iter()
            .zip(states)
            .map(|(project, state)| {
                let (state, problem) = match state {
                    None => (None, None),
                    Some(Ok(state)) => (Some(state), None),
                    Some(Err(error)) => (None, Some(error.to_string())),
                };
                let around = holder(repos.iter().copied(), &project.path);
                ProjectInfo {
                    path: project.path.clone(),
                    name: name(&project.path),
                    repo: project.repo,
                    held_by: (!project.repo && repos.contains(&around)).then(|| around.to_string()),
                    state,
                    problem,
                }
            })
            .collect())
    }

    /// What `dir` changed since its newest commit. `repos` are the repositories of the folder, and
    /// `path` is this one: those inside it show up as changes of their own, not of this one.
    fn state(&self, dir: &Path, repos: &[&str], path: &str) -> Result<RepoState> {
        let repo = self.open_one(dir, false)?;
        let lines = self.line_endings(&repo.root);
        let mut args: Vec<&str> = repo.filter_overrides.iter().map(String::as_str).collect();
        args.extend(lines.iter().map(String::as_str));
        args.extend([
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=all",
            "--no-renames",
            "-z",
        ]);
        let output = self.run(&repo.root, &args, &[])?;
        let mut state = RepoState {
            branch: None,
            upstream: None,
            ahead: 0,
            behind: 0,
            has_commits: true,
            last_commit: None,
            changes: Vec::new(),
            more: 0,
            busy: None,
        };
        let mut conflicts = false;
        for entry in output.split('\0').filter(|entry| !entry.is_empty()) {
            if let Some(header) = entry.strip_prefix("# ") {
                match header.split_once(' ') {
                    Some(("branch.oid", id)) => state.has_commits = id != "(initial)",
                    Some(("branch.head", name)) if name != "(detached)" => {
                        state.branch = Some(name.to_string());
                    }
                    Some(("branch.upstream", name)) => state.upstream = Some(name.to_string()),
                    Some(("branch.ab", counts)) => {
                        let mut counts = counts
                            .split(' ')
                            .map(|count| count.trim_start_matches(['+', '-']).parse().unwrap_or(0));
                        state.ahead = counts.next().unwrap_or(0);
                        state.behind = counts.next().unwrap_or(0);
                    }
                    _ => {}
                }
                continue;
            }
            let (kind, file) = match entry.as_bytes()[0] {
                b'?' => (ChangeKind::Added, &entry[2..]),
                b'1' => {
                    let fields: Vec<&str> = entry.splitn(9, ' ').collect();
                    let [_, codes, _, _, _, _, _, _, file] = fields[..] else {
                        continue;
                    };
                    let kind = if codes.ends_with('D') || codes == "D." {
                        ChangeKind::Deleted
                    } else if codes.starts_with('A') {
                        ChangeKind::Added
                    } else {
                        ChangeKind::Modified
                    };
                    (kind, file)
                }
                b'u' => {
                    conflicts = true;
                    let Some(file) = entry.splitn(11, ' ').nth(10) else {
                        continue;
                    };
                    (ChangeKind::Modified, file)
                }
                _ => continue,
            };
            let place = if path.is_empty() {
                file.trim_end_matches('/').to_string()
            } else {
                format!("{path}/{}", file.trim_end_matches('/'))
            };
            // Another repository inside this one has its own entry.
            if file.ends_with('/') || repos.iter().any(|other| *other != path && *other == place) {
                continue;
            }
            // Only what is in the folder the user opened.
            if !repo.prefix.is_empty() && repo.project_path(file).is_none() {
                continue;
            }
            if state.changes.len() < MAX_CHANGES {
                state.changes.push(Change {
                    path: file.to_string(),
                    kind,
                });
            } else {
                state.more += 1;
            }
        }
        if state.has_commits {
            state.last_commit = repo
                .run(&["log", "-1", "--format=%s"])
                .ok()
                .map(|text| text.trim().to_string());
        }
        state.busy = self.busy(&repo, conflicts, state.branch.is_none())?;
        Ok(state)
    }

    /// Why a commit has to wait, in words for the user.
    pub(crate) fn busy(
        &self,
        repo: &Repo,
        conflicts: bool,
        detached: bool,
    ) -> Result<Option<String>> {
        let dir = repo.run(&["rev-parse", "--path-format=absolute", "--git-dir"])?;
        let dir = Path::new(dir.trim());
        let unfinished = [
            "MERGE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "rebase-merge",
            "rebase-apply",
        ];
        Ok(
            if conflicts || unfinished.iter().any(|name| dir.join(name).exists()) {
                Some("Finish the merge or rebase in this project first.".into())
            } else if dir.join("index.lock").exists() {
                Some("Another Git program is working in this project.".into())
            } else if detached {
                Some("No branch is checked out in this project.".into())
            } else {
                None
            },
        )
    }

    /// A setting as the user's own Git reads it, system and global files included. Reading settings
    /// starts nothing.
    fn own_settings(&self, dir: &Path, pattern: &str) -> Vec<(String, String)> {
        let mut command = Command::new(&self.program);
        command
            .current_dir(dir)
            .args(["config", "--null", "--get-regexp", pattern])
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(std::process::Stdio::null());
        for (key, _) in std::env::vars_os() {
            if key.to_string_lossy().starts_with("GIT_") && key != "GIT_TERMINAL_PROMPT" {
                // The tests point these at files of their own; anything else would change the folder.
                if key != "GIT_CONFIG_GLOBAL" && key != "GIT_CONFIG_NOSYSTEM" {
                    command.env_remove(key);
                }
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let Ok(output) = command.output() else {
            return Vec::new();
        };
        String::from_utf8_lossy(&output.stdout)
            .split('\0')
            .filter_map(|entry| entry.split_once('\n'))
            .map(|(key, value)| (key.to_lowercase(), value.to_string()))
            .collect()
    }

    /// The user's line endings, as Git arguments. Without them a file Git checked out with Windows
    /// line endings would look changed, and be committed that way.
    pub(crate) fn line_endings(&self, dir: &Path) -> Vec<String> {
        self.own_settings(dir, r"^core\.(autocrlf|eol)$")
            .into_iter()
            .flat_map(|(key, value)| ["-c".to_string(), format!("{key}={value}")])
            .collect()
    }

    /// The repository `path` in `folder`; only one of the folder's own projects.
    fn project_repo(&self, folder: &Path, path: &str) -> Result<Repo> {
        let folder = clean(folder.canonicalize()?);
        if !path.is_empty() && !repositories(&folder).iter().any(|known| known == path) {
            return Err(GitError::Invalid(
                "That project is no longer in this folder.".into(),
            ));
        }
        self.open_one(&folder.join(path), false)
    }

    fn state_of(&self, folder: &Path, path: &str) -> Result<RepoState> {
        let folder = clean(folder.canonicalize()?);
        let mut repos = repositories(&folder);
        repos.push(String::new());
        let repos: Vec<&str> = repos.iter().map(String::as_str).collect();
        self.state(&folder.join(path), &repos, path)
    }

    /// The change of one file since the newest commit, cut at `max_bytes`.
    pub fn file_change(
        &self,
        folder: &Path,
        path: &str,
        file: &str,
        max_bytes: usize,
    ) -> Result<String> {
        let repo = self.project_repo(folder, path)?;
        // Only a file that is listed as changed: an ignored one is never read into Git.
        let state = self.state_of(folder, path)?;
        if !state.changes.iter().any(|change| change.path == file) {
            return Err(GitError::Invalid(FILES_MOVED.into()));
        }
        let staged = self.stage(&repo, &[file.to_string()])?;
        let from = match repo.head() {
            Some(head) => head,
            None => EMPTY_TREE.to_string(),
        };
        repo.diff(&from, &staged, &[file.to_string()], max_bytes)
    }

    /// Writes the tree of the newest commit with `files` as they are in the folder now.
    fn stage(&self, repo: &Repo, files: &[String]) -> Result<String> {
        let scratch = tempfile::Builder::new().prefix("noah-index-").tempdir()?;
        let index = scratch.path().join("index");
        let env = [("GIT_INDEX_FILE", index.as_path())];
        let lines = self.line_endings(&repo.root);
        let run = |args: &[&str]| {
            let mut full: Vec<&str> = repo.filter_overrides.iter().map(String::as_str).collect();
            full.extend(lines.iter().map(String::as_str));
            full.extend_from_slice(args);
            self.run(&repo.root, &full, &env)
        };
        match repo.head() {
            Some(head) => run(&["read-tree", &head])?,
            None => run(&["read-tree", "--empty"])?,
        };
        for batch in files.chunks(100) {
            let mut args = vec!["add", "--all", "--force", "--"];
            args.extend(batch.iter().map(String::as_str));
            run(&args)?;
        }
        Ok(run(&["write-tree"])?.trim().to_string())
    }

    /// Commits the chosen files of one project to its branch, in the user's name, and returns the new
    /// commit. Whatever else is changed or staged stays as it is.
    pub fn commit(
        &self,
        folder: &Path,
        path: &str,
        files: &[String],
        message: &str,
    ) -> Result<String> {
        let refuse = |text: &str| Err(GitError::Invalid(text.into()));
        let message = message.trim();
        if message.is_empty() || message.chars().count() > 5_000 {
            return refuse("Write a commit message of up to 5,000 characters.");
        }
        let repo = self.project_repo(folder, path)?;
        let state = self.state_of(folder, path)?;
        if let Some(reason) = state.busy {
            return refuse(&reason);
        }
        let changed = |file: &String| state.changes.iter().any(|change| change.path == *file);
        if files.is_empty() || !files.iter().all(changed) {
            return refuse(FILES_MOVED);
        }
        for batch in files.chunks(100) {
            let mut args = vec!["check-attr", "-z", "filter", "--"];
            args.extend(batch.iter().map(String::as_str));
            let filters = repo.run(&args)?;
            let mut fields = filters.split('\0').skip(2).step_by(3);
            if fields.any(|value| !matches!(value, "unspecified" | "unset")) {
                return refuse(
                    "This project uses a Git filter such as LFS for these files. Commit them with your own Git.",
                );
            }
        }
        let who = self.own_settings(&repo.root, r"^user\.(name|email)$");
        let setting = |key: &str| {
            who.iter()
                .rev()
                .find(|(name, value)| name == key && !value.trim().is_empty())
                .map(|(_, value)| value.clone())
        };
        let (Some(name), Some(email)) = (setting("user.name"), setting("user.email")) else {
            return refuse(
                "Git does not know your name yet. Set user.name and user.email in Git, then commit again.",
            );
        };
        let head = repo.head();
        let tree = self.stage(&repo, files)?;
        let mut args = vec!["commit-tree", tree.as_str(), "-m", message];
        if let Some(head) = &head {
            args.extend(["-p", head.as_str()]);
        }
        let (name, email) = (Path::new(&name), Path::new(&email));
        let identity =
            IDENTITY.map(|(key, _)| (key, if key.ends_with("NAME") { name } else { email }));
        let commit = self.run(&repo.root, &args, &identity)?.trim().to_string();
        let subject: String = message
            .lines()
            .next()
            .unwrap_or("")
            .chars()
            .take(200)
            .collect();
        let note = format!("commit: {subject}");
        // Fails, changing nothing, when the branch moved meanwhile.
        let before = head.unwrap_or_else(|| "0".repeat(40));
        self.run(
            &repo.root,
            &["update-ref", "-m", &note, "HEAD", &commit, &before],
            &identity,
        )?;
        // The committed files are no longer staged as something else.
        for batch in files.chunks(100) {
            let mut args = vec!["reset", "--quiet", "--"];
            args.extend(batch.iter().map(String::as_str));
            repo.run(&args)?;
        }
        Ok(commit)
    }

    /// Makes a project of the folder that has no Git yet into a repository.
    pub fn start(&self, folder: &Path, path: &str) -> Result<()> {
        let folder = clean(folder.canonicalize()?);
        let known = self
            .projects(&folder, false)?
            .into_iter()
            .find(|project| project.path == path);
        match known {
            Some(project) if !project.repo && project.held_by.is_none() => {
                self.run(
                    &folder.join(path),
                    &["init", "--quiet", "--initial-branch=main"],
                    &[],
                )?;
                Ok(())
            }
            Some(_) => Err(GitError::Invalid("This project already uses Git.".into())),
            None => Err(GitError::Invalid(
                "That project is no longer in this folder.".into(),
            )),
        }
    }
}

const FILES_MOVED: &str = "The files changed meanwhile. Look at them again, then commit.";

/// Git's name for a tree with no files.
const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
