# Architecture

AI Workspace 2 is a desktop app that coordinates the official AI CLIs the user is signed in to (Claude
Code, Codex and Antigravity). It plans a request into tasks, has the right agent do each one in
the user's project, checks the result, and keeps every run in a local database. It has no server
and no AI Workspace account, and agents use no API keys.

## Runtime

```text
Window: React 19 + TypeScript (src/)
  │  Tauri commands (typed by src/bindings) and events: noah://engine, noah://run-error, noah://chat, noah://pcs
App crate: src-tauri/src (commands, dialogs, app state)
  ├─ noah-engine     runs: planning, routing, checks, review, retries, pause, undo, recovery
  │    ├─ noah-providers  starts the CLIs: runner, adapters, prompts, discovery, accounts
  │    ├─ noah-gitops     checkpoints, snapshots, changes, restore, path scopes, commits, merging PCs
  │    └─ noah-store      SQLite: runs, tasks, events, agents, workflows, chats, settings, backups
  ├─ noah-peers      the user's other PCs, by way of Cast: questions, answers and files
  └─ noah-core       shared types and rules: agents, groups, routing, plans, results, statuses, workflows
```

- The window only draws. It holds no secrets and starts no programs. It calls AI Workspace's own
  commands and receives live events.
- `noah-core` and the crates below the app crate know nothing about Tauri, so they are tested on
  their own.
- Types that cross into the window are exported to TypeScript with `ts-rs`, so the two sides
  cannot drift apart.

## Agents and groups

- **Main Orchestrator.** One planning call per run. It splits the request into tasks, each with a
  complexity (easy, medium, hard), a specialty, allowed paths, acceptance criteria and checks AI Workspace
  can run itself. For hard work it also signs off on the result.
- **Group rules** (`GroupPolicy`, code, not an extra model call).

  | Group | Attempts per task | Reviewer | Orchestrator sign-off |
  |---|---|---|---|
  | Easy | 2 | no | no |
  | Medium | 3 | yes | no |
  | Hard | 4 | yes | yes |

- **Specialist agents.** Rows in the `agents` table: 15 built in (Easy 4, Medium 5, Hard 6), and
  the user can add, edit, disable or delete them. Each has:
  - group and specialty;
  - instructions;
  - CLI, model and effort, or `followOrchestrator` to use whatever the Orchestrator has when the
    call is made (its own choice is kept for later);
  - tools (`read`, `edit`, `shell`);
  - allowed paths, time limit, attempts and output kind.

  Routing (`noah-core::routing`) picks an enabled agent by group and specialty, falling back to
  nearby groups. A new agent needs no engine change. A task marked `needsCommands` goes to an
  agent that edits files and has the `shell` tool, in its team first, then anywhere in the run.
- Agents never talk to each other directly. Everything goes through the engine as validated data.

## A run

1. **Checkpoint.** The engine snapshots the whole project folder (committed, uncommitted and new
   files, minus what `.gitignore` excludes) as a Git commit object, kept under
   `refs/noah/checkpoints/<run>`. The user's branch, index and stash are not touched. A folder
   that is not in a Git repository gets `git init` first.
   A folder that holds several projects, each with a Git of its own, gets no Git around them: see
   [Several projects in one folder](#several-projects-in-one-folder).
2. **Plan.** The Orchestrator answers with a plan in a fixed JSON schema. The plan is parsed and
   validated: unique ids, known dependencies, no cycles, safe paths, known specialties. It is told
   which specialists can run commands in this run, and marks with `needsCommands` the tasks that
   cannot be finished without one. When nobody may run commands, such a task fails before its first
   attempt, with what to turn on. The plan gives separate parts to different specialists, with paths
   that do not overlap, so they can work at the same time; it is told how many can. The Orchestrator and the reviewers are also told that agents do
   not commit, so a missing commit is never asked for.
3. **Tasks.** They start in dependency order, in priority order, as many at once as each group's
   concurrency allows (Easy 4, Medium 4, Hard 2 by default). For each attempt:
   1. snapshot the project;
   2. the agent's CLI edits files directly, in the project folder or in the attempt's worktree
      (see below);
   3. list what changed since the snapshot;
   4. put back changes outside the task's allowed paths or the agent's own path permissions, and
      tell the next attempt why;
   5. run the task's checks: `file_exists`, `file_contains`, `git_diff_nonempty`
      (`noah-engine/src/verify.rs`);
   6. reviewer verdict, if the group requires it;
   7. Orchestrator sign-off, if the group requires it.

   A failed attempt is undone before the next one. When attempts run out, the task fails and the
   tasks that need it are cancelled. **Retry** reruns only the failed tasks.

   **Side by side.** When more than one task works at a time, each attempt gets its own Git
   worktree, checked out from the snapshot into AI Workspace's data folder (`worktrees/`), never inside
   the project. The scope check, the task's checks and the reviewers all run on the worktree. Accepted
   work is then copied into the project folder (`Repo::apply`), unless the project folder changed
   one of the same files since the attempt started; then nothing is copied and the attempt is
   tried again on the new version. A worktree is removed when its attempt ends. A task that is the
   only one able to run works in the project folder itself, and nothing else starts until it
   ends. In a run that lets agents run commands, a task marked `needsCommands` waits until nothing
   else works and then has the project folder to itself, because a worktree has no ignored files
   (installed packages, local settings). The other tasks work side by side as usual, and get no
   commands while they are in a worktree.

   The tasks of a run share one async task, so nothing in it may block: Git and the task's checks
   run on threads of their own (`Folder::git`), and a slow Git call for one task does not hold up
   another's CLI. Git work on the same folder takes turns. Looking for clashes and copying work into
   the project is one turn, so no task sees another's half-copied work. A task that needs others
   starts once their worktrees are cleared.
   **The check of the whole.** With "Keep going until it is finished" on in the project setup, the
   Orchestrator reviews the finished work against the request and the user's "finished when". What it
   finds missing is planned and done as new tasks, at most twice in one start of a run. If something is
   still missing after that, the run ends as Failed and says what. A check that could not be made does
   not undo finished work: the run completes and says so.
4. **Undo run** restores every file to the checkpoint. The state just before the undo is kept in
   Git, so the undo itself can be reversed. The window stays usable meanwhile. The run cannot be
   started, retried or undone again until the undo is done, and another run of the same project
   waits for it.

### Project setup

Asked before the first run, or before every run, and changed any time with "Project setup". Stored per
project as the setting `project_setup.<folder>` (`noah-core::setup`):
- what the project is and when the work is finished, given to the Orchestrator and the agents;
- which projects in the folder may change, and paths nobody may change. The engine puts back changes
  there like any other change outside a task's scope;
- the account that manages the work (plans, signs off, checks the whole) with its model, and the
  accounts that do the tasks. Tasks are spread over those accounts. When one cannot be used, the work
  moves to another chosen account and never to one that was not chosen; the backup order only says
  which of them comes first, and with which model;
- whether to go on until finished, and whether to ask again before the next run.

A run keeps its own copy of the goal and scope (`runs.<id>.setup`). The accounts are read again on
Resume and Retry, so a run that ran out of quota can go on with another one.

### Shared notes and Go

- **Shared notes** (`shared_notes`, per project). The plan and every finished task may carry short notes
  on what the agent learned, each with the files it is about. Later calls get the ones that fit their
  task, about 6,000 characters at most, and are told to read files only for what the notes do not say.
  A note is dropped as soon as one of its files changes, by content hash; the newest 80 are kept. The
  user can read and delete them in Knowledge → Shared notes.
- **Go** is where the run stands: tasks done, being worked on and next. Every task call gets it, so an
  agent knows what others are doing, and the window shows it under the run's name.

State changes follow the state machine in `noah-core::status`. A task has one open attempt at a
time: the engine claims each attempt in `task_attempts`, keyed by run, task and attempt number, so
the same work never runs twice at once.

### Pause, stop and recovery

- **Pause** stops after the current task.
- **Pause now** cancels every CLI call of the run. Each attempt's changes are undone and the
  attempt is given back, so **Resume** runs the task again from a clean state.
- **Stop** cancels the rest of the run and keeps finished work.
- **After a crash:** if AI Workspace closes during a run, the next start finds the run still marked
  working and recovers it:
  1. what was in the project is kept under `refs/noah/recovered/<run>`;
  2. the interrupted attempt is undone: in the project folder from its snapshot, or, for an attempt
     that worked in a worktree, by removing the worktree (the project folder never had its
     changes);
  3. the run waits as Paused for the user to resume it.

  Each CLI runs inside a Windows Job Object that is killed when AI Workspace's handle closes, so no CLI
  keeps working after AI Workspace is gone.

## Several projects in one folder

A folder may hold several Git repositories (`noah-gitops::several`). Each one is snapshotted into its
own object store and the parts are joined into one tree in a bare repository of AI Workspace's own,
`<data>/snapshots/<folder>.git`. Checkpoints, scope checks, worktrees and Undo then work on the folder
as a whole. No `git init` is made in such a folder, and the user's repositories get nothing but objects
and `refs/noah/`. A repository in Git's SHA-256 format cannot be joined.

**Files and Git** (`noah-gitops::projects`) lists the projects in the folder, what each changed since
its newest commit, and commits the files the user ticks, in the name and with the line endings of the
user's own Git settings. It does not push, run hooks or sign. It refuses while a run works, during an
unfinished merge or rebase, with no branch checked out, or when the files use a filter such as LFS.

## Several PCs

The user's PCs work on one project together (`noah-peers`, `noah-gitops::exchange`, `pcs.rs`).
[Cast](https://github.com/thanakorn-official/Cast) connects them; AI Workspace holds no key and opens no
port to the network.

- **By way of Cast.** `castnoah-share::door` tells AI Workspace which PCs are there and what they let each
  other do, and gives it a connection to AI Workspace on one of them. Cast on both sides checks the right
  *projects* first and encrypts everything in between. Cast can be opened and closed at any time; without
  it the page says what to do. In tests the folder is `<NOAH_DATA_DIR>\CastNoah`, never the user's own.
- **Pull only.** A PC answers three questions about projects its user shares: which ones, how one stands,
  and its files. It never writes because of a question. The PC whose files change is the one where the
  user pressed the button.
- **What is handed out** is a commit of the working files, uncommitted and new ones included and ignored
  ones left out, that follows on from the state handed out or taken over before (`refs/noah/shared`).
  Git can then tell what each PC changed since they last agreed.
- **Taking over** merges file by file, and text line by line. When both PCs changed the same lines,
  nothing at all is written until the user picks whose version those files get. The branch goes forward
  only when both PCs are on the same branch and it needs no merge; otherwise the files come and the
  window says that the histories went apart. A pull can be undone, files and branch.
- **What comes along:** project memory (both versions when both changed), shared notes, and the project
  setup as a suggestion, without its accounts.
- A run cannot start while a pull works, nor a pull while a run works on either PC. The window shows
  what the agents on the other PC are doing. It does not send tasks to another PC.

## Workflows

A workflow is a graph the user draws in Agents → Workflows. It has:
- one Start and at least one End;
- Agent steps, each in Implement or Review mode, with its own CLI, model and instruction;
- Decision steps.

`noah-core::workflow::validate` rejects broken graphs with a reason for each problem:
- loops;
- unreachable steps;
- dead ends;
- Decisions that do not follow exactly one Review step;
- routes that meet again.

A workflow run skips the Orchestrator: each Agent step becomes a task run by its own agent
(`wf-<step id>`). Its dependencies are the nearest Agent steps before it. A Review step followed
by a Decision picks a route, and the steps only on the other route are Skipped. A Review step
without a Decision that answers FAIL fails its task. The run keeps its own copy of the workflow,
so later edits do not change past runs. Workflows saved by NOAH 1 load unchanged. The steps never
get the `shell` tool, so "Let agents run commands" changes nothing for them; the window says so.

## Instant Chat

A page, and a panel beside the pages of a project ("Ask the AI"), that ask one CLI a question about it. It uses the
read-only chat call kind, starts no task and changes no file. The project folder is shared with the
CLI only when the user ticks the box; otherwise the CLI works in an empty folder. The answer streams
in as it is written. It may include a suggested task, which the user can use as the next one.
Messages are stored per project (the last 200), and the next CLI asked gets the last 6, failed
answers left out.

Questions that belong to no project are for NOAH's Chat program, which uses every AI connected in
NOAH. "Open Chat" and "Open NOAH" start the installed program (`programs.rs`), or open NOAH's download
page. Versions before 2.0 had such a chat here, with API keys of its own. Its messages are still in
the database and the JSON export.

## Updates and a second start

`updates.rs` uses `noah-kit`, which every NOAH program shares: it reads this repository's
`latest.json` at start and every six hours, downloads a newer installer, checks its signature, and
installs it when the window is closed. Settings → Updates turns that off or installs at once, which is
refused while a run or chat answer is working. NOAH can update AI Workspace too.

Starting AI Workspace while it is open shows the open window. Two at once on the same data would take
each other's runs for cut-off ones.

## Storage

- One SQLite file, `noah.sqlite`, in `%APPDATA%\app.noah.desktop`. It uses WAL mode, foreign keys
  and ordered migrations that only add. Every engine event is stored in order, so the Activity
  panel and run history come back after a restart.
- **Backups:**
  - Settings → Data saves a consistent copy (`VACUUM INTO`) where the user chooses;
  - AI Workspace saves one on its own in `backups/` before it migrates the database;
  - restoring checks the file first (SQLite integrity check, made by AI Workspace 2, not newer than this
    version), saves the current data to `backups/`, then replaces it;
  - backups and restores are refused while a run or chat answer is working.
- **Export:** writes every table as readable JSON. It cannot be restored; it is for other
  programs.
- **Import:** NOAH 1.x data (`%APPDATA%\@noah\desktop`) is imported once on first start, from
  copies, and can be imported again from Settings. The original files are never changed.

## Time limits

Each agent has a time limit (default 2 hours). A CLI that prints nothing for 15 minutes (or its
whole limit, if shorter) is stopped as stuck. Instant Chat calls stop after 10 minutes. A stopped
call counts as a failed attempt.

## Accounts and the backup order

- **Accounts.** The AI accounts page lists each CLI's accounts. The first is the user's normal login.
  Each added account is a folder under `<data>/accounts/<cli>/<id>`. AI Workspace points the CLI at the
  active one through the CLI's own variable: `CLAUDE_CONFIG_DIR` for Claude Code, `CODEX_HOME`
  for Codex, and the profile folders plus file token storage for Antigravity. The engine, Instant
  Chat and Settings share one map of active folders (`AccountHomes`). Accounts cannot be changed
  while a run or chat answer is working. "Sign in" opens the CLI's own sign-in command (`claude
  auth login`, `codex login`, `agy login`) in a console window of its own; AI Workspace does not see what
  is typed there. A newly signed-in account takes the name its CLI reports.
- **Backup order.** A list of CLIs, each with a model or `auto`, saved as the setting
  `backup_order`. When a call fails because its CLI is not installed, not signed in, out of quota
  or lacks the model, the engine moves the work to the next CLI in the list that has not been
  tried for it, with effort left to the CLI:
  - planning, review and sign-off calls are simply made again on the backup CLI;
  - an editing attempt is first undone (in the project folder) or dropped (in a worktree), handed
    back without counting as an attempt, and the task starts again on the backup CLI;
  - every move is an `agent.switched` event in the run's history;
  - other errors, such as a CLI that fails or answers in the wrong format, do not move work.
  Instant Chat moves the same way, and the answer records which CLI wrote it.
- **Accounts chosen for a project** come first: see [Project setup](#project-setup).

## Project memory

Knowledge → Memory holds notes for the project (up to 20,000 characters), stored in the
`project_memory` table; NOAH 1's memory is imported there. A run reads them when it starts, and
every call of an agent with "Use project memory" on gets them as `projectMemory` in its data,
which the prompt labels untrusted like the rest of the project.

## The window

The shell, the pages, the buttons, fields, dialogs and lists, their measures and their colours come from
[`@noah/ui`](https://github.com/thanakorn-official/NOAH/tree/main/packages/ui), which every NOAH program shares.
`src/styles` holds only what AI Workspace alone has: the tree, the run, the tasks, the charts and the drawing of a
workflow. `App.tsx` puts the menu and the page together, `menu.ts` says what is in the menu, and `found.tsx` what
Ctrl+K finds.

One thing at most stands beside a page (`Side`): the details of what is picked, the settings of an agent or a team,
or the conversation. It takes room from the page in a wide window, lies over it in a narrower one and covers it on a
phone. Leaving something that is not saved asks first (`useUnsaved.tsx`).

An open project has a menu of its own (`ProjectHead.tsx` and `menu.ts`) in place of the main one. `state/store.ts`
holds which page is open (`view`), which side of a two-sided page (`sides`) and what is picked (`picked`, a node id
of the tree); `Workspace.tsx` draws the page from them, with the details of what is picked beside it.

- **What waits for the user** comes from `fix-model.ts`, from the stored tasks and events only. Overview, the count
  beside it in the menu and a task's details all show the same list. A task that failed only because another one
  did is left out.
- **Points ticked by a reviewer:** a finished task keeps the reviewer's `criteria` beside its summary
  (`noah-engine/src/lib.rs`), and `task-model.ts` matches them to the task's own list. A point nobody checked is
  shown as open, never as met.
- **Usage by work** (`noah-store/src/work.rs`, command `work_usage`) adds up the token events of runs and chats kept
  in the database. It is apart from the Usage page's numbers for every CLI, which come from the CLIs' own logs.

## Terminals and programs

The project page "Programs" opens terminals and programs in the project's folder and shows which are still open
(`src-tauri/src/tools.rs`, `src/workspace/Programs.tsx`).

- **What is open is told by windows, not processes.** VS Code, Windows Terminal and Explorer hand over to a copy that
  runs already, and the process that was started ends at once. So the windows there are (`noah_kit::windows_open`) are
  noted before the start, and the first new one of the right program belongs to the press. When none comes within
  three seconds and a window of that program is in front, it is that one: the folder was open in it.
- A program of the Start menu is known by the name Windows gives its windows, or else by being the first new window of a
  process that had none.
- `settle` holds these rules and has no clock or Windows in it, so the tests give it both. A thread looks every
  1.5 seconds, only while something is open, and sends `noah://tools` when the list changed.
- What is open is kept as the setting `tools.open`. The next start takes up each window that still is the same one.

## Not built yet

- Messages from Rust that the window does not know yet are shown in English
  (`src/i18n/rust-text.ts` lists the known ones).
- macOS and Linux builds.
