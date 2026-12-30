# Testing

Every automated test is deterministic. Tests use:
- temporary Git repositories;
- temporary SQLite files;
- temporary data folders;
- a fake CLI in place of the real ones.

No test signs in to a provider or uses quota.

## Checks before a milestone or release

Run the Rust checks from `src-tauri/`: ts-rs writes `src/bindings` relative to that folder.

```powershell
cd src-tauri
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cd ..
pnpm typecheck
pnpm test
pnpm notices --check      # third-party notices match the lock files
pnpm tauri build          # app and installer
pnpm e2e                  # the built app, end to end
cargo build -p noah-peers --example two_casts --manifest-path src-tauri/Cargo.toml
pnpm e2e:pcs              # My PCs, with two windows of the built app and a stand-in for Cast
pnpm e2e:installer        # the installer, end to end
```

## What the tests cover

- **`noah-core`:** agent validation, path scopes, group rules, routing, plan validation, the state
  machine, result schemas, and workflow rules: nested decisions, routes that meet again, parallel
  steps, and NOAH 1 workflows.
- **`noah-store`:**
  - migrations;
  - upgrading an older database, with the automatic backup it makes;
  - the run, task, attempt and event store;
  - workflows and chats;
  - backup, inspect, restore and export;
  - importing NOAH 1 data (with a fixture, and optionally a copy of real data, see below).
- **`noah-gitops`:** snapshots, changes, restore, filters and hooks turned off, scopes, and
  worktrees (made outside the project, applied back, removed, also when already gone).
  Also: folders with several repositories (joined snapshots, worktrees, undo), the project list, commits
  in the user's name and what they refuse, and bringing two copies of a project up to date: new,
  changed, deleted and uncommitted files, merges, clashes, branches that went apart, damaged or
  hostile data, and undo.
- **`noah-peers`:** messages (too long, cut off, nonsense), and two PCs on this computer, connected by a
  stand-in for Cast, that ask each other, lose the right to, and fetch a project.
- **`noah-providers`:**
  - each adapter's arguments and stream parser;
  - the environment allowlist (keys removed);
  - discovery;
  - accounts;
  - the runner against the fake CLI: arguments passed literally, stdin, the last lines read even when
    AI Workspace was held up as the CLI exited, idle and total limits,
    output caps, whole process tree stopped.
- **`noah-engine`** (`tests/engine.rs`, scripted CLI that edits files):
  - routing by group;
  - disabled agents;
  - sign-off;
  - out-of-scope changes put back;
  - attempt limits and retry;
  - pause now and resume;
  - reviewer findings;
  - undo, during which the run cannot start again and a new run of the project waits;
  - crash recovery;
  - stop;
  - project setup: the chosen accounts plan and work, move to each other when one is out, and stop when
    none is left; projects and paths that may not change; going on until the whole is finished;
  - shared notes and Go reach the next agents, and a note goes when its file changes;
  - workflows: route taken and skipped, needs changes, review without decision, pause, recovery,
    a CLI error retried, earlier output left out;
  - tasks side by side: three at once in worktrees with the work reaching the project, group
    limits, one at a time when commands are allowed, work on files another task changed first
    tried again, slow Git for one task not holding up the others (a Git that takes three seconds),
    pause now stopping all of them, and worktrees cleared after a crash without
    touching the project folder.
- **App crate:** the whole pull between two PCs over the encrypted link, chat answer decoding, backup file names, restore keeping the replaced data, and which
  NOAH program "Open Chat" starts.
- **Window (`vitest`):** the three first steps, project setup, Go and the parts of a run, the pull button, tree, activity, live output, workflow editor and i18n models (including
  the Thai words for messages from Rust), and store selectors.
  These are pure functions; there is no DOM test library.

## End-to-end test (`scripts/e2e/main-flow.mjs`)

It drives the built `noah.exe` through its window over the Chrome DevTools Protocol, with a fake
Claude Code. Everything lives in a temporary folder:
- `NOAH_DATA_DIR` holds AI Workspace's data;
- `NOAH_CLI_HOME` is a home folder whose `.local\bin\claude.exe` is the fake CLI;
- `WEBVIEW2_USER_DATA_FOLDER` holds the window's storage;
- `TEMP` and `TMP` hold AI Workspace's temporary files, such as each call's scratch folder (the crash
  step leaves one behind on purpose);
- PATH holds only Git and Windows;
- a small Git project is created for the run.

The fake CLI answers by what it is asked (the `cases` in its scenario file), in Claude Code's
stream-json format.

What it checks:

1. **Safety, before anything runs:** the only CLI in reach is the fake one in the temporary
   folder. At the end, the user's own `noah.sqlite` is unchanged.
2. **Orchestrator run:**
   - a new window shows the three first steps and points at the next one; a project without a run puts the box
     for the task in the middle, and an example fills it;
   - the first run asks about the project in three steps, with the signed-in account filled in; the answers are kept and
     later runs do not ask;
   - Go counts the finished tasks, and a note an agent left is in Shared notes;
   - what is not as usual for the next run stands under the box, and its X makes it so again;
   - the tree updates live through planning, working, review and done;
   - the files are written;
   - the project's menu names its pages, and picking a task in the tree, the list, Tasks or the finder opens
     its details beside the page; Escape and the X close them;
   - Overview says what waits for the user;
   - the details show what to do, the points the reviewer let through, the result and the history;
   - Undo run leaves `git status` clean.
3. **Workflow drawn in the editor:**
   - its steps are changed beside the drawing, it gets a name, and leaving it unsaved asks first;
   - the review answers "needs changes" and the fix route runs;
   - Details shows the verdict and findings;
   - Activity names steps, not ids.
4. **Ask:** the answer streams in, and the suggested task lands in the box for the next one.
   "Open Chat" starts the Chat program, a stand-in in the temporary folder. The three CLIs can be
   picked, and each keeps its model.
   **Usage:** AI accounts shows Claude Code's percentages without a click.
   **Updates:** Settings shows the version, and turning automatic updates off is kept.
5. **Pause now:** the half-done change is undone and the task waits; Resume finishes it.
   **Side by side:** two independent tasks work at the same time, their work stays out of the
   project until it is checked, both files arrive, and no worktree is left.
   **Failing tasks:** in one run a check finds no file, a change lands outside the allowed paths, the
   CLI exits with an error, a review keeps refusing, and one task needs a failed one. The Tasks page and
   the details name each reason, in English and in Thai; only the good task's file stays; Retry finishes
   the rest without running the good task again.
   **Steps:** the Tasks page lists what an agent did in order: its words, a file read (with its number of
   lines, never its contents), a file written with the change, and a command with what it was for,
   IN and OUT.
   **Following the Orchestrator:** an agent set to it hides its own model, says so on its card, and
   stops when a CLI is picked again.
   **Commands nobody can run:** with the option on and no agent with the tool, the box for the task warns;
   a task that needs a command stops with no attempt used; its button leads to the agents and keeps
   the typed request; once one agent has the tool, the warning goes and Retry gives it the task.
6. **Crash:** `noah.exe` is killed mid-task. On the next start the run waits as Paused, the
   change is undone and kept under `refs/noah/recovered/`, and Resume finishes it.
7. **Reopen:** runs, trees, chat and the workflow all come back.
   **AI accounts:** an account is added for the fake Claude Code with a login folder of its
   own, the normal login is chosen again, the added account is removed after the question and its
   folder is gone; a backup order is saved and kept. **Project memory** is saved and kept.
   **Git:** of several changed files only the ticked one is committed, in the name Git knows.
   **My PCs:** without a key nothing is connected or shared. The test never makes a key, so it opens no port.
8. **Backup, export and restore through Windows' own file dialogs**, filled in by
   `file-dialog.ps1`:
   - the export holds the runs and chat;
   - the restore asks first, says what the backup holds, brings back a deleted workflow, and keeps
     the replaced data in `backups/`.
9. **AI team:** agents and teams are made, changed beside the list, one by one and several at once, and taken
   away after a question; a role of the user's own is kept; a list imported from a CSV file asks first.
   **Projects:** taking one off the list can be undone, and the Recycle Bin asks first (it gets one folder this
   test made).
10. **Any window:** no page is wider than its window at a display scale of 125%, from 700 to 1280 px, and what the
    keyboard reaches in a low window is not under the buttons that stay.
11. No errors in the window's console, and no `noah-call-*` folder added to the user's Temp.

Run it after `pnpm tauri build --no-bundle` (or a full build). It takes about five minutes and opens a window;
leave the keyboard and mouse alone meanwhile, or run it on a desktop of its own. `NOAH_E2E_KEEP=1` keeps the
temporary folder and screenshots. `NOAH_E2E_APP=<path to noah.exe>` runs the test (and
`shots.mjs`) against another build, for example one made with `CARGO_TARGET_DIR` while an open
AI Workspace window holds `target/release/noah.exe`.

## Two PCs (`scripts/e2e/two-pcs.mjs`)

Two windows of the built app stand in for two PCs, each with its own data folder and name. A stand-in for
Cast (`cargo build -p noah-peers --example two_casts`) connects them inside this PC, so nothing reaches the
network. No CLI runs. It checks that:
- the page says that Cast is needed, and nothing is shared until it is switched on;
- a project with two repositories is copied with its history, its uncommitted change and its memory, and
  without ignored files;
- one press brings the other PC's work over, undo takes files and branch back, and it can be pulled again;
- changes of both PCs in one file are put together, and the same line asks first and changes nothing until
  then;
- switching a project off, or taking the right back in Cast, cuts the other PC off, and the page says why.

The real Cast, a network and a VPN need two PCs and are checked by hand.

## Screenshots for a design check (`scripts/e2e/shots.mjs`)

Not a test. After `NOAH_E2E_KEEP=1 pnpm e2e`, run
`node scripts/e2e/shots.mjs <kept folder> [en|th]`: it opens the built app on that folder's data,
with only the fake CLI and Git in reach as in the end-to-end test, and saves every page in light
and dark at five widths from 420 to 1920 px to the folder's `review` subfolder. It also names controls without a
name, words that are cut off, pages wider than their window and, in Thai, words left in Latin letters. Its head
says how to take fewer. Delete the folder after.

`node scripts/cdp-screens.mjs <folder> [port]` does the same for a window that `pnpm tauri dev` has open.

## Installer test (`scripts/e2e/installer.mjs`)

1. Stops if AI Workspace is already installed.
2. Installs the built `AI Workspace_<version>_x64-setup.exe` silently into a temporary folder, without
   shortcuts.
3. Checks that `LICENSE.txt` and `THIRD_PARTY_NOTICES.txt` were installed.
4. Opens the installed AI Workspace on temporary data and checks the version, data folder, database and
   pages.
5. Uninstalls it without `/DELETEAPPDATA`, which would delete `%APPDATA%\app.noah.desktop`.
6. Removes the installer's remembered install folder from the registry, but only if this run
   created it.
7. Checks that the user's own data was not touched.

## Optional checks with real data or real CLIs

- `NOAH1_DATA_DIR=<folder> cargo test -p noah-store --test legacy_import` imports a **copy** of a
  real NOAH 1 data folder and compares row counts.
- `cargo run -p noah-providers --example live_check` reads install, sign-in, usage and models of
  the real CLIs without model calls. Add `-- --invoke` for two small edit calls per CLI. **This
  uses quota**: run it only with the account owner's agreement.

## Not covered

- Real Codex and Antigravity task work through AI Workspace 2 (see [PROVIDERS.md](PROVIDERS.md)).
- Signing in to an added account (it opens the CLI's own sign-in window), and moving work to a
  backup CLI with real CLIs. The engine tests cover the move with the fake caller.
- Two real PCs: the firewall question, a slow or lost network, and a VPN. The tests connect two copies on
  one computer.
- Dragging steps in the workflow editor. The tests select steps and move them with the keyboard.
- The system folder picker. The test adds the project through AI Workspace's command.
- Updating an installed AI Workspace to a newer release from its own window. NOAH's other programs use
  the same shared code.
- macOS and Linux.
