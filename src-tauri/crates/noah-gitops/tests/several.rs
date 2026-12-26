//! Folders that hold several repositories: snapshots, undo, worktrees, the list of projects and
//! commits. Everything happens in temporary folders.

use std::path::Path;
use std::process::Command;

use noah_gitops::{Change, ChangeKind, Git, ProjectInfo, Repo};

fn raw_git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@t"])
        .args(["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn write(dir: &Path, path: &str, text: &str) {
    let full = dir.join(path);
    std::fs::create_dir_all(full.parent().unwrap()).unwrap();
    std::fs::write(full, text).unwrap();
}

fn read(dir: &Path, path: &str) -> Option<String> {
    std::fs::read_to_string(dir.join(path)).ok()
}

fn repository(dir: &Path, path: &str) {
    let dir = dir.join(path);
    std::fs::create_dir_all(&dir).unwrap();
    raw_git(&dir, &["init", "-q", "-b", "main"]);
    raw_git(&dir, &["config", "user.name", "Somchai"]);
    raw_git(&dir, &["config", "user.email", "somchai@example.invalid"]);
    raw_git(&dir, &["config", "core.autocrlf", "false"]);
    write(&dir, "main.txt", &format!("{path} v1\n"));
    write(&dir, ".gitignore", "ignored.txt\n");
    raw_git(&dir, &["add", "-A"]);
    raw_git(&dir, &["commit", "-q", "-m", "first"]);
}

struct Box {
    dir: tempfile::TempDir,
    data: tempfile::TempDir,
    git: Git,
}

impl Box {
    /// A folder that is no repository itself, with two repositories, one without a commit, one
    /// inside another, and files of its own.
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        repository(dir.path(), "shop");
        repository(dir.path(), "apps/api");
        repository(dir.path(), "shop/plugins/pay");
        std::fs::create_dir_all(dir.path().join("fresh")).unwrap();
        raw_git(&dir.path().join("fresh"), &["init", "-q"]);
        write(dir.path(), "fresh/new.txt", "never committed\n");
        write(dir.path(), "notes/plan.md", "plan\n");
        Self::around(dir)
    }

    fn around(dir: tempfile::TempDir) -> Self {
        let data = tempfile::tempdir().unwrap();
        let git = Git::find(std::env::var("PATH").ok().as_deref())
            .unwrap()
            .with_stores(data.path().join("snapshots"));
        Self { dir, data, git }
    }

    fn path(&self) -> &Path {
        self.dir.path()
    }

    fn open(&self) -> Repo {
        self.git.open(self.path(), true).unwrap()
    }

    fn projects(&self) -> Vec<ProjectInfo> {
        self.git.projects(self.path(), true).unwrap()
    }

    fn project(&self, path: &str) -> ProjectInfo {
        self.projects()
            .into_iter()
            .find(|project| project.path == path)
            .unwrap_or_else(|| panic!("no project {path}"))
    }
}

fn kinds(changes: &[Change]) -> Vec<(&str, ChangeKind)> {
    changes
        .iter()
        .map(|change| (change.path.as_str(), change.kind))
        .collect()
}

#[test]
fn a_snapshot_sees_the_files_of_every_repository_and_undo_brings_them_back() {
    let place = Box::new();
    let dir = place.path();
    write(dir, "shop/main.txt", "not committed\n");
    write(dir, "shop/ignored.txt", "secret\n");
    let status = raw_git(&dir.join("shop"), &["status", "--porcelain"]);

    let repo = place.open();
    let before = repo.snapshot("before").unwrap();
    let reference = repo.keep("checkpoints/run-1", &before).unwrap();
    assert!(!dir.join(".git").exists(), "nothing is made in the folder");
    assert_eq!(
        raw_git(&dir.join("shop"), &["status", "--porcelain"]),
        status
    );

    write(dir, "shop/main.txt", "changed by an agent\n");
    write(dir, "shop/plugins/pay/extra.txt", "x\n");
    std::fs::remove_file(dir.join("apps/api/main.txt")).unwrap();
    write(dir, "fresh/new.txt", "changed too\n");
    write(dir, "notes/more.md", "more\n");
    let (after, changes) = repo.changes_since(&before, "after").unwrap();
    assert_eq!(
        kinds(&changes),
        vec![
            ("apps/api/main.txt", ChangeKind::Deleted),
            ("fresh/new.txt", ChangeKind::Modified),
            ("notes/more.md", ChangeKind::Added),
            ("shop/main.txt", ChangeKind::Modified),
            ("shop/plugins/pay/extra.txt", ChangeKind::Added),
        ]
    );
    let diff = repo
        .diff(&before, &after, &["shop/main.txt".into()], 10_000)
        .unwrap();
    assert!(diff.contains("-not committed") && diff.contains("+changed by an agent"));

    // Opened again, as after a restart.
    let repo = place.git.open_holding(dir, &reference).unwrap();
    repo.undo_to(&repo.resolve(&reference).unwrap()).unwrap();
    assert_eq!(read(dir, "shop/main.txt").unwrap(), "not committed\n");
    assert_eq!(read(dir, "apps/api/main.txt").unwrap(), "apps/api v1\n");
    assert_eq!(read(dir, "fresh/new.txt").unwrap(), "never committed\n");
    assert!(!dir.join("notes/more.md").exists());
    assert!(!dir.join("shop/plugins/pay/extra.txt").exists());
    assert_eq!(read(dir, "shop/ignored.txt").unwrap(), "secret\n");
    assert_eq!(
        raw_git(&dir.join("shop"), &["status", "--porcelain"]),
        status
    );
}

#[test]
fn undo_still_works_after_a_repository_cleaned_up_its_objects() {
    let place = Box::new();
    let shop = place.path().join("shop");
    write(&shop, "main.txt", "not committed\n");
    let repo = place.open();
    let reference = {
        let snapshot = repo.snapshot("before").unwrap();
        repo.keep("checkpoints/run-1", &snapshot).unwrap()
    };
    // The commit the snapshot was made on is replaced, and everything unused is deleted.
    raw_git(&shop, &["commit", "-q", "-a", "--amend", "-m", "other"]);
    write(&shop, "main.txt", "later\n");
    raw_git(&shop, &["commit", "-q", "-a", "--amend", "-m", "later"]);
    raw_git(&shop, &["reflog", "expire", "--expire=now", "--all"]);
    raw_git(&shop, &["gc", "-q", "--prune=now"]);
    let repo = place.git.open_holding(place.path(), &reference).unwrap();
    repo.undo_to(&repo.resolve(&reference).unwrap()).unwrap();
    assert_eq!(read(&shop, "main.txt").unwrap(), "not committed\n");
    repo.drop_ref(&reference).unwrap();
    assert_eq!(raw_git(&shop, &["for-each-ref", "refs/noah"]), "");
}

#[test]
fn a_repository_that_ignores_the_ones_inside_it_is_recorded_with_them() {
    let dir = tempfile::tempdir().unwrap();
    repository(dir.path(), "");
    repository(dir.path(), "extensions/chat");
    // Git writes such a name in codes unless it is told not to.
    repository(dir.path(), "extensions/ร้านค้า");
    write(dir.path(), ".gitignore", "extensions/*/\n");
    let place = Box::around(dir);
    let repo = place.open();
    let before = repo.snapshot("before").unwrap();
    write(place.path(), "extensions/chat/new.txt", "new\n");
    write(place.path(), "extensions/ร้านค้า/main.txt", "ใหม่\n");
    write(place.path(), "main.txt", "outer\n");
    let (_, changes) = repo.changes_since(&before, "after").unwrap();
    assert_eq!(
        kinds(&changes),
        vec![
            ("extensions/chat/new.txt", ChangeKind::Added),
            ("extensions/ร้านค้า/main.txt", ChangeKind::Modified),
            ("main.txt", ChangeKind::Modified)
        ]
    );
}

#[test]
fn a_worktree_holds_every_repository_and_hands_its_work_back() {
    let place = Box::new();
    let dir = place.path();
    // Ignored by the outer repository, and still seen in a worktree.
    write(dir, "shop/.gitignore", "ignored.txt\nplugins/\n");
    let repo = place.open();
    let base = repo.snapshot("base").unwrap();
    let lane = place.data.path().join("lanes/one");
    let work = repo.add_worktree(&lane, &base).unwrap();
    assert_eq!(read(&lane, "shop/main.txt").unwrap(), "shop v1\n");
    assert_eq!(read(&lane, "fresh/new.txt").unwrap(), "never committed\n");
    let (_, nothing) = work.changes_since(&base, "nothing").unwrap();
    assert!(nothing.is_empty(), "{nothing:?}");

    write(&lane, "shop/main.txt", "from the lane\n");
    write(&lane, "shop/plugins/pay/new.txt", "new\n");
    write(&lane, "shop/ignored.txt", "left behind\n");
    write(&lane, "outside.txt", "not allowed\n");
    let (_, changes) = work.changes_since(&base, "after").unwrap();
    assert_eq!(
        kinds(&changes),
        vec![
            ("outside.txt", ChangeKind::Added),
            ("shop/main.txt", ChangeKind::Modified),
            ("shop/plugins/pay/new.txt", ChangeKind::Added),
        ]
    );
    let outside = work.out_of_scope(&changes, &["shop".into()]);
    work.restore(&base, &outside).unwrap();
    assert!(!lane.join("outside.txt").exists());
    let (after, changes) = work.changes_since(&base, "after").unwrap();
    repo.apply(&after, &changes).unwrap();
    assert_eq!(read(dir, "shop/main.txt").unwrap(), "from the lane\n");
    assert_eq!(read(dir, "shop/plugins/pay/new.txt").unwrap(), "new\n");
    assert!(!dir.join("shop/ignored.txt").exists());

    repo.remove_worktree(&lane).unwrap();
    assert!(!lane.exists());
}

#[test]
fn a_checkpoint_is_found_after_repositories_were_added_or_taken_out() {
    let dir = tempfile::tempdir().unwrap();
    repository(dir.path(), "");
    let place = Box::around(dir);
    let single = place.open();
    let old = single
        .keep("checkpoints/old", &single.snapshot("old").unwrap())
        .unwrap();
    repository(place.path(), "inner");
    let joint = place.open();
    let new = joint
        .keep("checkpoints/new", &joint.snapshot("new").unwrap())
        .unwrap();
    assert!(joint.resolve(&old).is_err());
    let holding = |reference: &str| {
        place
            .git
            .open_holding(place.path(), reference)
            .unwrap()
            .resolve(reference)
            .is_ok()
    };
    assert!(holding(&old) && holding(&new));
    std::fs::rename(place.path().join("inner"), place.data.path().join("moved")).unwrap();
    assert!(holding(&old) && holding(&new));
}

#[test]
fn the_projects_in_a_folder_are_listed_with_what_each_changed() {
    let place = Box::new();
    let dir = place.path();
    write(dir, "shop/main.txt", "edited\n");
    write(dir, "shop/added.txt", "a\n");
    std::fs::remove_file(dir.join("apps/api/main.txt")).unwrap();
    write(dir, "site/package.json", "{}\n");
    write(dir, "site/part/package.json", "{}\n");
    write(dir, "site/node_modules/x/package.json", "{}\n");
    write(dir, "shop/admin/package.json", "{}\n");

    let projects = place.projects();
    let list: Vec<(&str, bool, Option<&str>)> = projects
        .iter()
        .map(|project| {
            (
                project.path.as_str(),
                project.repo,
                project.held_by.as_deref(),
            )
        })
        .collect();
    assert_eq!(
        list,
        vec![
            ("", false, None),
            ("fresh", true, None),
            ("shop", true, None),
            ("site", false, None),
            ("apps/api", true, None),
            ("shop/admin", false, Some("shop")),
            ("shop/plugins/pay", true, None),
        ]
    );
    let shop = place.project("shop").state.unwrap();
    assert_eq!(shop.branch.as_deref(), Some("main"));
    assert_eq!(shop.last_commit.as_deref(), Some("first"));
    // The repository inside it is not one of its changes.
    assert_eq!(
        kinds(&shop.changes),
        vec![
            ("main.txt", ChangeKind::Modified),
            ("added.txt", ChangeKind::Added),
            ("admin/package.json", ChangeKind::Added),
        ]
    );
    let api = place.project("apps/api").state.unwrap();
    assert_eq!(kinds(&api.changes), vec![("main.txt", ChangeKind::Deleted)]);
    let fresh = place.project("fresh").state.unwrap();
    assert!(!fresh.has_commits && fresh.last_commit.is_none());
}

#[test]
fn a_commit_takes_only_the_chosen_files_and_leaves_the_rest_as_it_was() {
    let place = Box::new();
    let dir = place.path();
    let shop = dir.join("shop");
    write(&shop, "main.txt", "edited\n");
    write(&shop, "added.txt", "a\n");
    write(&shop, "later.txt", "staged by the user\n");
    raw_git(&shop, &["add", "later.txt"]);

    let change = place
        .git
        .file_change(dir, "shop", "main.txt", 10_000)
        .unwrap();
    assert!(change.contains("-shop v1") && change.contains("+edited"));
    assert!(
        place
            .git
            .file_change(dir, "shop", "ignored.txt", 10_000)
            .is_err()
    );

    let files = ["main.txt".to_string(), "added.txt".to_string()];
    let id = place
        .git
        .commit(dir, "shop", &files, "Edit the shop\n\nWith a reason.")
        .unwrap();
    assert_eq!(raw_git(&shop, &["rev-parse", "main"]).trim(), id);
    assert_eq!(
        raw_git(&shop, &["log", "-1", "--format=%an|%ae|%s|%b"]).trim(),
        "Somchai|somchai@example.invalid|Edit the shop|With a reason."
    );
    assert_eq!(
        raw_git(&shop, &["show", "--name-only", "--format="]).trim(),
        "added.txt\nmain.txt"
    );
    assert_eq!(
        raw_git(&shop, &["status", "--porcelain"]),
        "A  later.txt\n?? plugins/\n"
    );

    // The first commit of a repository.
    raw_git(&dir.join("fresh"), &["config", "user.name", "Somchai"]);
    raw_git(
        &dir.join("fresh"),
        &["config", "user.email", "s@example.invalid"],
    );
    place
        .git
        .commit(dir, "fresh", &["new.txt".into()], "Begin")
        .unwrap();
    assert_eq!(raw_git(&dir.join("fresh"), &["status", "--porcelain"]), "");
    // A deleted file.
    std::fs::remove_file(dir.join("apps/api/main.txt")).unwrap();
    place
        .git
        .commit(dir, "apps/api", &["main.txt".into()], "Remove it")
        .unwrap();
    assert_eq!(
        raw_git(&dir.join("apps/api"), &["ls-files"]).trim(),
        ".gitignore"
    );
}

#[test]
fn a_commit_is_refused_when_it_would_go_wrong() {
    let place = Box::new();
    let dir = place.path();
    let shop = dir.join("shop");
    write(&shop, "main.txt", "edited\n");
    let commit = |path: &str, files: &[&str], message: &str| {
        let files: Vec<String> = files.iter().map(|file| file.to_string()).collect();
        place
            .git
            .commit(dir, path, &files, message)
            .map_err(|error| error.to_string())
    };
    assert!(commit("shop", &["main.txt"], "  ").is_err());
    assert!(commit("shop", &[], "x").is_err());
    assert!(commit("shop", &["../apps/api/main.txt"], "x").is_err());
    assert!(commit("shop", &[".gitignore"], "x").is_err(), "not changed");
    assert!(commit("../elsewhere", &["main.txt"], "x").is_err());
    assert!(commit("notes", &["plan.md"], "x").is_err());

    write(&shop, ".git/MERGE_HEAD", "x\n");
    assert!(
        commit("shop", &["main.txt"], "x")
            .unwrap_err()
            .contains("merge")
    );
    std::fs::remove_file(shop.join(".git/MERGE_HEAD")).unwrap();

    write(&shop, ".gitattributes", "*.txt filter=lfs\n");
    assert!(
        commit("shop", &["main.txt"], "x")
            .unwrap_err()
            .contains("LFS")
    );
    std::fs::remove_file(shop.join(".gitattributes")).unwrap();

    raw_git(&shop, &["checkout", "-q", "--detach"]);
    assert!(
        commit("shop", &["main.txt"], "x")
            .unwrap_err()
            .contains("branch")
    );
    raw_git(&shop, &["checkout", "-q", "main"]);
    commit("shop", &["main.txt"], "x").unwrap();
}

#[test]
fn windows_line_endings_the_user_chose_are_not_changes() {
    let place = Box::new();
    let shop = place.path().join("shop");
    raw_git(&shop, &["config", "core.autocrlf", "true"]);
    write(&shop, "main.txt", "shop v1\r\nsecond line\r\n");
    place
        .git
        .commit(place.path(), "shop", &["main.txt".into()], "Add a line")
        .unwrap();
    assert_eq!(
        raw_git(&shop, &["show", "HEAD:main.txt"]),
        "shop v1\nsecond line\n"
    );
    assert!(place.project("shop").state.unwrap().changes.is_empty());
}

#[test]
fn a_plain_project_can_start_using_git() {
    let place = Box::new();
    let dir = place.path();
    write(dir, "site/package.json", "{}\n");
    place.git.start(dir, "site").unwrap();
    assert!(place.project("site").repo);
    assert!(place.git.start(dir, "site").is_err());
    assert!(place.git.start(dir, "../x").is_err());
}
