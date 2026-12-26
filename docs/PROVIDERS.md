# Providers

AI Workspace works only through the official CLIs, each signed in with the user's own account. The CLIs
get no API keys: AI Workspace removes API keys and endpoint overrides from every CLI's environment
(see [SECURITY.md](SECURITY.md)). Usage counts against the user's own plan. APIs are connected in NOAH
and answer in its Chat program, not here.

## Adapter contract

Each CLI implements `Adapter` in `noah-providers`. It supplies:
- the arguments for a call kind: plan, execute, review, report or chat;
- the stdin text;
- a stream parser that turns the CLI's JSON lines into events (text, session id, command
  records, rate limits) and a final answer.

`invoke` runs the call through the shared runner, checks the answer against the call kind's JSON
schema, and maps failures to `ProviderError`:
- not installed;
- not signed in;
- quota reached;
- model unavailable;
- timeout;
- cancelled;
- failed;
- bad output.

Only timeouts, failed runs and bad output are worth retrying with the same CLI.

The engine calls CLIs through `AgentCaller`. Tests swap in a scripted caller, or run the real
adapters against the fake CLI binary `noah-fake-cli`.

## Finding a CLI

AI Workspace looks in each CLI's official install places before PATH (`discovery.rs`). It checks the
version with `--version` and uses the first file that answers.

| CLI | Looked for, in order |
|---|---|
| Claude Code (`claude`) | `~\.local\bin`, PATH, npm global packages, the VS Code extension |
| Codex (`codex`) | `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`, `~\.local\bin`, PATH, npm global packages |
| Antigravity (`agy`) | `%LOCALAPPDATA%\agy\bin`, `~\.local\bin`, PATH |

AI Workspace does not install, update or sign out a CLI; NOAH installs them. The AI accounts page shows each one's state. Its
"Sign in" button opens the CLI's own sign-in command in a console window, for the account chosen
there: `claude auth login`, `codex login` or `agy login` (checked against `--help`). Accounts and
the backup order are described in [ARCHITECTURE.md](ARCHITECTURE.md#accounts-and-the-backup-order).

## Sign-in, usage and models

These run each CLI's own commands, which make no model call and use no quota:

| | Claude Code | Codex | Antigravity |
|---|---|---|---|
| Signed in | `auth status --json` | `login status` | `login --status` |
| Usage | `-p /usage --output-format json` | app-server `account/rateLimits/read` | `usage --output-format json` |
| Models | the aliases `opus`, `sonnet`, `haiku` | app-server `model/list` | `models` |

During runs, Claude Code's `rate_limit_event` lines update the usage shown.

What each CLI reports about an agent's steps, for the Progress tab:

| | Claude Code | Codex | Antigravity |
|---|---|---|---|
| Words between steps | yes | yes | no |
| Files read, searches | yes, with the number of lines | no | no |
| Files changed | yes, with the change | names only (`file_change`) | no |
| Commands | yes, with what they are for | yes | no |

Tested with the fake CLI only. The Codex `file_change` and `item.started` shapes come from public
descriptions of `codex exec --json`, not from a recorded call. Antigravity's stream names other step
types, but their shape is not known, so AI Workspace shows nothing for them.

## Calls

- **Claude Code:** `-p` with `--output-format stream-json --verbose --include-partial-messages`
  and `--json-schema`. The answer streams as the input of a `StructuredOutput` tool call, so chat
  answers appear while they are written. Model, effort and `--resume` are passed when set.
- **Codex:** `exec --json --output-schema <file> --cd <project>`, with the prompt on stdin. Model
  and `model_reasoning_effort` are passed when set; `resume <session>` is used to continue.
- **Antigravity:** stream-json in and out, `--json-schema <file>`, `--disable-slash-commands`,
  `--mode accept-edits`, and session-only permission rules in `--settings`. Model, effort and
  `--conversation` are passed when set.

What each call kind may do with files and commands is in [SECURITY.md](SECURITY.md#what-each-call-may-do).

## What has been checked with real accounts

Flags were checked against `--help` of:
- Claude Code 2.1.351;
- codex-cli 0.179.0 (also `codex features list`);
- agy 1.6.0.

Live checks on Windows, 2026-12:

| | Claude Code 2.1.352 | Codex 0.179.0 | Antigravity 1.6.0 |
|---|---|---|---|
| Found, signed in, usage, models | yes | yes | yes |
| Edit call creates a file in a temporary folder | yes | not run: the plan's 30-day limit was reached; AI Workspace reported it as quota reached | yes |
| Edit call asked to write outside the folder | not written | not run | not written |
| Orchestrator run in a demo project (plan, task, checks, Undo) | yes | no | no |
| Workflow run (build, review, route skipped) | yes | no | no |
| Instant Chat, streamed | yes | no | no |

When the CLIs were asked to write outside the folder, the models declined on their own, so
CLI-level blocking was not observed. The scope put-back in the engine does not depend on it.

## Not supported or not built

- Added accounts and the backup order are tested with the fake CLI only. Signing in to an added
  account, and a real CLI running out of quota and handing work to another, have not been tried
  with real accounts.
- Antigravity `--conversation` resume has not been run against a live account.
- MCP servers and other external tools are turned off for every CLI.
- macOS and Linux have not been tested.

## Terms

Each user signs in with their own account, and AI Workspace runs the CLI on their machine for them. Check
each provider's terms before distributing AI Workspace. For Claude Code, see
[Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance).
