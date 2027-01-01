/**
 * Messages from Rust (command errors, task and run details, CLI errors) arrive in English and are
 * stored that way in run history. This puts the known ones into the window's language at the moment
 * they are shown. A message that is not known here is shown as it is.
 */
import { t, type MessageKey } from "./index";

interface Pattern {
  match: RegExp;
  key: MessageKey;
  /** Names of the captured parts, in order. */
  names?: readonly string[];
  /** Captured parts that are themselves messages from Rust. */
  nested?: readonly string[];
}

const CLI = "(Claude Code|Codex|Antigravity)";

const PATTERNS: readonly Pattern[] = [
  // The engine: what a run or task is doing, or why it stopped.
  { match: /^All tasks completed$/, key: "rust.allDone" },
  { match: /^Some tasks could not start$/, key: "rust.tasksCouldNotStart" },
  { match: /^Some tasks did not finish$/, key: "rust.didNotFinish" },
  { match: /^Paused before the plan was ready$/, key: "rust.pausedBeforePlan" },
  { match: /^The Orchestrator did not return a plan$/i, key: "rust.noPlan" },
  { match: /^Planning$/, key: "status.planning" },
  { match: /^Planning failed: (.+)$/s, key: "rust.planningFailed", names: ["error"], nested: ["error"] },
  { match: /^Needs task '(.+)', which did not finish$/, key: "rust.needsTask", names: ["task"] },
  { match: /^No enabled agent can take this task\. Enable one on the Agents page, then retry\.$/, key: "rust.noAgent" },
  { match: /^No attempts left$/, key: "rust.noAttempts" },
  { match: /^Attempt (\d+) of (\d+)$/, key: "rust.attempt", names: ["attempt", "max"] },
  { match: /^Attempt (\d+) of (\d+) · This agent cannot run commands: turn on Run commands in its tools$/, key: "rust.attemptNoCommands", names: ["attempt", "max"] },
  { match: /^This task needs to run commands, but “Let agents run commands” is off for this run\. Turn it on, then retry\.$/, key: "rust.commandsOff" },
  { match: /^This task needs to run commands, but none of the agents for this run has “Run commands” in its tools\. Turn it on for one on the Agents page, then retry\.$/, key: "rust.commandsNobody" },
  { match: /^The task was paused before it finished$/, key: "rust.taskPaused" },
  { match: /^Waiting to resume$/, key: "rust.waitingResume" },
  { match: /^The review did not pass: (.*)$/s, key: "rust.reviewFailed", names: ["summary"] },
  { match: /^Reading the verdict$/, key: "rust.readingVerdict" },
  { match: /^Passed$/, key: "rust.passed" },
  { match: /^Approved: (.*)$/s, key: "rust.approved", names: ["summary"] },
  { match: /^Needs changes: (.*)$/s, key: "rust.needsChanges", names: ["summary"] },
  { match: /^The agent answered in the wrong format$/, key: "rust.agentWrongFormat" },
  { match: /^The attempt failed; its changes were undone$/, key: "rust.attemptUndone" },
  { match: /^Changed outside the task's allowed paths$/, key: "rust.outsidePaths" },
  { match: /^Changed files outside the allowed paths \((.*)\); those changes were undone$/s, key: "rust.outsidePathsUndone", names: ["paths"] },
  { match: /^Checking the result$/, key: "rust.checking" },
  { match: /^Under review$/, key: "rust.underReview" },
  { match: /^Paused$/, key: "status.paused" },
  { match: /^Check failed: the file '(.+)' does not exist$/s, key: "rust.checkMissing", names: ["path"] },
  { match: /^Check failed: the file '(.+)' could not be read$/s, key: "rust.checkUnreadable", names: ["path"] },
  { match: /^Check failed: '(.+?)' does not contain "(.*)"$/s, key: "rust.checkText", names: ["path", "text"] },
  { match: /^Check failed: the task changed no files$/, key: "rust.checkNoChange" },
  { match: /^This group requires a review, but no review agent is enabled$/, key: "rust.noReviewer" },
  { match: /^The review asked for changes: (.*)$/s, key: "rust.reviewAsked", names: ["detail"] },
  { match: /^The sign-off asked for changes: (.*)$/s, key: "rust.signoffAsked", names: ["detail"] },
  { match: /^The review answered in the wrong format$/, key: "rust.reviewWrongFormat" },
  { match: /^The sign-off answered in the wrong format$/, key: "rust.signoffWrongFormat" },
  { match: /^The review could not finish: (.+)$/s, key: "rust.reviewCouldNot", names: ["error"], nested: ["error"] },
  { match: /^The sign-off could not finish: (.+)$/s, key: "rust.signoffCouldNot", names: ["error"], nested: ["error"] },
  { match: /^Not on the route the review chose$/, key: "rust.notOnRoute" },
  { match: /^Ready to retry$/, key: "rust.readyRetry" },
  { match: /^The CLI could not be used; its changes were undone$/, key: "rust.cliUnusableUndone" },
  { match: new RegExp(`^Moving to ${CLI}$`), key: "rust.movingTo", names: ["cli"] },
  { match: /^A review step may not change files$/, key: "rust.reviewMayNotChange" },
  { match: /^Another task changed the same files first \((.*)\); trying again on the new version$/s, key: "rust.clash", names: ["paths"] },
  { match: /^NOAH was closed before the task finished$/, key: "rust.closedBeforeTask" },
  { match: /^NOAH was closed$/, key: "rust.closed" },
  { match: /^NOAH was closed while this run was working\. Resume to continue\.$/, key: "rust.closedDuringRun" },
  { match: /^Stopped by the user$/, key: "rust.stoppedByUser" },
  { match: /^Undo: the project is back to how it was before this run$/, key: "rust.undone" },
  { match: /^this run is already in progress$/i, key: "rust.runInProgress" },
  { match: /^run (.+) does not exist$/, key: "rust.noRun", names: ["run"] },

  // The CLIs.
  { match: new RegExp(`^${CLI} is not installed$`), key: "rust.notInstalled", names: ["cli"] },
  { match: new RegExp(`^${CLI} is not signed in with its own account; sign in on the Settings page$`), key: "rust.notSignedIn", names: ["cli"] },
  { match: new RegExp(`^${CLI} has reached its usage limit; no API billing is used$`), key: "rust.usageLimit", names: ["cli"] },
  { match: new RegExp(`^${CLI} cannot use the chosen model for this account$`), key: "rust.modelUnavailable", names: ["cli"] },
  { match: new RegExp(`^${CLI} printed nothing for too long and was stopped$`), key: "rust.idleStopped", names: ["cli"] },
  { match: new RegExp(`^${CLI} ran past its time limit and was stopped$`), key: "rust.timeStopped", names: ["cli"] },
  { match: new RegExp(`^${CLI} did not finish \\(exit code (\\w+)\\): (.*)$`, "s"), key: "rust.exitCode", names: ["cli", "code", "detail"] },
  { match: new RegExp(`^${CLI} answered in the wrong format: (.*)$`, "s"), key: "rust.cliWrongFormat", names: ["cli", "detail"] },
  { match: /^stopped\.?$/i, key: "rust.stopped" },
  { match: /^the command line is too long; large input must go through stdin$/, key: "rust.commandTooLong" },
  { match: /^the CLI could not start: (.+)$/s, key: "rust.cliCouldNotStart", names: ["detail"] },
  { match: /^the CLI was stopped$/, key: "rust.stopped" },
  { match: /^the CLI printed nothing for too long and looks stuck$/, key: "rust.looksStuck" },
  { match: /^the CLI ran past its time limit$/, key: "rust.pastTimeLimit" },
  { match: /^the CLI printed more output than allowed$/, key: "rust.tooMuchOutput" },
  { match: /^the CLI printed a line longer than allowed$/, key: "rust.lineTooLong" },
  { match: /^Git was not found\. Install Git for Windows, then try again\.$/, key: "rust.noGit" },

  { match: new RegExp(`^${CLI} is not signed in\\.$`), key: "rust.signedOut", names: ["cli"] },
  { match: new RegExp(`^${CLI} could not read (?:plan usage|its quota)\\.$`), key: "rust.quotaUnread", names: ["cli"] },
  { match: new RegExp(`^${CLI} did not answer .+\\.$`), key: "rust.cliSilent", names: ["cli"] },
  { match: new RegExp(`^${CLI} could not list its models\\.$`), key: "rust.modelsUnread", names: ["cli"] },
  { match: /^Claude Code is signed in with something other than a Claude subscription\.$/, key: "rust.notSubscription" },
  { match: /^Codex is signed in with an API key, not a ChatGPT account\.$/, key: "rust.codexKey" },
  { match: /^Runs need Git, and AI Workspace could not use it: /, key: "rust.needsGit" },

  // Names of a CLI's usage limits.
  { match: /^(\d+)-hour limit$/, key: "rust.limitHours", names: ["count"] },
  { match: /^(\d+)-day limit$/, key: "rust.limitDays", names: ["count"] },
  { match: /^Weekly limit$/, key: "rust.limitWeek" },
  { match: /^Weekly limit · (.+)$/, key: "rust.limitWeekFor", names: ["scope"] },
  { match: /^Limit$/, key: "rust.limit" },
  { match: /^Limit · (.+)$/, key: "rust.limitFor", names: ["scope"] },
  { match: /^Weekly · (.+)$/, key: "rust.limitWeekFor", names: ["scope"] },
  { match: /^Windows Credential Manager could not be used\.$/, key: "rust.credentials" },

  // Commands the window calls.
  { match: /^The local store is unavailable\. Restart AI Workspace\.$/, key: "rust.storeGone" },
  { match: /^This link does not lead to a web page\.$/, key: "rust.linkOther" },
  { match: /^The link could not be opened: (.+)$/s, key: "rust.linkFailed", names: ["reason"] },
  { match: /^The folder could not be moved to the Recycle Bin: (.+)$/s, key: "rust.trashFailed", names: ["reason"] },
  { match: /^The file manager could not be opened: (.+)$/s, key: "rust.folderNotOpened", names: ["reason"] },
  { match: /^A project name is at most 80 characters\.$/, key: "rust.projectNameLong" },
  { match: /^Choose at least one team for this run\.$/, key: "rust.chooseTeam" },
  { match: /^The team '(.+)' is not available\.$/, key: "rust.teamGone", names: ["team"] },
  { match: /^(?:The backup path is not valid text|A backup cannot replace AI Workspace's own database)\.$/, key: "rust.backupPlace" },
  { match: /^This file is not an AI Workspace backup\.$/, key: "rust.backupOther" },
  { match: /^The backup is damaged: (.+)$/s, key: "rust.backupDamaged", names: ["detail"] },
  { match: /^This backup was made by a newer AI Workspace\. Update AI Workspace first\.$/, key: "rust.backupNewer" },
  { match: /^The token history could not be read: (.+)$/s, key: "rust.tokensUnread", names: ["detail"] },
  { match: /^A workflow has at most 100 steps and 200 connections\.$/, key: "wfIssue.size" },
  { match: /^Add the project folder first\.$/, key: "rust.addProject" },
  { match: /^Choose a backup first\.$/, key: "rust.chooseBackup" },
  { match: /^Choose an existing folder that is not a whole drive\.$/, key: "rust.chooseFolder" },
  { match: /^Give exactly one set of rules per group\.$/, key: "rust.onePolicyPerGroup" },
  { match: /^The Orchestrator's id cannot change\.$/, key: "rust.orchestratorId" },
  { match: /^NOAH could not finish the undo\. Try again\.$/, key: "rust.undoNotFinished" },
  { match: /^NOAH's own work stopped: (.+)$/s, key: "rust.ownWorkStopped", names: ["detail"] },
  { match: /^The run did not stop within a minute\. Try again\.$/, key: "rust.didNotStop" },
  { match: /^This CLI is not installed\.$/, key: "rust.cliNotInstalled" },
  { match: /^This agent no longer exists\.$/, key: "rust.agentGone" },
  { match: /^This id belongs to the Orchestrator\. Choose another\.$/, key: "rust.orchestratorIdTaken" },
  { match: /^This run is already working\.$/, key: "rust.runWorking" },
  { match: /^This program is not installed any more\.$/, key: "rust.toolGone" },
  { match: /^This program is not in the Start menu any more\.$/, key: "rust.toolNotInMenu" },
  { match: /^Choose up to 24 programs\.$/, key: "rust.toolMany" },
  { match: /^This window is closed already\.$/, key: "rust.toolClosed" },
  { match: /^Windows did not let AI Workspace close this program\. Close it in its own window\.$/, key: "rust.toolNotClosed" },
  { match: /^The program could not be opened: (.+)$/s, key: "rust.openFailed", names: ["reason"] },
  { match: /^Wait for the current answer, or stop it\.$/, key: "rust.waitAnswer" },
  { match: /^Wait until the run or chat answer finishes, or pause it, then try again\.$/, key: "rust.waitBusy" },
  { match: /^Write a message of up to 20,000 characters\.$/, key: "rust.messageLength" },
  { match: /^The project could not be saved\.$/, key: "rust.projectNotSaved" },
  { match: /^Project memory holds up to 20,000 characters\.$/, key: "rust.memoryLimit" },
  { match: /^That workflow no longer exists\.$/, key: "rust.workflowGone" },
  { match: /^Instant Chat is unavailable\.$/, key: "rust.chatUnavailable" },
  { match: /^The CLI answered in the wrong format\.$/, key: "rust.chatWrongFormat" },
  { match: /^An agent with the id '(.+)' already exists\.$/, key: "rust.agentExists", names: ["id"] },
  { match: /^Could not write (.+): (.+)$/s, key: "rust.couldNotWrite", names: ["file", "error"] },
  { match: /^NOAH could not make a folder for the account\.$/, key: "rust.accountFolder" },
  { match: /^Each CLI can be in the backup order once\.$/, key: "rust.backupOnce" },
  { match: /^Choose a model, or auto, for each CLI in the backup order\.$/, key: "rust.backupModel" },
  { match: /^up to 8 accounts per CLI$/, key: "rust.tooManyAccounts" },
  { match: /^that account no longer exists$/, key: "rust.accountGone" },
  { match: /^the first account is the CLI's normal login and cannot be removed$/, key: "rust.accountDefault" },
  { match: /^the saved account list is damaged$/, key: "rust.accountsDamaged" },

  // Agent settings that do not pass the checks.
  { match: /^(?:invalid agent: )?agent id must be 1-64 characters of a-z, 0-9 and '-'$/, key: "rust.agentId" },
  { match: /^(?:invalid agent: )?agent (\w+) must not be empty$/, key: "rust.agentEmpty", names: ["field"] },
  { match: /^(?:invalid agent: )?agent (\w+) is too long$/, key: "rust.agentTooLong", names: ["field"] },
  { match: /^(?:invalid agent: )?timeout must be between 1 minute and 4 hours$/, key: "rust.agentTimeout" },
  { match: /^(?:invalid agent: )?attempts must be between 1 and 10$/, key: "rust.agentAttempts" },
  { match: /^(?:invalid agent: )?path permission '(.+)' must stay inside the project$/, key: "rust.agentPath", names: ["path"] },
  { match: /^(?:invalid agent: )?unknown tool '(.+)'$/, key: "rust.agentTool", names: ["tool"] },

  // Project setup, Git and the user's PCs.
  { match: /^Agents are working on this project on the other PC\. Wait until they finish, or pause them there\.$/, key: "rust.busyThere" },
  { match: /^(?:That could not finish\. )?Try again\.$/, key: "rust.thatNotFinished" },
  { match: /^Windows could not make a key\. Try again\.$/, key: "rust.keyNotMade" },
  { match: /^A project is being brought up to date\. Wait until that is done\.$/, key: "rust.pullWorking" },
  { match: /^Share this project first\.$/, key: "rust.shareFirst" },
  { match: /^There is a folder with this name already\. Pick another place, or add that folder to AI Workspace and connect it\.$/, key: "rust.folderTaken" },
  { match: /^There is nothing to undo\.$/, key: "rust.nothingToUndo" },
  { match: /^That project is not shared on the other PC any more\.$/, key: "rust.notSharedThere" },
  { match: /^That PC is not connected now\. Open Cast there, then try again\.$/, key: "rust.pcGone" },
  { match: /^AI Workspace is not open on that PC\. Open the newest version there, then try again\.$/, key: "rust.pcNobodyHome" },
  { match: /^That PC does not let this one use its projects\. Allow it in Cast on that PC\.$/, key: "rust.pcNotAllowed" },
  { match: /^The connection to the other PC was lost\. Try again\.$/, key: "rust.pcLost" },
  { match: /^The other PC has a different version of AI Workspace\. Update both, then try again\.$/, key: "rust.pcVersion" },
  { match: /^Git could not finish\. Try again\.$/, key: "rust.gitNotFinished" },
  { match: /^The accounts could not be read\. Try again\.$/, key: "rust.accountsUnread" },
  { match: /^The account that manages this project was removed\. Choose another in Project setup\.$/, key: "rust.managerGone" },
  { match: /^The projects chosen in Project setup are no longer in this folder\. Choose again\.$/, key: "rust.projectsGone" },
  { match: /^Wait until the run finishes, or pause it, then try again\.$/, key: "rust.waitRun" },
  { match: /^Describe the project in up to 4,000 characters\.$/, key: "rust.setupLong" },
  { match: /^The path '(.+)' must stay inside the project\.$/s, key: "rust.setupPath", names: ["path"] },
  { match: /^Choose a model, or auto, for the account that manages the work\.$/, key: "rust.setupModel" },
  { match: /^The project setup lists too many items\.$/, key: "rust.setupMany" },
  { match: /^None of the accounts chosen for this project can be used now\. Choose another in Project setup, then retry\.$/, key: "rust.noAccounts" },
  { match: /^This project is a folder inside a larger Git repository\. Add that repository's own folder to AI Workspace and share it instead\.$/, key: "rust.insideRepo" },
  { match: /^What the other PC sent is damaged\. Try again\.$/, key: "rust.damaged" },
  { match: /^the project could not be read\.?$/i, key: "rust.repoUnread" },
  { match: /^That project is no longer in this folder\.$/, key: "rust.projectGone" },
  { match: /^This project already uses Git\.$/, key: "rust.gitAlready" },
  { match: /^The files changed meanwhile\. Look at them again, then commit\.$/, key: "rust.filesMoved" },
  { match: /^Write a commit message of up to 5,000 characters\.$/, key: "rust.commitMessage" },
  { match: /^This project uses a Git filter such as LFS for these files\. Commit them with your own Git\.$/, key: "rust.gitFilter" },
  { match: /^Git does not know your name yet\. Set user\.name and user\.email in Git, then commit again\.$/, key: "rust.gitName" },
  { match: /^Finish the merge or rebase in this project first\.$/, key: "rust.gitMerging" },
  { match: /^Another Git program is working in this project\.$/, key: "rust.gitLocked" },
  { match: /^No branch is checked out in this project\.$/, key: "rust.gitDetached" },
  { match: /^Checking the whole result$/, key: "rust.checkingWhole" },
  { match: /^Planning what is still missing: (.+)$/s, key: "rust.planMissing", names: ["missing"] },
  { match: /^Something is still missing: (.+)$/s, key: "rust.stillMissing", names: ["missing"] },
  { match: /^All tasks completed; the check of the whole answered in the wrong format$/, key: "rust.doneUnchecked" },
  { match: /^All tasks completed; the check of the whole could not finish: (.+)$/s, key: "rust.doneCheckFailed", names: ["error"], nested: ["error"] },
  { match: /^'(.+)' keeps its history in Git's SHA-256 format, which cannot be used in a folder with several projects$/, key: "rust.sha256", names: ["path"] },
  // What the import from NOAH 1 found.
  { match: /^No NOAH 1\.x database was found\.$/, key: "rust.importNoDatabase" },
  { match: /^No NOAH 1\.x settings file was found\.$/, key: "rust.importNoSettings" },
  { match: /^The NOAH 1\.x settings file could not be read and was skipped\.$/, key: "rust.importBadSettings" },
  { match: /^Chats saved in NOAH 1\.x are not imported yet\.$/, key: "rust.importNoChats" },
];

export function rustText(message: string): string {
  const text = message.trim();
  for (const pattern of PATTERNS) {
    const found = pattern.match.exec(text);
    if (!found) continue;
    const values: Record<string, string> = {};
    (pattern.names ?? []).forEach((name, index) => {
      const part = found[index + 1] ?? "";
      values[name] = pattern.nested?.includes(name) ? rustText(part) : part;
    });
    return t(pattern.key, values);
  }
  return message;
}
