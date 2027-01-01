# AI Workspace

AI Workspace is a desktop app for Windows that turns one request into finished work in your project. It
coordinates the official AI CLIs you are already signed in to: Claude Code, Codex and Antigravity.
- A Main Orchestrator splits the request into tasks.
- Rules for Easy, Medium and Hard work decide how each task is checked.
- Specialist agents edit your project directly.
- Every step shows live in an Agent Tree.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/pictures/workspace-dark.png">
  <img src="docs/pictures/workspace-light.png" alt="A project in AI Workspace: its menu on the left, the run as a tree of teams, agents and tasks, and the details of one task on the right" width="860">
</picture>

When something goes wrong, the project's overview says what, why and what to do about it:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/pictures/overview-dark.png">
  <img src="docs/pictures/overview-light.png" alt="The Overview page: a task the reviewer did not accept, with the reason and a Try again button, how far the work is, and the latest runs" width="860">
</picture>

What the AI CLIs on this computer used, by day, model and folder:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/pictures/tokens-dark.png">
  <img src="docs/pictures/tokens-light.png" alt="The Usage page: the limits of two accounts, four figures, and a column for each day of a month, coloured by CLI" width="860">
</picture>

Terminals and programs open in the project's folder, and the ones that are still open stay in sight:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/pictures/programs-dark.png">
  <img src="docs/pictures/programs-light.png" alt="The Programs page: terminals and programs to open on the left, those that are open on the right, each with what its window says and since when" width="860">
</picture>

## Start in three steps

1. **Connect an AI account.** Use the Claude, ChatGPT or Google account you already have.
2. **Choose the project's folder.** An empty one is fine too.
3. **Say what you want**, as you would tell a person, and watch the work happen.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/pictures/start-dark.png">
  <img src="docs/pictures/start-light.png" alt="The first screen: a statue with a hard hat beside three numbered steps, the first one next" width="860">
</picture>

AI Workspace is an Extension of [NOAH](https://github.com/thanakorn-official/NOAH), which installs it,
keeps it up to date and connects your AI providers. It also works on its own.

## What it does

- **Projects:**
  - type a request and watch the run as a live tree: Orchestrator → team → agent → task,
    or as a list. The line under the run's name says whether it is planning, doing or checking,
    what is done, what is being worked on and what comes next;
  - the first run asks, in three short steps that are filled in already, what the project is and when it is
    finished, which account manages the work and which ones help, and which parts may change. It can ask
    once or before every run, and keep going until the managing account finds nothing missing;
  - who plans, which teams work and whether agents may run commands wait behind **Options**. What is not as
    usual stands under the box, with an X that makes it so again;
  - click any box and its details open beside the tree: what has to be done, which points a reviewer has let
    through, the result, live text, files and history;
  - **Overview** lists what went wrong, what to do about it and the button that does it. The project's menu
    counts them on every page;
  - **Programs** opens Windows Terminal, PowerShell, Command Prompt, Git Bash, VS Code, File Explorer and others found
    on the PC in the project's folder, and any program you tick from the Start menu. It lists what is still open, takes
    you to its window or asks it to close;
  - Ctrl+K goes to any page, task, run, project or agent by a few letters of its name;
  - pause, pause now, resume, stop, retry failed tasks, and undo the whole run;
  - **Files and Git:** a folder can hold several projects, each with a Git of its own. See what each one
    changed and commit the files you choose;
  - **Knowledge:** the notes the agents leave for each other, so that they do not each read the whole
    project, and your own project memory.
- **My PCs:** your PCs work on the same projects. One button brings a project up to date with another
  PC, uncommitted files included, and can be undone.
  [Cast](https://github.com/thanakorn-official/Cast) 0.11 or newer connects the PCs, directly and
  encrypted, and is where you choose what each one may do.
- **Ask:** ask one CLI about the project without starting a run, beside any page of it, and use a suggested
  task as the next one. Questions about anything else belong in
  [Chat](https://github.com/thanakorn-official/Chat), one click away.
- **AI team:**
  - **Agents:** the instructions, CLI, model, effort, tools and allowed paths of each, for one or for many at
    once;
  - **Teams:** which agents work together, on levels you name;
  - **Workflows:** draw your own run as steps, with review steps and decisions.
- **AI accounts:** whether each CLI is installed and signed in, its accounts, how much of its limits is
  used, its models, and which CLI takes over when one cannot be used.
- **Usage:** how much of each account's limits is used, and how many tokens the AI CLIs on this computer
  used, by day, model and folder, whether they were started here or in a terminal. The work done here is
  also split by project, run, agent and task, and each project has a Usage page of its own. It reads the logs that Claude Code, Codex, Antigravity, Gemini CLI
  and Copilot CLI keep, only on this computer, and takes numbers, model names and folders from them.
  Tasks and answers in this app say what they used too.
- **Settings:**
  - the look (as Windows, light, dark) and the language (English, Thai);
  - updates: on their own, or when you say so;
  - your data: backups, restore, JSON export and the NOAH 1 import;
  - the licence, and the software of others inside.

The window works from 400 px wide up to a large screen, with the keyboard alone, at 200% zoom, in the contrast
themes of Windows and with its animations turned off.

## How your project stays safe

Agents edit files directly, and Git is the way back:
- every run starts with a checkpoint, and **Undo run** returns every file to it;
- each attempt starts from a snapshot;
- changes outside a task's allowed paths are put back;
- failed or paused attempts are undone.

A run does not touch your branch, index or stash. Commits are made only when you press Commit, or
come along when you pull from another of your PCs. Nothing is ever pushed. Agents can run commands only
if you turn that on for a run. Details are in [docs/SECURITY.md](docs/SECURITY.md).

AI Workspace has no account, no server and no telemetry, and needs no API keys. Usage counts against
your own CLI plans.

## Requirements

- Windows 11, 64-bit (Windows 10 should work but has not been tested), with the WebView2
  runtime (the installer gets it if it is missing).
- [Git for Windows](https://git-scm.com/download/win) on PATH.
- At least one of Claude Code, Codex or Antigravity, installed and signed in from a terminal.

## Install

Install it from NOAH, or run `AI-Workspace_<version>_x64-setup.exe` from the
[Releases page](https://github.com/thanakorn-official/AI-Workspace/releases/latest). It installs for the current user without administrator
rights. The installer is not code-signed yet, so Windows SmartScreen may warn about it.

Your data is kept in `%APPDATA%\app.noah.desktop`. On first start, AI Workspace imports NOAH 1.x history
from copies of `%APPDATA%\@noah\desktop`; the original files are not changed.

## Build from source

Needs Node.js 24+, pnpm 10, and Rust 1.92+ with the MSVC toolchain.

```powershell
pnpm install
pnpm tauri dev            # run with live reload
pnpm tauri build          # writes src-tauri\target\release\bundle\nsis\AI Workspace_<version>_x64-setup.exe
```

Checks and tests are listed in [docs/TESTING.md](docs/TESTING.md). None of them use a real CLI
account.

## Project map

```text
src/                         the window: React, one store, typed calls to Rust, en/th strings
src/bindings/                TypeScript types generated from Rust (do not edit)
src-tauri/src/               the app: commands, dialogs, chat, backups
src-tauri/crates/noah-core   agents, groups, routing, plans, results, statuses, workflows
src-tauri/crates/noah-store  SQLite, migrations, backups, export, NOAH 1 import
src-tauri/crates/noah-gitops checkpoints, snapshots, changes, restore, path scopes, commits, merging PCs
src-tauri/crates/noah-peers  the user's PCs: finding each other, encrypted questions and answers
src-tauri/crates/noah-providers  CLI runner, Claude Code / Codex / Antigravity adapters, fake CLI
src-tauri/crates/noah-engine the task engine
src-tauri/crates/noah-tokens the tokens in the logs of the CLIs
scripts/e2e/                 end-to-end and installer tests
```

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Security](docs/SECURITY.md)
- [Threat model](docs/THREAT_MODEL.md)
- [Providers](docs/PROVIDERS.md)
- [Testing](docs/TESTING.md)
- [Release](docs/RELEASE.md)
- [Contributor instructions](AGENTS.md)

## Current limits

- Tasks running side by side work in Git worktrees, which lack ignored files such as installed
  packages; runs that let agents run commands therefore work one task at a time.
- Pulling between PCs has been tested with two copies of a project on one computer, not yet between two
  real PCs. Two PCs that changed the same lines have to choose one version for each pull; there is no
  editor for merging by hand.
- Multiple accounts per CLI and the backup order across CLIs are on the AI accounts page, but signing
  in to an added account and moving work to a backup CLI have only been tested with the fake CLI,
  not with real accounts.
- Whole runs have been tried with a real Claude Code account. Codex and Antigravity runs have only been
  tested with the fake CLI.
- No operating-system sandbox around the CLIs. The history database is not encrypted. The
  installer has no Windows publisher certificate.
- Windows only.

## Author

© 2026 Thanakorn Ruenayu ([@thanakorn-official](https://github.com/thanakorn-official)). The code is under
the [MIT licence](LICENSE): you may use it, and have to keep the names in it. AI Workspace began as a
rewrite of Yoke, whose notice is kept there.
