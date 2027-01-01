# Security

How AI Workspace 2 protects the user's project, data and accounts, and where it does not. The threats are
listed in [THREAT_MODEL.md](THREAT_MODEL.md).

## The model in one paragraph

AI Workspace starts the official CLI the user is signed in to and lets it **edit files in the project
folder directly**. AI Workspace does not prevent a bad edit; it makes every edit visible and reversible
through Git. It snapshots the project before each run and each attempt, reads what changed from
Git, puts back anything outside the task's allowed paths, undoes failed attempts, and offers
"Undo run". This replaces NOAH 1's model, in which agents proposed changes and AI Workspace applied them
after hash checks. The product owner chose the change.

## Window

- The window is a WebView2 page with a strict Content Security Policy: only AI Workspace's own scripts,
  no remote content, and connections only to Tauri's IPC.
- It gets Tauri's core basics and AI Workspace's own commands (`src-tauri/capabilities/default.json`).
  There is no file system, shell, HTTP or opener plugin.
- It holds no secrets and cannot start a program of its choice, only ask for one from a list (see
  [Terminals and programs](#terminals-and-programs)).
- Commands that take a project path accept only folders the user added (`known_project`), and
  never a drive root.
- Shift and click on a project on Home moves its whole folder to the Recycle Bin without asking.
  Only a folder on Home can be moved, never while a run or chat answer is working. A folder the
  Recycle Bin cannot take (some network or USB drives, or too large) stays where it is and AI Workspace
  shows an error; it is never deleted for good. "Show folder" opens a folder on Home in Explorer.
- It can ask Rust to open NOAH or its Chat, and nothing else: the two programs are looked for where
  their installers put them, and otherwise NOAH's download page, one fixed address, opens in the browser.
- The program itself connects to one place on the internet, GitHub, for updates of AI Workspace. It talks
  to the user's other PCs only after the user connected them in Cast and ticked a project (see [Other PCs](#other-pcs)).
- Files for backup, restore and export are chosen in the system's own dialogs, which run in Rust.
  The window cannot name a file to write or restore. A restore uses the file chosen in that dialog
  and inspected, after the user confirms.

## Terminals and programs

The page "Programs" of a project opens terminals and programs for the user (`src-tauri/src/tools.rs`).

- Only a press of the user opens one. Nothing an agent, a CLI, a file of the project or another PC says can.
- The window names a tool by an id from the list Rust gave it, never a file, a command or arguments. The list holds the
  programs written down in `tools.rs`, looked for where their installers put them, and those the user ticked. Those
  can only come from the Start menu as Windows lists it.
- A known program starts from its absolute path, without a shell, in a folder the user added (`known_project`) or with
  that folder as its one argument. It runs as the user, with the user's environment, like one from the Start menu:
  what is typed into a terminal there is not watched or held back by AI Workspace.
- AI Workspace reads the titles of the windows that came from a press, to show what is open. Titles are shown and not
  stored. Kept in the database are the tool, the project, the time, and the numbers Windows gave the window.
- "Close" asks the window as its own X does, so a program with unsaved work asks first. No process is ended.

## Starting a CLI

- **No shell.** The CLI starts from its absolute path with an argument list, never through a
  shell. The prompt goes through stdin.
- **Fixed environment:**
  - only an allowlist of variables is passed (`noah-providers/src/env.rs`): PATH, the user and
    system folders, language and terminal settings, and the CLI's own login-folder variable;
  - API keys, endpoint overrides such as `ANTHROPIC_BASE_URL`, and everything else are left out,
    so a CLI can only use the subscription login the user signed in to;
  - relative PATH entries are dropped, so a CLI cannot start a program from the project folder by
    accident.
- **Process tree.** On Windows each CLI runs in a Job Object with "kill on close". Stopping a call
  ends every process the CLI started, and if AI Workspace exits or crashes, Windows ends them too.
- **Limits:**
  - a total time limit per call;
  - an idle limit that stops a CLI printing nothing (15 minutes, or the total if shorter);
  - an output cap of 500 MB per call;
  - a cap on line length.
- **Untrusted output.** CLI output is parsed into fixed types. Plans, verdicts and chat answers
  must match a JSON schema. Session ids, model names and efforts are checked before they reach
  CLI arguments.

### What each call may do

| Call | Claude Code | Codex | Antigravity |
|---|---|---|---|
| Plan, review, sign-off, chat (read only) | `--restricted --safe-mode --permission-prompts none --permission-mode plan --tools Read,Glob,Grep` | `--ignore-user-config --sandbox read-only`, command tools, apps, browser, computer use and MCP off | deny `write_file`, `command`, `unsandboxed`, `mcp`, `read_url`, `execute_url` |
| Task work | `--permission-mode acceptEdits --tools Read,Glob,Grep,Edit,Write` | `--sandbox workspace-write`, `approval_policy="never"`, command tools off | `--mode accept-edits`, deny `command` and the always-denied tools |
| Task work with commands on | adds `Bash,PowerShell` | command tools on, network on inside the sandbox | allows `command`, adds `--sandbox` |

- `--restricted` keeps Claude Code's file tools inside the working folder and ignores user and
  project settings.
- `--safe-mode` turns off CLAUDE.md, hooks, plugins, MCP servers and custom agents.
- Codex runs with `--ignore-user-config`.
- Antigravity's deny rules win over its mode and the user's own rules.

The flags were checked against each CLI's `--help`. The versions are in
[PROVIDERS.md](PROVIDERS.md).

### Commands (opt-in)

Commands are off by default. "Let agents run commands" is chosen per run and stored with the run.
Even then, only agents that have the `shell` tool get commands, and only for task work. Planning,
review, sign-off and chat never do. AI Workspace never gives an agent the tool by itself: when a task needs
a command and no agent has the tool, the task stops and the user is told what to turn on.

Every command the CLI reports is saved in the run log: the command line, exit status and the last
4,000 characters of output.

The log also keeps each step an agent took, for the Tasks page: its words between steps, the files
it read, searched and changed, and up to 3,000 characters of each edit's change. What a read or a
search returned is never kept, only how many lines. An edit to a file whose name suggests secrets
(`.env`, keys, certificates, "password", "token" and the like) is logged without its text. Command
output and an agent's own words are kept as they are, so they can still hold a secret it printed.

**Claude Code has no operating-system sandbox in this mode.** Its commands run with the user's
permissions and can reach files outside the project; only the prompt asks it to stay inside.

## Git

- Git runs from PATH with an argument list. It ignores the user's global and system config, and
  hooks point at a folder that cannot exist (a path inside the Git program file), so no hook runs
  and no folder is made for it.
- Clean/smudge filters and merge drivers from the repository's config are turned off for AI Workspace's
  own calls, so a snapshot never runs a program.
- Snapshots are commit objects built with a temporary index and kept under `refs/noah/`. A run never
  changes the user's branch, index, stash or remotes, and nothing is ever pushed.
- Two things move the user's branch, both only when the user presses a button: **Commit** in Files and
  Git, with the chosen files, and a **pull from another PC**, which only goes forward and can be undone.
  For the commit's author and line endings, and for nothing else, the user's own Git settings are read.
- Snapshots include uncommitted and new files that `.gitignore` does not exclude. A secret file
  that is not ignored is copied into the local Git object store by the first snapshot.
- Path scopes are relative globs. Absolute paths, drive letters and `..` are refused.
- **Worktrees.** Tasks running side by side work in Git worktrees under AI Workspace's data folder
  (`worktrees/`). Git records them in the repository's `.git/worktrees` while they exist; AI Workspace
  removes each one when its attempt ends, and at the next start after a crash. A worktree holds
  the snapshot's files, so the same rule about secret files applies; ignored files are not in
  it. Agents with commands do not run side by side.
- **Changes outside a task's scope** (the task's allowed paths and the agent's own path
  permissions) are put back from the snapshot, and the attempt is told why. This check happens
  after the edit. Until it runs, the file was changed on disk, and a command can still have
  touched files outside the project.

## Other PCs

Cast connects the PCs. AI Workspace has no key and listens only inside this PC (`127.0.0.1`), where a
caller has to know a secret that Cast makes anew each time it starts and that Windows seals for this user.

- **What keeps others out** is Cast's key: every connection between PCs is encrypted and both sides prove
  that they have it (Noise, `NNpsk0_25519_ChaChaPoly_BLAKE2s`). Whoever has the key can read every shared
  project, so it is for the user's own PCs only.
- **Rights.** In Cast each PC says which of the others may use its projects. All PCs share one key, so this
  keeps mistakes out, not somebody who has the key and pretends to be another PC. Changing the key does.
- **Before 2.4** AI Workspace had a key of its own in `<data>\pcs.json`. That file is removed at the first
  start. If the connection was off then, no project stays shared.
- **Read only.** The other PC can ask which projects are shared, how one stands, and for its files. No
  question makes this PC write a file, start an agent or run a command.
- **Only ticked projects** are visible, and files that `.gitignore` excludes, such as `.env`, are never
  sent. A secret file that is *not* ignored is sent like any other.
- **What arrives is not trusted.** Git recomputes the checksum of every object, and nothing is
  taken over unless all of it arrived. Paths outside the project or inside `.git` are refused. Hooks and
  filters stay off. Nothing that arrives is run; an agent that reads it treats it like the rest of the
  project.
- **Limits.** Questions and answers are capped, at most 12 are answered at once, and a silent connection is
  closed.
- Taking a right back, or changing the key, takes effect at once. Copies the others already have stay theirs.

## Data

- **What is stored:** `%APPDATA%\app.noah.desktop\noah.sqlite` holds runs, tasks, the event log
  (including agent text and command output), agents, workflows, Instant Chat messages and
  settings.
  - It is not encrypted. It is protected by the Windows user profile.
  - AI Workspace stores no passwords, API keys or sign-in tokens. Each CLI keeps its own login in its own
    folder, and AI Workspace does not read those files.
  - An added account's login is kept by its CLI in `<data>\accounts\<cli>\<id>`, inside AI Workspace's
    data folder. AI Workspace creates and deletes that folder (after the user confirms) but never reads
    it. Backups and exports do not include it.
  - "Sign in" starts the CLI's own sign-in command in a console window. The user types there; the
    window and AI Workspace's logs never see it.
- **Backups and export:**
  - backups are full copies of the database;
  - the JSON export holds the same data in readable form, including project paths and history;
  - both are written only where the user chooses;
  - restoring a backup first checks it with SQLite's integrity check and refuses files that are
    not AI Workspace 2 backups or that come from a newer version. It saves the current data before
    replacing it.
- **NOAH 1 import:** reads copies of the old files and never changes the originals. CLI session
  ids from NOAH 1 are not imported. Saved account lists are kept as settings.
- **Instant Chat:** shares the project folder with the CLI only when the user ticks the box.
- **API keys of versions before 2.0:** those versions kept a Gemini key and the keys of added APIs in
  Windows Credential Manager. AI Workspace no longer reads them; delete the entries that start with
  "NOAH" and end in "API key" there.
- **Shared notes and project setup** are kept in the same database, unencrypted, and go to the CLIs of the
  agents they are for. Notes are written by agents, labelled untrusted, and can be deleted.
- **Project memory:** sent to the CLI of every agent set to use it, so it reaches that CLI's
  service like the rest of the prompt. The editor tells the user not to put passwords or keys in
  it.
- **Prompts:** project text, earlier output and review evidence are labelled untrusted data in
  every prompt.

## Test hooks

Three environment variables exist for the end-to-end tests and change nothing when unset:
- `NOAH_DATA_DIR` moves AI Workspace's data, NOAH 1 import source included, to another folder, and turns off
  the look for updates and the check for an open window;
- `NOAH_CLI_HOME` makes AI Workspace look for CLIs, and start them, with another home folder;
- `NOAH_PCS_AT` counts only together with `NOAH_DATA_DIR`, and only with a loopback address: My PCs then
  listens there, where nothing outside this PC reaches it, and does not search the network.

Anyone who can set environment variables for AI Workspace can already change PATH, so they add no new
power. Do not document them for end users.

## Known limits

- No operating-system sandbox around the CLIs. The scope check and Undo work after the fact.
- The history database and backups are not encrypted.
- The installer has no Windows publisher certificate. Updates are checked against NOAH's own signing
  key, and one that does not match is not installed.
- One key for all PCs: a lost PC means a new key on the others.
- No external security review has been done.
