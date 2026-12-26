//! A folder that holds several repositories: a plain folder of projects, or a repository with others
//! inside it (ignored folders, submodules).
//!
//! Git sees a repository inside another as one link, never its files. So each repository is recorded
//! on its own, in its own object store, exactly like a single project, and the snapshots are joined
//! into one tree with the paths as they are in the folder. The joined tree lives in a store of
//! NOAH's own, outside the folder, which borrows the objects of the repositories. Everything that
//! works on a snapshot (changes, diff, restore, worktrees) then works on the whole folder at once.
//!
//! A worktree of such a folder is one plain folder with the files of every repository. Each part
//! keeps its own ignore rules there.

use std::path::{Path, PathBuf};

use crate::{Git, GitError, Repo, Result, clean, projects};

/// Marks, in the joined snapshot's message, the snapshot of each repository that is part of it.
const PART: &str = "noah-part ";

/// How many repositories are read at the same time.
const AT_ONCE: usize = 8;

pub(crate) struct Joint {
    store: PathBuf,
    /// The folder itself first, then the repositories in it, outer ones before those inside them.
    parts: Vec<Part>,
    /// The snapshot this worktree was checked out from; `None` for the folder itself.
    lane: Option<String>,
}

struct Part {
    /// Relative to the root, with `/` separators; "" for the folder itself.
    path: String,
    /// `None` for a folder that is no repository, and in a worktree.
    repo: Option<Repo>,
    /// The repository's own list of ignored files that is not in the project.
    exclude: Option<PathBuf>,
}

impl Joint {
    pub(crate) fn store(&self) -> &Path {
        &self.store
    }

    /// The path and the repository of every part.
    pub(crate) fn parts(&self) -> impl Iterator<Item = (&str, Option<&Repo>)> {
        self.parts
            .iter()
            .map(|part| (part.path.as_str(), part.repo.as_ref()))
    }

    /// What Git needs to work on the whole folder. A worktree has its own link to the store.
    pub(crate) fn env<'a>(&'a self, root: &'a Path) -> Vec<(&'static str, &'a Path)> {
        if self.lane.is_some() {
            return Vec::new();
        }
        vec![("GIT_DIR", &self.store), ("GIT_WORK_TREE", root)]
    }

    /// The parts inside `path`, relative to it. One inside another of them is left to that one.
    pub(crate) fn inside(&self, path: &str) -> Vec<String> {
        let mut found: Vec<String> = Vec::new();
        for part in &self.parts {
            let Some(rest) = below(path, &part.path) else {
                continue;
            };
            if !found.iter().any(|outer| below(outer, rest).is_some()) {
                found.push(rest.to_string());
            }
        }
        found
    }
}

/// `path` relative to the folder `outer`, when it is inside it.
fn below<'p>(outer: &str, path: &'p str) -> Option<&'p str> {
    if outer.is_empty() {
        return (!path.is_empty()).then_some(path);
    }
    path.strip_prefix(outer)?.strip_prefix('/')
}

/// Does `work` on every item, a few at a time, and keeps the order.
pub(crate) fn each<T: Sync, R: Send>(items: &[T], work: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let mut done = Vec::with_capacity(items.len());
    for batch in items.chunks(AT_ONCE) {
        std::thread::scope(|scope| {
            let running: Vec<_> = batch
                .iter()
                .map(|item| scope.spawn(|| work(item)))
                .collect();
            for one in running {
                match one.join() {
                    Ok(result) => done.push(result),
                    Err(panic) => std::panic::resume_unwind(panic),
                }
            }
        });
    }
    done
}

/// Stages every file of a working folder in the index that `env` names and writes the tree. The
/// repositories in `inner` are left out.
pub(crate) fn add_all(
    git: &Git,
    cwd: &Path,
    overrides: &[&str],
    env: &[(&str, &Path)],
    inner: &[String],
) -> Result<String> {
    let run = |args: &[&str], literal: bool| {
        let mut full = overrides.to_vec();
        full.extend_from_slice(args);
        git.run_with(cwd, &full, env, literal)
    };
    if inner.is_empty() {
        run(&["add", "--all", "--", "."], true)?;
    } else {
        let names: Vec<&str> = inner.iter().map(String::as_str).collect();
        // Recorded as a link, or as files from before it became a repository of its own.
        let mut args = vec![
            "rm",
            "-r",
            "-f",
            "--cached",
            "--quiet",
            "--ignore-unmatch",
            "--",
        ];
        args.extend(&names);
        run(&args, true)?;
        // Git refuses to be told to leave out what it ignores anyway.
        let mut args = vec!["-c", "core.quotePath=false", "check-ignore", "--"];
        args.extend(&names);
        let ignored = match run(&args, false) {
            Ok(found) => found,
            // Nothing is ignored: Git says so with an exit code and no words.
            Err(GitError::Failed { detail, .. }) if detail.is_empty() => String::new(),
            Err(error) => return Err(error),
        };
        let left_out: Vec<String> = names
            .iter()
            .filter(|name| !ignored.lines().any(|other| other == **name))
            .map(|name| format!(":(exclude,literal){name}"))
            .collect();
        let mut args = vec!["add", "--all", "--", "."];
        args.extend(left_out.iter().map(String::as_str));
        run(&args, false)?;
    }
    Ok(run(&["write-tree"], true)?.trim().to_string())
}

/// A name that stays the same for the same folder.
pub(crate) fn folder_name(root: &Path) -> String {
    let key = noah_core::project_key(&root.to_string_lossy());
    let hash = key.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    });
    format!("{hash:016x}")
}

fn store_of(git: &Git, root: &Path) -> PathBuf {
    git.stores.join(format!("{}.git", folder_name(root)))
}

/// Opens a folder together with the repositories in it.
pub(crate) fn open(git: &Git, folder: &Path) -> Result<Repo> {
    let outer = git.open_one(folder, false).ok();
    let (root, prefix) = match &outer {
        Some(repo) => (repo.root.clone(), repo.prefix.clone()),
        None => (folder.to_path_buf(), String::new()),
    };
    let store = store_of(git, &root);
    if !store.join("HEAD").is_file() {
        std::fs::create_dir_all(&store)?;
        git.run(&store, &["init", "--quiet", "--bare"], &[])?;
    }

    let paths = projects::repositories(folder);
    let opened = each(&paths, |path| -> Result<Option<(Part, PathBuf)>> {
        let dir = folder.join(path);
        let Some(repo) = git.open_one(&dir, false).ok() else {
            return Ok(None);
        };
        // A folder with a damaged `.git` belongs to the repository around it.
        if repo.root != clean(dir.canonicalize()?) {
            return Ok(None);
        }
        let path = if prefix.is_empty() {
            path.clone()
        } else {
            format!("{prefix}/{path}")
        };
        part(path, repo).map(Some)
    });
    let mut parts = Vec::new();
    let mut objects = Vec::new();
    if let Some(repo) = outer {
        let (part, from) = part(String::new(), repo)?;
        parts.push(part);
        objects.push(from);
    } else {
        parts.push(Part {
            path: String::new(),
            repo: None,
            exclude: None,
        });
    }
    for found in opened {
        if let Some((part, from)) = found? {
            parts.push(part);
            objects.push(from);
        }
    }
    borrow(&store, &objects)?;
    Ok(Repo {
        git: git.clone(),
        root,
        prefix,
        filter_overrides: Vec::new(),
        joint: Some(Joint {
            store,
            parts,
            lane: None,
        }),
    })
}

/// The folder as one that held several repositories before, if it ever did.
pub(crate) fn open_kept(git: &Git, folder: &Path) -> Option<Repo> {
    let root = match git.open_one(folder, false) {
        Ok(repo) => repo.root,
        Err(_) => folder.to_path_buf(),
    };
    store_of(git, &root)
        .join("HEAD")
        .is_file()
        .then(|| open(git, folder).ok())
        .flatten()
}

/// A repository as a part, and where its objects are.
fn part(path: String, repo: Repo) -> Result<(Part, PathBuf)> {
    let about = repo.run(&[
        "rev-parse",
        "--path-format=absolute",
        "--show-object-format",
        "--git-common-dir",
    ])?;
    let mut lines = about.lines().map(str::trim);
    if lines.next() != Some("sha1") {
        return Err(GitError::Invalid(format!(
            "'{}' keeps its history in Git's SHA-256 format, which cannot be used in a folder with several projects",
            repo.root.display()
        )));
    }
    let common = clean(PathBuf::from(lines.next().unwrap_or_default()));
    let objects = common.join("objects");
    let part = Part {
        path,
        repo: Some(repo),
        exclude: Some(common.join("info").join("exclude")),
    };
    Ok((part, objects))
}

/// Lets the store read the objects of the repositories. Those it could read before stay, because
/// earlier snapshots need them.
fn borrow(store: &Path, objects: &[PathBuf]) -> Result<()> {
    let file = store.join("objects").join("info").join("alternates");
    let before = std::fs::read_to_string(&file).unwrap_or_default();
    let mut lines: Vec<String> = before
        .lines()
        .filter(|line| Path::new(line).is_dir())
        .map(String::from)
        .collect();
    for path in objects {
        let line = path.to_string_lossy().replace('\\', "/");
        if !lines.contains(&line) {
            lines.push(line);
        }
    }
    let text = lines
        .iter()
        .map(|line| format!("{line}\n"))
        .collect::<String>();
    if text != before {
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent)?;
        }
        // Whole at once: another run of the folder may be reading it.
        let mut next = tempfile::NamedTempFile::new_in(store)?;
        std::io::Write::write_all(&mut next, text.as_bytes())?;
        next.persist(&file).map_err(|error| error.error)?;
    }
    Ok(())
}

impl Repo {
    pub(crate) fn joint_snapshot(&self, joint: &Joint, message: &str) -> Result<String> {
        let scratch = tempfile::Builder::new().prefix("noah-index-").tempdir()?;
        let numbered: Vec<(usize, &Part)> = joint.parts.iter().enumerate().collect();
        let taken = each(&numbered, |(number, part)| {
            let index = scratch.path().join(format!("part-{number}"));
            self.part_snapshot(joint, part, message, &index)
        });

        let index = scratch.path().join("index");
        let store = [
            ("GIT_DIR", joint.store.as_path()),
            ("GIT_WORK_TREE", self.root.as_path()),
            ("GIT_INDEX_FILE", index.as_path()),
        ];
        let mut parts = String::from("Repositories in this folder:\n");
        self.git
            .run(&self.root, &["read-tree", "--empty"], &store)?;
        for (part, tree) in joint.parts.iter().zip(taken) {
            // A part whose folder is gone has no files.
            let Some(tree) = tree? else { continue };
            if part.path.is_empty() {
                self.git.run(&self.root, &["read-tree", &tree], &store)?;
            } else {
                let prefix = format!("--prefix={}/", part.path);
                self.git
                    .run(&self.root, &["read-tree", &prefix, &tree], &store)?;
            }
            if part.repo.is_some() {
                parts.push_str(&format!("{PART}{tree} {}\n", part.path));
            }
        }
        let tree = self.git.run(&self.root, &["write-tree"], &store)?;
        let args = ["commit-tree", tree.trim(), "-m", message, "-m", &parts];
        Ok(self.git.run(&self.root, &args, &store)?.trim().to_string())
    }

    /// Records one part. For a repository this is a snapshot in that repository; for anything else a
    /// tree in the store.
    fn part_snapshot(
        &self,
        joint: &Joint,
        part: &Part,
        message: &str,
        index: &Path,
    ) -> Result<Option<String>> {
        let work = if part.path.is_empty() {
            self.root.clone()
        } else {
            self.root.join(&part.path)
        };
        if !work.is_dir() {
            return Ok(None);
        }
        let inner = joint.inside(&part.path);
        if let Some(repo) = &part.repo {
            return repo.snapshot_without(message, &inner).map(Some);
        }
        let env = [
            ("GIT_DIR", joint.store.as_path()),
            ("GIT_WORK_TREE", work.as_path()),
            ("GIT_INDEX_FILE", index),
        ];
        // The files the worktree began with, so one that is tracked although it is ignored stays.
        if let Some(lane) = &joint.lane {
            let began = format!("{lane}:{}", part.path);
            let args = ["rev-parse", "--verify", "--quiet", &began];
            if let Ok(tree) = self.git.run(&work, &args, &env) {
                self.git.run(&work, &["read-tree", tree.trim()], &env)?;
            }
        }
        let exclude = part
            .exclude
            .as_ref()
            .map(|file| format!("core.excludesFile={}", file.display()));
        let overrides: Vec<&str> = match &exclude {
            Some(setting) => vec!["-c", setting],
            None => Vec::new(),
        };
        add_all(&self.git, &work, &overrides, &env, &inner).map(Some)
    }

    /// Keeps each repository's own snapshot too, so its cleanup never removes what the joined one
    /// needs.
    pub(crate) fn keep_parts(&self, joint: &Joint, reference: &str, commit: &str) -> Result<()> {
        let message = self.run(&["log", "-1", "--format=%B", commit])?;
        for line in message.lines().filter_map(|line| line.strip_prefix(PART)) {
            let (snapshot, path) = line.split_once(' ').unwrap_or((line, ""));
            let repo = joint
                .parts
                .iter()
                .find(|part| part.path == path)
                .and_then(|part| part.repo.as_ref());
            if let Some(repo) = repo {
                repo.run(&["update-ref", reference, snapshot])?;
            }
        }
        Ok(())
    }

    pub(crate) fn drop_parts(&self, joint: &Joint, reference: &str) -> Result<()> {
        for repo in joint.parts.iter().filter_map(|part| part.repo.as_ref()) {
            repo.run(&["update-ref", "-d", reference])?;
        }
        Ok(())
    }

    pub(crate) fn add_joint_worktree(
        &self,
        joint: &Joint,
        dir: &Path,
        snapshot: &str,
    ) -> Result<Repo> {
        let _ = self.about_worktrees(&["prune"]);
        let target = dir.to_string_lossy().into_owned();
        self.about_worktrees(&["add", "--detach", "--force", "--quiet", &target, snapshot])?;
        std::fs::create_dir_all(dir.join(&self.prefix))?;
        Ok(Repo {
            git: self.git.clone(),
            root: clean(dir.canonicalize()?),
            prefix: self.prefix.clone(),
            filter_overrides: Vec::new(),
            joint: Some(Joint {
                store: joint.store.clone(),
                parts: joint
                    .parts
                    .iter()
                    .map(|part| Part {
                        path: part.path.clone(),
                        repo: None,
                        exclude: part.exclude.clone(),
                    })
                    .collect(),
                lane: Some(snapshot.to_string()),
            }),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_repository_inside_another_is_left_to_that_one() {
        let part = |path: &str| Part {
            path: path.into(),
            repo: None,
            exclude: None,
        };
        let joint = Joint {
            store: PathBuf::new(),
            parts: ["", "a", "ab", "a/x", "b/c"].map(part).into(),
            lane: None,
        };
        assert_eq!(joint.inside(""), ["a", "ab", "b/c"]);
        assert_eq!(joint.inside("a"), ["x"]);
        assert!(joint.inside("ab").is_empty());
    }
}
