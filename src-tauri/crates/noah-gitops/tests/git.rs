//! Snapshots, change detection, restore and undo on temporary Git repositories.

use std::path::{Path, PathBuf};
use std::process::Command;

use noah_gitops::{ChangeKind, Git};

fn git() -> Git {
    Git::find(std::env::var("PATH").ok().as_deref()).expect("Git is installed")
}

fn raw_git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "-c",
            "commit.gpgsign=false",
        ])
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

/// A repository with one commit, an uncommitted edit, an untracked file and an ignored file.
fn project() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    raw_git(dir.path(), &["init", "-q"]);
    write(dir.path(), "README.md", "v1\n");
    write(dir.path(), "src/app.ts", "app\n");
    write(dir.path(), ".gitignore", "node_modules/\n");
    raw_git(dir.path(), &["add", "-A"]);
    raw_git(dir.path(), &["commit", "-q", "-m", "init"]);
    write(dir.path(), "README.md", "v2 not committed\n");
    write(dir.path(), "notes.txt", "untracked\n");
    write(dir.path(), "node_modules/x.js", "ignored\n");
    dir
}

#[test]
fn snapshots_leave_branch_index_and_files_alone() {
    let dir = project();
    let git = git();
    let repo = git.open(dir.path(), false).unwrap();
    let status_before = raw_git(dir.path(), &["status", "--porcelain"]);
    let head_before = raw_git(dir.path(), &["rev-parse", "HEAD"]);
    let snapshot = repo.snapshot("NOAH: before run").unwrap();
    repo.keep("checkpoints/run-1", &snapshot).unwrap();
    assert_eq!(
        raw_git(dir.path(), &["status", "--porcelain"]),
        status_before
    );
    assert_eq!(raw_git(dir.path(), &["rev-parse", "HEAD"]), head_before);
    assert_eq!(raw_git(dir.path(), &["stash", "list"]), "");
    // The snapshot holds the uncommitted edit and the untracked file, not the ignored one.
    assert_eq!(
        raw_git(dir.path(), &["show", &format!("{snapshot}:README.md")]),
        "v2 not committed\n"
    );
    assert_eq!(
        raw_git(dir.path(), &["show", &format!("{snapshot}:notes.txt")]),
        "untracked\n"
    );
    assert!(
        raw_git(dir.path(), &["ls-tree", "-r", "--name-only", &snapshot])
            .lines()
            .all(|line| !line.starts_with("node_modules"))
    );
    assert_eq!(
        repo.resolve("refs/noah/checkpoints/run-1").unwrap(),
        snapshot
    );
}

#[test]
fn finds_exactly_what_changed_and_puts_it_back() {
    let dir = project();
    let git = git();
    let repo = git.open(dir.path(), false).unwrap();
    let before = repo.snapshot("before").unwrap();

    // What an agent might do: edit, add, delete.
    write(dir.path(), "src/app.ts", "changed by agent\n");
    write(dir.path(), "src/new/feature.ts", "new\n");
    std::fs::remove_file(dir.path().join("notes.txt")).unwrap();

    let (_, mut changes) = repo.changes_since(&before, "after").unwrap();
    changes.sort_by(|a, b| a.path.cmp(&b.path));
    let summary: Vec<(String, ChangeKind)> =
        changes.iter().map(|c| (c.path.clone(), c.kind)).collect();
    assert_eq!(
        summary,
        vec![
            ("notes.txt".into(), ChangeKind::Deleted),
            ("src/app.ts".into(), ChangeKind::Modified),
            ("src/new/feature.ts".into(), ChangeKind::Added),
        ]
    );
    let diff = repo
        .diff(
            &before,
            &repo.snapshot("now").unwrap(),
            &["src/app.ts".into()],
            10_000,
        )
        .unwrap();
    assert!(diff.contains("+changed by agent"));

    repo.restore(&before, &changes).unwrap();
    assert_eq!(read(dir.path(), "src/app.ts").as_deref(), Some("app\n"));
    assert_eq!(
        read(dir.path(), "notes.txt").as_deref(),
        Some("untracked\n")
    );
    assert!(
        !dir.path().join("src/new").exists(),
        "empty folders the agent made are removed"
    );
    assert_eq!(
        read(dir.path(), "README.md").as_deref(),
        Some("v2 not committed\n"),
        "the user's own edit is kept"
    );
    assert_eq!(
        read(dir.path(), "node_modules/x.js").as_deref(),
        Some("ignored\n")
    );
}

#[test]
fn out_of_scope_changes_are_found_and_only_they_are_undone() {
    let dir = project();
    let git = git();
    let repo = git.open(dir.path(), false).unwrap();
    let before = repo.snapshot("before").unwrap();
    write(dir.path(), "src/app.ts", "in scope\n");
    write(dir.path(), "README.md", "out of scope\n");
    let (_, changes) = repo.changes_since(&before, "after").unwrap();
    let outside = repo.out_of_scope(&changes, &["src/**".into()]);
    assert_eq!(outside.len(), 1);
    assert_eq!(outside[0].path, "README.md");
    repo.restore(&before, &outside).unwrap();
    assert_eq!(
        read(dir.path(), "README.md").as_deref(),
        Some("v2 not committed\n")
    );
    assert_eq!(
        read(dir.path(), "src/app.ts").as_deref(),
        Some("in scope\n")
    );
}

#[test]
fn undo_returns_the_whole_project_to_the_checkpoint() {
    let dir = project();
    let git = git();
    let repo = git.open(dir.path(), false).unwrap();
    let checkpoint = repo.snapshot("checkpoint").unwrap();
    let reference = repo.keep("checkpoints/run-2", &checkpoint).unwrap();
    for (path, text) in [("a.txt", "1"), ("src/app.ts", "2"), ("deep/er/b.txt", "3")] {
        write(dir.path(), path, text);
    }
    std::fs::remove_file(dir.path().join("README.md")).unwrap();
    let undone = repo.undo_to(&repo.resolve(&reference).unwrap()).unwrap();
    assert_eq!(undone.len(), 4);
    let (_, left) = repo.changes_since(&checkpoint, "check").unwrap();
    assert!(left.is_empty(), "still different: {left:?}");
    assert_eq!(
        read(dir.path(), "README.md").as_deref(),
        Some("v2 not committed\n")
    );
    repo.drop_ref(&reference).unwrap();
    assert!(repo.resolve(&reference).is_err());
    assert!(
        repo.drop_ref("refs/heads/main").is_err(),
        "only NOAH's refs can be removed"
    );
}

#[test]
fn works_in_a_new_folder_and_a_project_inside_a_bigger_repository() {
    let empty = tempfile::tempdir().unwrap();
    write(empty.path(), "index.html", "<h1>hi</h1>");
    let git = git();
    assert!(git.open(empty.path(), false).is_err());
    let repo = git.open(empty.path(), true).unwrap();
    assert!(repo.head().is_none());
    let before = repo.snapshot("first").unwrap();
    write(empty.path(), "index.html", "<h1>changed</h1>");
    let (_, changes) = repo.changes_since(&before, "after").unwrap();
    assert_eq!(changes.len(), 1);

    let outer = project();
    let inner = outer.path().join("src");
    let repo = git.open(&inner, false).unwrap();
    let before = repo.snapshot("before").unwrap();
    write(&inner, "app.ts", "edited\n");
    write(
        outer.path(),
        "README.md",
        "edited outside the project folder\n",
    );
    let (_, changes) = repo.changes_since(&before, "after").unwrap();
    let outside = repo.out_of_scope(&changes, &["**".into()]);
    assert_eq!(outside.len(), 1, "{outside:?}");
    assert_eq!(outside[0].path, "README.md");
    assert_eq!(repo.project_path("src/app.ts"), Some("app.ts"));
}

#[test]
fn refuses_unsafe_paths_and_names() {
    let dir = project();
    let git = git();
    let repo = git.open(dir.path(), false).unwrap();
    let before = repo.snapshot("before").unwrap();
    let escape = noah_gitops::Change {
        path: "../outside.txt".into(),
        kind: ChangeKind::Added,
    };
    assert!(repo.restore(&before, &[escape]).is_err());
    let absolute = noah_gitops::Change {
        path: "C:/Windows/win.ini".into(),
        kind: ChangeKind::Added,
    };
    assert!(repo.restore(&before, &[absolute]).is_err());
    assert!(repo.keep("../heads/main", &before).is_err());
}

#[test]
fn repository_filters_do_not_run() {
    let dir = project();
    // A clean filter that would leave a marker file if Git ran it.
    let marker = dir.path().join("filter-ran");
    let command = format!(
        "sh -c 'touch \"{}\"; cat'",
        marker.display().to_string().replace('\\', "/")
    );
    raw_git(dir.path(), &["config", "filter.evil.clean", &command]);
    raw_git(dir.path(), &["config", "filter.evil.required", "true"]);
    write(dir.path(), ".gitattributes", "*.txt filter=evil\n");
    write(dir.path(), "x.txt", "data\n");
    let git = git();
    let repo = git.open(dir.path(), false).unwrap();
    repo.snapshot("with filter").unwrap();
    assert!(!marker.exists(), "the repository's clean filter ran");
}

#[test]
fn a_worktree_works_beside_the_project_and_its_changes_are_applied_back() {
    let dir = project();
    let lanes = tempfile::tempdir().unwrap();
    let git = git();
    let repo = git.open(dir.path(), false).unwrap();
    let status_before = raw_git(dir.path(), &["status", "--porcelain"]);
    let head_before = raw_git(dir.path(), &["rev-parse", "HEAD"]);
    let base = repo.snapshot("NOAH: before task").unwrap();

    let lane_dir = lanes.path().join("lane-1");
    let lane = repo.add_worktree(&lane_dir, &base).unwrap();
    // The worktree has the project as it was, uncommitted and untracked files included, but not
    // ignored ones.
    assert_eq!(
        read(&lane_dir, "README.md").as_deref(),
        Some("v2 not committed\n")
    );
    assert_eq!(read(&lane_dir, "notes.txt").as_deref(), Some("untracked\n"));
    assert_eq!(read(&lane_dir, "node_modules/x.js"), None);
    assert!(
        repo.add_worktree(&dir.path().join("inside"), &base)
            .is_err()
    );
    // Windows has other spellings of the same folder: another case, or a short name such as RUNNER~1.
    let shouted = PathBuf::from(dir.path().to_string_lossy().to_uppercase());
    if cfg!(windows) {
        let refused = repo.add_worktree(&shouted.join("deep").join("inside"), &base);
        assert!(refused.is_err());
        assert!(!dir.path().join("deep").exists());
    }

    // Work in the worktree does not reach the project until it is applied.
    write(&lane_dir, "src/app.ts", "app v2\n");
    write(&lane_dir, "src/new.ts", "new\n");
    std::fs::remove_file(lane_dir.join("notes.txt")).unwrap();
    let (done, changes) = lane.changes_since(&base, "NOAH: after task").unwrap();
    assert_eq!(changes.len(), 3);
    assert_eq!(read(dir.path(), "src/app.ts").as_deref(), Some("app\n"));
    // Meanwhile the project changed elsewhere; applying keeps that.
    write(dir.path(), "other.txt", "other\n");
    repo.apply(&done, &changes).unwrap();
    assert_eq!(read(dir.path(), "src/app.ts").as_deref(), Some("app v2\n"));
    assert_eq!(read(dir.path(), "src/new.ts").as_deref(), Some("new\n"));
    assert_eq!(read(dir.path(), "notes.txt"), None);
    assert_eq!(read(dir.path(), "other.txt").as_deref(), Some("other\n"));
    assert_eq!(
        read(dir.path(), "node_modules/x.js").as_deref(),
        Some("ignored\n")
    );

    repo.remove_worktree(&lane_dir).unwrap();
    assert!(!lane_dir.exists());
    let listed = raw_git(dir.path(), &["worktree", "list", "--porcelain"]);
    assert_eq!(listed.matches("worktree ").count(), 1, "{listed}");
    assert_eq!(raw_git(dir.path(), &["rev-parse", "HEAD"]), head_before);
    // The project's branch and index are untouched; only the applied files differ.
    let status_after = raw_git(dir.path(), &["status", "--porcelain"]);
    assert_ne!(status_after, status_before);
    assert!(status_after.contains("src/new.ts") && !status_after.contains("lane-1"));
}

#[test]
fn a_worktree_of_a_project_inside_a_bigger_repository_opens_at_the_project() {
    let dir = project();
    write(dir.path(), "apps/web/index.html", "<p>web</p>\n");
    let lanes = tempfile::tempdir().unwrap();
    let git = git();
    let repo = git.open(&dir.path().join("apps/web"), false).unwrap();
    let base = repo.snapshot("NOAH: before task").unwrap();
    let lane_dir = lanes.path().join("lane");
    let lane = repo.add_worktree(&lane_dir, &base).unwrap();
    assert_eq!(
        std::fs::canonicalize(lane.project_dir()).unwrap(),
        std::fs::canonicalize(lane_dir.join("apps/web")).unwrap()
    );
    assert_eq!(lane.project_path("apps/web/index.html"), Some("index.html"));
    repo.remove_worktree(&lane_dir).unwrap();
    // A worktree folder already gone (as after a crash) is forgotten without an error.
    let gone = lanes.path().join("gone");
    repo.add_worktree(&gone, &base).unwrap();
    std::fs::remove_dir_all(&gone).unwrap();
    repo.remove_worktree(&gone).unwrap();
}

#[test]
fn repository_hooks_do_not_run_and_nothing_is_left_in_temp() {
    let dir = project();
    let lanes = tempfile::tempdir().unwrap();
    // A hook in the usual place, and one in a folder the repository's own config points to.
    let marker = lanes.path().join("hook-ran.txt");
    let script = format!(
        "#!/bin/sh\necho ran > '{}'\n",
        marker.display().to_string().replace('\\', "/")
    );
    write(dir.path(), ".git/hooks/post-checkout", &script);
    write(dir.path(), "my-hooks/post-checkout", &script);
    let temp_before: Vec<_> = std::fs::read_dir(std::env::temp_dir())
        .unwrap()
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name())
        .filter(|name| name.to_string_lossy().starts_with("noah-no-hooks"))
        .collect();

    for hooks in [None, Some("my-hooks")] {
        if let Some(folder) = hooks {
            raw_git(dir.path(), &["config", "core.hooksPath", folder]);
        }
        let git = git();
        let repo = git.open(dir.path(), false).unwrap();
        let base = repo.snapshot("NOAH: before task").unwrap();
        let lane_dir = lanes.path().join(format!("lane-{}", hooks.is_some()));
        // Checking out a worktree is when Git would run post-checkout.
        repo.add_worktree(&lane_dir, &base).unwrap();
        repo.remove_worktree(&lane_dir).unwrap();
        assert!(!marker.exists(), "a repository hook ran");
    }
    // Git itself does run the hook, so the check above means something.
    raw_git(
        dir.path(),
        &[
            "worktree",
            "add",
            "--detach",
            "-q",
            &lanes.path().join("plain").display().to_string(),
        ],
    );
    assert!(marker.exists(), "the hook works when Git runs it normally");

    let temp_after = std::fs::read_dir(std::env::temp_dir())
        .unwrap()
        .filter_map(|entry| entry.ok())
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("noah-no-hooks")
        })
        .count();
    assert!(
        temp_after <= temp_before.len(),
        "NOAH made no hooks folder in temp"
    );
}
