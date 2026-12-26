//! One project on two PCs: here, two folders with a snapshot store each.

use std::path::{Path, PathBuf};
use std::process::Command;

use noah_gitops::{Git, PartPull, Prefer, PullUndo, Pulled, Standing};

fn raw_git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@t"])
        .args(["-c", "commit.gpgsign=false", "-c", "core.quotePath=false"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

struct Pc {
    dir: tempfile::TempDir,
    git: Git,
}

impl Pc {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let git = Git::find(std::env::var("PATH").ok().as_deref())
            .unwrap()
            .with_stores(dir.path().join("data"));
        std::fs::create_dir_all(dir.path().join("work")).unwrap();
        Self { dir, git }
    }

    fn folder(&self) -> PathBuf {
        self.dir.path().join("work")
    }

    fn write(&self, path: &str, text: &str) {
        let full = self.folder().join(path);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, text).unwrap();
    }

    fn read(&self, path: &str) -> Option<String> {
        std::fs::read_to_string(self.folder().join(path)).ok()
    }

    fn run(&self, path: &str, args: &[&str]) -> String {
        raw_git(&self.folder().join(path), args)
    }

    fn repository(&self, path: &str) {
        std::fs::create_dir_all(self.folder().join(path)).unwrap();
        self.run(path, &["init", "-q", "-b", "main"]);
        self.plain_lines(path);
    }

    /// The tests do not depend on the line endings this computer's Git uses.
    fn plain_lines(&self, path: &str) {
        self.run(path, &["config", "core.autocrlf", "false"]);
    }

    fn commit(&self, path: &str, message: &str) {
        self.run(path, &["add", "-A"]);
        self.run(path, &["commit", "-q", "-m", message]);
    }

    fn standing(&self, other: &Pc) -> Standing {
        let theirs = other.git.share_look(&other.folder()).unwrap();
        self.git.share_standing(&self.folder(), &theirs).unwrap()
    }

    /// What the button does: ask, take in, put together.
    fn pull(&self, other: &Pc, prefer: Option<Prefer>) -> Pulled {
        let haves = self.git.share_haves(&self.folder()).unwrap();
        let theirs = other.git.share_offer(&other.folder()).unwrap();
        for part in &theirs {
            let have = haves.get(&part.path).cloned().unwrap_or_default();
            let commit = part.at.as_ref().unwrap();
            let mut pack = Vec::new();
            if !have.contains(commit) {
                other
                    .git
                    .share_pack(&other.folder(), &part.path, commit, &have, &mut pack)
                    .unwrap();
            }
            self.git
                .share_receive(&self.folder(), part, &mut &pack[..])
                .unwrap();
        }
        self.git
            .share_merge(&self.folder(), &theirs, prefer)
            .unwrap()
    }

    fn pulled(&self, other: &Pc) -> (Vec<PartPull>, PullUndo) {
        match self.pull(other, None) {
            Pulled::Done { parts, undo } => (parts, undo),
            Pulled::Clash(files) => panic!("clash: {files:?}"),
        }
    }
}

/// Two PCs with the same project, up to date with each other.
fn pair() -> (Pc, Pc) {
    let (desk, laptop) = (Pc::new(), Pc::new());
    desk.repository("");
    desk.write("page.html", "one\ntwo\nthree\nfour\nfive\nsix\nseven\n");
    desk.write("style.css", "a\n");
    desk.write(".gitignore", "secret.env\n");
    desk.commit("", "first");
    laptop.repository("");
    laptop.pulled(&desk);
    (desk, laptop)
}

#[test]
fn a_project_arrives_with_its_history_and_its_uncommitted_work() {
    let (desk, laptop) = (Pc::new(), Pc::new());
    desk.repository("");
    desk.run("", &["checkout", "-q", "-b", "งานใหม่"]);
    desk.run(
        "",
        &["remote", "add", "origin", "https://me:pw@example.com/a.git"],
    );
    desk.write("หน้าแรก.html", "v1\n");
    desk.write("old.txt", "old\n");
    desk.write(".gitignore", "secret.env\n");
    desk.commit("", "first");
    desk.write("หน้าแรก.html", "v2\n");
    desk.write("new/idea.txt", "idea\n");
    desk.write("secret.env", "KEY=1\n");
    std::fs::remove_file(desk.folder().join("old.txt")).unwrap();
    let status = desk.run("", &["status", "--porcelain"]);

    assert_eq!(
        laptop.git.share_haves(&laptop.folder()).unwrap().len(),
        0,
        "nothing here yet"
    );
    let (parts, _) = laptop.pulled(&desk);
    assert!(parts[0].added && !parts[0].apart);
    assert_eq!((parts[0].files, parts[0].commits), (3, 1));
    assert_eq!(laptop.read("หน้าแรก.html").unwrap().trim(), "v2");
    assert_eq!(laptop.read("new/idea.txt").unwrap().trim(), "idea");
    assert_eq!(laptop.read("secret.env"), None, "ignored files stay put");
    assert_eq!(laptop.read("old.txt"), None);
    // The other PC's Git sees exactly the same project.
    assert_eq!(laptop.run("", &["status", "--porcelain"]), status);
    assert_eq!(laptop.run("", &["branch", "--show-current"]), "งานใหม่");
    assert_eq!(
        laptop.run("", &["rev-parse", "HEAD"]),
        desk.run("", &["rev-parse", "HEAD"])
    );
    assert_eq!(
        laptop.run("", &["remote", "get-url", "origin"]),
        "https://example.com/a.git"
    );
    // The PC it came from is as it was.
    assert_eq!(desk.run("", &["status", "--porcelain"]), status);
    assert_eq!(laptop.standing(&desk), Standing::Same);
    assert_eq!(desk.standing(&laptop), Standing::Same);
}

#[test]
fn each_pc_knows_who_has_something_new() {
    let (desk, laptop) = pair();
    desk.write("style.css", "b\n");
    assert_eq!(laptop.standing(&desk), Standing::Theirs);
    assert_eq!(desk.standing(&laptop), Standing::Ours);
    laptop.pulled(&desk);
    assert_eq!(laptop.read("style.css").as_deref(), Some("b\n"));
    assert_eq!(laptop.standing(&desk), Standing::Same);
    // A commit alone is news too: the files are the same, the history is not.
    desk.commit("", "second");
    assert_eq!(laptop.standing(&desk), Standing::Theirs);
    let (parts, _) = laptop.pulled(&desk);
    assert_eq!((parts[0].files, parts[0].commits), (0, 1));
    assert_eq!(laptop.run("", &["status", "--porcelain"]), "");
    assert_eq!(laptop.standing(&desk), Standing::Same);
    assert_eq!(desk.standing(&laptop), Standing::Same);
}

#[test]
fn work_done_on_both_pcs_is_put_together() {
    let (desk, laptop) = pair();
    desk.write("page.html", "ONE\ntwo\nthree\nfour\nfive\nsix\nseven\n");
    desk.write("desk.txt", "desk\n");
    laptop.write("page.html", "one\ntwo\nthree\nfour\nfive\nsix\nSEVEN\n");
    laptop.write("laptop.txt", "laptop\n");
    assert_eq!(laptop.standing(&desk), Standing::Theirs);
    laptop.pulled(&desk);
    let both = "ONE\ntwo\nthree\nfour\nfive\nsix\nSEVEN\n";
    assert_eq!(laptop.read("page.html").as_deref(), Some(both));
    assert_eq!(laptop.read("desk.txt").as_deref(), Some("desk\n"));
    assert_eq!(laptop.read("laptop.txt").as_deref(), Some("laptop\n"));
    // Now the first PC only has to follow.
    assert_eq!(laptop.standing(&desk), Standing::Ours);
    assert_eq!(desk.standing(&laptop), Standing::Theirs);
    desk.pulled(&laptop);
    assert_eq!(desk.read("page.html").as_deref(), Some(both));
    assert_eq!(desk.standing(&laptop), Standing::Same);
    // A file deleted on one PC goes on the other one too.
    std::fs::remove_file(desk.folder().join("laptop.txt")).unwrap();
    laptop.pulled(&desk);
    assert_eq!(laptop.read("laptop.txt"), None);
}

#[test]
fn a_clash_changes_nothing_until_the_user_decides() {
    let (desk, laptop) = pair();
    desk.write("style.css", "desk\n");
    desk.write("other.txt", "new\n");
    laptop.write("style.css", "laptop\n");
    assert_eq!(
        laptop.pull(&desk, None),
        Pulled::Clash(vec!["style.css".into()])
    );
    assert_eq!(laptop.read("style.css").as_deref(), Some("laptop\n"));
    assert_eq!(laptop.read("other.txt"), None);
    assert_eq!(laptop.standing(&desk), Standing::Theirs);

    let Pulled::Done { undo, .. } = laptop.pull(&desk, Some(Prefer::Theirs)) else {
        panic!("still a clash");
    };
    assert_eq!(laptop.read("style.css").as_deref(), Some("desk\n"));
    assert_eq!(laptop.read("other.txt").as_deref(), Some("new\n"));
    // Undo brings back this PC's own version, and the clash with it.
    laptop.git.share_undo(&laptop.folder(), &undo).unwrap();
    assert_eq!(laptop.read("style.css").as_deref(), Some("laptop\n"));
    assert_eq!(laptop.read("other.txt"), None);
    assert_eq!(laptop.standing(&desk), Standing::Theirs);

    let Pulled::Done { .. } = laptop.pull(&desk, Some(Prefer::Ours)) else {
        panic!("still a clash");
    };
    assert_eq!(laptop.read("style.css").as_deref(), Some("laptop\n"));
    assert_eq!(laptop.read("other.txt").as_deref(), Some("new\n"));
    // The decision holds for the other PC as well.
    desk.pulled(&laptop);
    assert_eq!(desk.read("style.css").as_deref(), Some("laptop\n"));
}

#[test]
fn undo_takes_the_branch_back_too_and_does_not_undo_the_other_pc() {
    let (desk, laptop) = pair();
    let before = laptop.run("", &["rev-parse", "HEAD"]);
    desk.write("style.css", "b\n");
    desk.commit("", "second");
    let (_, undo) = laptop.pulled(&desk);
    assert_ne!(laptop.run("", &["rev-parse", "HEAD"]), before);
    laptop.git.share_undo(&laptop.folder(), &undo).unwrap();
    assert_eq!(laptop.run("", &["rev-parse", "HEAD"]), before);
    assert_eq!(laptop.run("", &["status", "--porcelain"]), "");
    // Going back here is not a change that the other PC should follow.
    assert_eq!(desk.standing(&laptop), Standing::Ours);
    laptop.pulled(&desk);
    assert_eq!(laptop.read("style.css").as_deref(), Some("b\n"));
}

#[test]
fn histories_that_went_apart_stay_as_they_are_but_the_files_come() {
    let (desk, laptop) = pair();
    desk.write("desk.txt", "1\n");
    desk.commit("", "on the desk");
    laptop.write("laptop.txt", "1\n");
    laptop.commit("", "on the laptop");
    let head = laptop.run("", &["rev-parse", "HEAD"]);
    let (parts, _) = laptop.pulled(&desk);
    assert!(parts[0].apart);
    assert_eq!(laptop.run("", &["rev-parse", "HEAD"]), head);
    assert_eq!(laptop.read("desk.txt").as_deref(), Some("1\n"));
    assert_eq!(laptop.run("", &["status", "--porcelain"]), "?? desk.txt");
    // It is not reported as new again.
    assert_ne!(laptop.standing(&desk), Standing::Theirs);

    // Another branch is not switched to, either.
    let (desk, laptop) = pair();
    desk.run("", &["checkout", "-q", "-b", "idea"]);
    desk.write("idea.txt", "1\n");
    desk.commit("", "idea");
    let (parts, _) = laptop.pulled(&desk);
    assert!(parts[0].apart);
    assert_eq!(laptop.run("", &["branch", "--show-current"]), "main");
    assert_eq!(laptop.read("idea.txt").as_deref(), Some("1\n"));
}

#[test]
fn copies_that_were_never_connected_meet_at_their_common_commit() {
    let (desk, laptop) = (Pc::new(), Pc::new());
    desk.repository("");
    desk.write("a.txt", "a\n");
    desk.write("b.txt", "b\n");
    desk.commit("", "first");
    std::fs::remove_dir(laptop.folder()).unwrap();
    let from = desk.folder().display().to_string();
    raw_git(
        laptop.dir.path(),
        &["-c", "core.autocrlf=false", "clone", "-q", &from, "work"],
    );
    laptop.plain_lines("");
    desk.write("a.txt", "a on the desk\n");
    laptop.write("b.txt", "b on the laptop\n");
    assert_eq!(laptop.standing(&desk), Standing::Theirs);
    laptop.pulled(&desk);
    assert_eq!(laptop.read("a.txt").as_deref(), Some("a on the desk\n"));
    assert_eq!(laptop.read("b.txt").as_deref(), Some("b on the laptop\n"));
}

#[test]
fn line_endings_of_either_pc_are_not_a_change() {
    let (desk, laptop) = pair();
    // The laptop's Git writes Windows line endings into its files, the desk's does not.
    laptop.run("", &["config", "core.autocrlf", "true"]);
    std::fs::remove_file(laptop.folder().join("page.html")).unwrap();
    std::fs::remove_file(laptop.folder().join("style.css")).unwrap();
    laptop.run("", &["checkout", "-q", "--", "."]);
    assert_eq!(laptop.read("style.css").as_deref(), Some("a\r\n"));
    assert_eq!(laptop.standing(&desk), Standing::Same);
    desk.write("page.html", "ONE\ntwo\nthree\nfour\nfive\nsix\nseven\n");
    laptop.write(
        "page.html",
        "one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\nSEVEN\r\n",
    );
    laptop.pulled(&desk);
    assert_eq!(
        laptop.read("page.html").as_deref(),
        Some("ONE\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\nSEVEN\r\n")
    );
    desk.pulled(&laptop);
    assert_eq!(
        desk.read("page.html").as_deref(),
        Some("ONE\ntwo\nthree\nfour\nfive\nsix\nSEVEN\n")
    );
}

#[test]
fn a_folder_with_several_repositories_arrives_whole() {
    let (desk, laptop) = (Pc::new(), Pc::new());
    for path in ["shop", "apps/api", "shop/plugins/pay"] {
        desk.repository(path);
        desk.write(&format!("{path}/main.txt"), &format!("{path}\n"));
        desk.commit(path, "first");
    }
    desk.repository("fresh");
    desk.write("fresh/new.txt", "never committed\n");
    desk.write("notes/plan.md", "plan\n");
    let (parts, _) = laptop.pulled(&desk);
    assert_eq!(parts.len(), 5);
    assert!(parts.iter().all(|part| !part.skipped && !part.apart));
    for path in [
        "shop/main.txt",
        "apps/api/main.txt",
        "shop/plugins/pay/main.txt",
        "fresh/new.txt",
        "notes/plan.md",
    ] {
        assert!(laptop.read(path).is_some(), "{path}");
    }
    assert_eq!(
        laptop.run("shop/plugins/pay", &["log", "--format=%s"]),
        "first"
    );
    assert_eq!(laptop.standing(&desk), Standing::Same);

    laptop.write("notes/plan.md", "better plan\n");
    laptop.write("shop/main.txt", "changed\n");
    desk.write("apps/api/more.txt", "more\n");
    assert_eq!(desk.standing(&laptop), Standing::Theirs);
    let (_, undo) = desk.pulled(&laptop);
    assert_eq!(desk.read("notes/plan.md").unwrap().trim(), "better plan");
    assert_eq!(desk.read("shop/main.txt").unwrap().trim(), "changed");
    assert_eq!(desk.read("apps/api/more.txt").unwrap(), "more\n");
    desk.git.share_undo(&desk.folder(), &undo).unwrap();
    assert_eq!(desk.read("shop/main.txt").unwrap(), "shop\n");
    assert_eq!(desk.read("apps/api/more.txt").unwrap(), "more\n");
}

#[test]
fn files_that_are_in_the_way_are_left_alone() {
    let (desk, laptop) = (Pc::new(), Pc::new());
    desk.repository("shop");
    desk.write("shop/a.txt", "a\n");
    desk.commit("shop", "first");
    desk.repository("api");
    desk.write("api/a.txt", "a\n");
    desk.commit("api", "first");
    // The laptop has a folder of that name that is no repository.
    laptop.write("shop/a.txt", "mine\n");
    let (parts, _) = laptop.pulled(&desk);
    let shop = parts.iter().find(|part| part.path == "shop").unwrap();
    assert!(shop.skipped);
    assert_eq!(laptop.read("shop/a.txt").as_deref(), Some("mine\n"));
    assert!(laptop.read("api/a.txt").is_some());
    assert_ne!(laptop.standing(&desk), Standing::Theirs);
}

#[test]
fn an_unfinished_merge_or_a_damaged_answer_stops_it() {
    let (desk, laptop) = pair();
    desk.write("style.css", "b\n");
    let theirs = desk.git.share_offer(&desk.folder()).unwrap();
    let commit = theirs[0].at.clone().unwrap();
    let mut pack = Vec::new();
    desk.git
        .share_pack(&desk.folder(), "", &commit, &[], &mut pack)
        .unwrap();
    let half = &pack[..pack.len() / 2];
    let folder = laptop.folder();
    for sent in [half, b""] {
        let taken = laptop.git.share_receive(&folder, &theirs[0], &mut &*sent);
        assert!(taken.unwrap_err().to_string().contains("damaged"));
    }
    let mut outside = theirs[0].clone();
    outside.path = "../elsewhere".into();
    let taken = laptop.git.share_receive(&folder, &outside, &mut &pack[..]);
    assert!(taken.is_err());

    assert!(
        laptop
            .git
            .share_receive(&folder, &theirs[0], &mut &pack[..])
            .unwrap()
    );
    let head = laptop.run("", &["rev-parse", "HEAD"]);
    std::fs::write(folder.join(".git/MERGE_HEAD"), head).unwrap();
    let refused = laptop.git.share_merge(&folder, &theirs, None).unwrap_err();
    assert!(refused.to_string().contains("Finish the merge"));
    assert_eq!(laptop.read("style.css").as_deref(), Some("a\n"));
}

/// Writes an object as it is, also one that Git itself would not make.
fn object(dir: &Path, kind: &str, bytes: &[u8]) -> String {
    let file = dir.join("object.tmp");
    std::fs::write(&file, bytes).unwrap();
    let id = raw_git(
        dir,
        &["hash-object", "-t", kind, "-w", "--literally", "object.tmp"],
    );
    std::fs::remove_file(file).unwrap();
    id.trim().to_string()
}

#[test]
fn a_path_that_leads_out_of_the_project_writes_nothing() {
    let (desk, laptop) = pair();
    let folder = desk.folder();
    let theirs = desk.git.share_offer(&folder).unwrap();
    let head = desk.run("", &["rev-parse", "HEAD"]).trim().to_string();
    let blob = object(&folder, "blob", b"bad\n");
    let bytes = |id: &str| -> Vec<u8> {
        (0..20)
            .map(|at| u8::from_str_radix(&id[at * 2..at * 2 + 2], 16).unwrap())
            .collect()
    };
    let tree = |mode: &str, name: &str, id: &str| {
        let mut tree = format!("{mode} {name}\0").into_bytes();
        tree.extend(bytes(id));
        object(&folder, "tree", &tree)
    };
    let file = tree("100644", "evil.txt", &blob);
    for outer in ["..", ".git"] {
        let root = tree("40000", outer, &file);
        let commit = desk.run("", &["commit-tree", &root, "-m", "x", "-p", &head]);
        let mut offer = theirs[0].clone();
        offer.at = Some(commit.trim().to_string());
        let mut pack = Vec::new();
        desk.git
            .share_pack(&folder, "", offer.at.as_ref().unwrap(), &[], &mut pack)
            .unwrap();
        let here = laptop.folder();
        let taken = laptop
            .git
            .share_receive(&here, &offer, &mut &pack[..])
            .and_then(|_| laptop.git.share_merge(&here, &[offer], None));
        assert!(taken.is_err(), "{outer}");
        assert!(!here.join("../evil.txt").exists());
        assert!(!here.join(".git/evil.txt").exists());
        assert_eq!(laptop.read("style.css").as_deref(), Some("a\n"), "{outer}");
    }
}

#[test]
fn programs_named_in_a_repository_never_run() {
    let (desk, laptop) = pair();
    for pc in [&desk, &laptop] {
        let mark = pc.dir.path().join("ran");
        let run = format!("echo x >> '{}'; cat", mark.display()).replace('\\', "/");
        for key in [
            "filter.evil.clean",
            "filter.evil.smudge",
            "Filter.Evil.process",
            "merge.evil.driver",
        ] {
            pc.run("", &["config", key, &run]);
        }
        pc.run("", &["config", "filter.evil.required", "true"]);
        pc.write(".git/info/attributes", "* filter=evil merge=evil\n");
    }
    desk.write("page.html", "ONE\ntwo\nthree\nfour\nfive\nsix\nseven\n");
    laptop.write("page.html", "one\ntwo\nthree\nfour\nfive\nsix\nSEVEN\n");
    laptop.pulled(&desk);
    let both = "ONE\ntwo\nthree\nfour\nfive\nsix\nSEVEN\n";
    assert_eq!(laptop.read("page.html").as_deref(), Some(both));
    for pc in [&desk, &laptop] {
        assert!(!pc.dir.path().join("ran").exists());
    }
}
