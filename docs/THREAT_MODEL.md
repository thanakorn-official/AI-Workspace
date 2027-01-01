# Threat model

A working model of AI Workspace 2 as a local desktop app, not an independent audit. The controls are
described in [SECURITY.md](SECURITY.md).

## Assets

- The user's project files and Git history.
- The user's CLI subscriptions: logins held by each CLI, and usage quota.
- What is sent to a CLI: the request, project files the CLI reads, earlier agent output, diffs.
- The key of the user's PCs, and through it the projects they share.
- AI Workspace's local data: run history, event log with command output and the text of edits, chats, agents, workflows,
  backups and exports.
- The engine's rules: routing, scopes, checks, review and retry limits.

## Trust boundaries

| Boundary | Untrusted side | Control |
|---|---|---|
| CLI → engine | Plans, verdicts, summaries, chat answers, session ids | Fixed JSON schemas, typed parsing, plan validation (ids, cycles, paths, specialties), checks on ids and names before they reach arguments |
| CLI → project folder | Direct file edits (and commands, if allowed) | Snapshot before each attempt, scope check after it with put-back, AI Workspace's own file checks, reviewer, undo of failed attempts, run checkpoint and Undo run |
| Worktree → project folder | Work done by a task running side by side | Same checks on the worktree first; only the checked snapshot's files are copied in, and only when no other task changed them meanwhile |
| Project → CLI | Repository text, earlier output, review evidence (prompt injection) | Labelled untrusted in every prompt; the engine's decisions do not depend on agent words, only on Git and checks |
| Window → app | Command arguments | Only AI Workspace's commands exposed; paths only from added projects or native dialogs; values parsed into Rust types |
| Window → programs of the PC | Which tool to open, which window to close | An id from a list made in Rust, a folder the user added, no shell; only windows that came from such a press, told apart by window and process, and only asked to close |
| AI Workspace → Git | Repository config: hooks, filters, merge drivers | Global and system config ignored, hooks to a folder that cannot exist, filters and drivers off |
| AI Workspace → CLI process | Environment, arguments | Allowlisted environment without keys or endpoint overrides, no shell, Job Object |
| Other PC → app | Questions, project states, files, notes, memory, setup | Encrypted link that needs the key, typed and capped messages, read-only questions, shared projects only, objects and paths checked, taken over only when the user presses the button |
| Earlier agents → later agents | Shared notes | Labelled untrusted, length and number capped, dropped when their files change, visible and deletable |
| Backup file → store | A file the user picks to restore | Integrity check, AI Workspace 2 schema, version not newer, copy of current data first |

## Threats and responses

- **An agent edits outside its task.** Changes outside the task's and the agent's allowed paths
  are restored from the snapshot, and the attempt is told why. *Residual:* the edit existed on
  disk until the check, and a command may reach outside the project.
- **An agent breaks the project.** Failed attempts are undone. The checkpoint and Undo run
  restore every file. Interrupted attempts are undone at the next start, and what was found is
  kept under `refs/noah/recovered/`.
- **An agent claims success it did not achieve.** What changed is read from Git. AI Workspace runs the
  task's checks itself, then a separate reviewer and (for hard work) the Orchestrator must agree.
- **Prompt injection from repository files.** Content is marked untrusted. Injected text can
  still steer what an agent writes inside its allowed paths, so review and Undo are the backstop.
- **A command does harm** (commands on). Commands are off by default, per run, only for agents
  with the `shell` tool, and only for task work. Codex and Antigravity commands run in their own
  sandboxes. Claude Code commands do not, and run with the user's permissions. Every reported
  command is logged.
- **A stranger on the network.** Without the key a PC cannot complete a connection, so it sees no name, file
  or answer. *Residual:* it can see that AI Workspace listens on the port, and can waste connections.
- **The key gets out.** Whoever has it, on a network that reaches the PC, can read shared projects until the
  key is changed. They still cannot write anything here. The window says to give the key to nobody.
- **One of the user's PCs is taken over.** It can hand out bad files under a project's name. They arrive only
  when the user pulls, every one can be seen in Files and Git, and the pull can be undone. *Residual:* a
  build or an agent that runs commands may run them before anyone looks.
- **A pull overwrites work.** Changes on both sides are merged, the same lines are asked about first, and
  the state before is kept in Git for Undo.
- **A note misleads later agents.** A note cannot widen a scope or skip a check; reviews read the files.
- **API billing instead of the subscription.** API keys and endpoint overrides are removed from
  the CLI environment, and AI Workspace has no API-key path.
- **A false update.** An installer runs only when it is signed with NOAH's update key, which is not on
  GitHub in readable form. *Residual:* whoever holds that key and the repository can ship anything.
- **Leaking local data.** No telemetry and no server. Data leaves the machine only through the
  CLI the user chose, and to the user's own PCs for projects they share. The database and exports are unencrypted on disk, under the user's profile.
- **A malicious repository's Git config runs code.** Hooks, filters and merge drivers are
  disabled for AI Workspace's Git calls.
- **A runaway CLI.** Idle and total time limits, output caps, Job Object kill on stop and on
  AI Workspace's exit.
- **The same work running twice.** One run at a time per run id, and attempts claimed in SQLite.
- **Tasks side by side overwrite each other.** Each works in its own worktree. Its work is copied
  into the project folder only if none of its files changed there since it started; otherwise it
  is tried again on the new version. Looking and copying are one step that no other task can come
  between. *Residual:* two tasks can still change different files in
  ways that do not fit together; the reviewer and Undo run are the backstop.
- **An added account's login is exposed.** It stays in the CLI's own files under AI Workspace's data
  folder, protected by the Windows user profile like the CLI's normal login. AI Workspace never reads or
  copies it, and only deletes it when the user removes the account.
- **Work moves to a CLI the user did not choose.** Only CLIs the user put in the backup order are
  used, and only when the first CLI cannot be used at all. Each move is recorded in the run.
- **Data loss in an update or restore.** AI Workspace backs the database up before migrating. A restore
  checks the file and saves the current data first.
- **A compromised window.** It has no file system, shell or network access beyond AI Workspace's
  commands, and those accept only added projects and dialog-chosen files.

## Residual risks

- No operating-system sandbox around the CLIs, Claude Code commands included.
- Secret files in the project that `.gitignore` does not exclude are copied into the local Git
  object store by snapshots, and may be read by a CLI and sent to its provider.
- History, command output, backups and exports are not encrypted at rest.
- The installer is unsigned, so Windows SmartScreen warns, and users cannot verify the
  publisher.
- Codex task work and Antigravity task work have not been run through AI Workspace 2 with a real account
  (see [PROVIDERS.md](PROVIDERS.md)).

## Before a public release

- Code-sign the installer.
- Get an external security review.
- Run a live check of every CLI's task work, including the scope put-back.
- Decide whether to encrypt the history database.
- Until there is process and network isolation, do not describe AI Workspace as safe for untrusted
  repositories.
