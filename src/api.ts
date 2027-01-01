/** Typed calls into NOAH's Rust commands. Types come from src/bindings, generated from the Rust code. */
import { invoke } from "@tauri-apps/api/core";
import type { AgentDefinition } from "./bindings/AgentDefinition";
import type { AccountChoice } from "./bindings/AccountChoice";
import type { AgentPack } from "./bindings/AgentPack";
import type { BackupInfo } from "./bindings/BackupInfo";
import type { Change } from "./bindings/Change";
import type { ChatMessage } from "./bindings/ChatMessage";
import type { FarProjects } from "./bindings/FarProjects";
import type { GroupPolicy } from "./bindings/GroupPolicy";
import type { ImportReport } from "./bindings/ImportReport";
import type { Look } from "./bindings/Look";
import type { ModelInfo } from "./bindings/ModelInfo";
import type { NoahProgram } from "./bindings/NoahProgram";
import type { Opened } from "./bindings/Opened";
import type { Overview } from "./bindings/Overview";
import type { Pcs } from "./bindings/Pcs";
import type { Prefer } from "./bindings/Prefer";
import type { ProjectInfo } from "./bindings/ProjectInfo";
import type { ProjectRow } from "./bindings/ProjectRow";
import type { ProjectSetup } from "./bindings/ProjectSetup";
import type { ProjectSharing } from "./bindings/ProjectSharing";
import type { ProviderId } from "./bindings/ProviderId";
import type { PullResult } from "./bindings/PullResult";
import type { OpenTool } from "./bindings/OpenTool";
import type { StartApp } from "./bindings/StartApp";
import type { Team } from "./bindings/Team";
import type { Tool } from "./bindings/Tool";
import type { ProviderStatus } from "./bindings/ProviderStatus";
import type { AccountList } from "./bindings/AccountList";
import type { PriorityEntry } from "./bindings/PriorityEntry";
import type { RunDetail } from "./bindings/RunDetail";
import type { SessionSummary } from "./bindings/SessionSummary";
import type { SetupInfo } from "./bindings/SetupInfo";
import type { SharedNote } from "./bindings/SharedNote";
import type { TokenReport } from "./bindings/TokenReport";
import type { WorkUse } from "./bindings/WorkUse";
import type { Usage } from "./bindings/Usage";
import type { WorkflowDefinition } from "./bindings/WorkflowDefinition";
import type { WorkflowIssue } from "./bindings/WorkflowIssue";
import { rustText } from "./i18n/rust-text";

/** Live events from Rust, emitted with these names. */
export const ENGINE_EVENT = "noah://engine";
export const RUN_ERROR_EVENT = "noah://run-error";
export const CHAT_EVENT = "noah://chat";
export const SELF_UPDATE_EVENT = "noah://self-update";
/** Another PC came or went. It carries nothing; the window asks again. */
export const PCS_EVENT = "noah://pcs";
/** A terminal or a program that was opened from a project came, changed its title or went. */
export const TOOLS_EVENT = "noah://tools";

/** An Instant Chat answer while it is being written: the text so far. */
export interface ChatStreamEvent {
  project: string;
  text: string;
}

/** Where a newer version of AI Workspace stands; emitted with SELF_UPDATE_EVENT when it changes. */
export type SelfUpdate =
  | { step: "idle" | "checking" | "upToDate" }
  | { step: "available" | "ready"; version: string; notes: string }
  | { step: "downloading"; version: string; percent: number }
  | { step: "failed"; reason: "offline" | "signature" | "install" };

export interface RunErrorEvent {
  sessionId: string;
  message: string;
}

export const api = {
  appOverview: () => invoke<Overview>("app_overview"),
  /** `null` days for everything; `read` looks for what is new in the logs first. */
  tokenReport: (days: number | null, read: boolean) => invoke<TokenReport>("token_report", { days, read }),
  /** What this program's own runs and chats used, by run, task and agent. */
  workUsage: (days: number | null) => invoke<WorkUse[]>("work_usage", { days }),
  importNoah1: () => invoke<ImportReport>("import_noah1"),
  /** Each opens the system's file dialog; `null` when the user cancels. */
  backupData: (suggestedName: string) => invoke<string | null>("backup_data", { suggestedName }),
  exportData: (suggestedName: string) => invoke<string | null>("export_data", { suggestedName }),
  chooseBackup: () => invoke<BackupInfo | null>("choose_backup"),
  /** Restores the backup chosen last; returns where the replaced data was saved. */
  restoreBackup: () => invoke<string>("restore_backup"),
  groupPolicies: () => invoke<GroupPolicy[]>("group_policies"),
  saveGroupPolicies: (policies: GroupPolicy[]) => invoke<GroupPolicy[]>("save_group_policies", { policies }),

  pickProjectFolder: () => invoke<ProjectRow | null>("pick_project_folder"),
  addProject: (path: string) => invoke<ProjectRow>("add_project", { path }),
  removeProjects: (paths: string[]) => invoke<ProjectRow[]>("remove_projects", { paths }),
  /** Takes back `removeProjects`: each as it was, with its name and its place. */
  putBackProjects: (projects: readonly ProjectRow[]) => invoke<ProjectRow[]>("put_back_projects", { projects }),
  renameProject: (path: string, name: string) => invoke<ProjectRow[]>("rename_project", { path, name }),
  trashProject: (path: string) => invoke<ProjectRow[]>("trash_project", { path }),
  revealProject: (path: string) => invoke<void>("reveal_project", { path }),
  listRuns: (project: string) => invoke<SessionSummary[]>("list_runs", { project }),
  runDetail: (id: string) => invoke<RunDetail>("run_detail", { id }),
  /** `workflowId` follows a saved workflow instead of asking the Orchestrator for a plan. */
  startRun: (project: string, requirement: string, allowShell: boolean, workflowId: string | null, teams: string[]) =>
    invoke<string>("start_run", { project, requirement, allowShell, workflowId, teams }),
  pauseRun: (id: string, now: boolean) => invoke<boolean>("pause_run", { id, now }),
  resumeRun: (id: string) => invoke<void>("resume_run", { id }),
  retryRun: (id: string, allowShell: boolean) => invoke<void>("retry_run", { id, allowShell }),
  stopRun: (id: string) => invoke<void>("stop_run", { id }),
  undoRun: (id: string) => invoke<Change[]>("undo_run", { id }),

  /** The projects inside the folder, and what each changed since its newest commit. */
  folderProjects: (project: string) => invoke<ProjectInfo[]>("list_folder_projects", { project }),
  fileChange: (project: string, path: string, file: string) => invoke<string>("project_file_change", { project, path, file }),
  /** Commits only these files, in the user's own name; nothing is pushed. */
  commitProject: (project: string, path: string, files: string[], message: string) => invoke<string>("commit_project", { project, path, files, message }),
  startProjectGit: (project: string, path: string) => invoke<void>("start_project_git", { project, path }),

  projectSetup: (project: string) => invoke<SetupInfo>("project_setup", { project }),
  saveProjectSetup: (project: string, setup: ProjectSetup) => invoke<ProjectSetup>("save_project_setup", { project, setup }),
  /** `check` also asks each CLI whether the account is signed in, which takes a moment. */
  accountChoices: (check: boolean) => invoke<AccountChoice[]>("account_choices", { check }),

  /** The user's PCs, as Cast on this one is connected to them. */
  pcs: () => invoke<Pcs>("pcs"),
  farProjects: () => invoke<FarProjects>("far_projects"),
  sharedProjects: () => invoke<string[]>("shared_projects"),
  shareProject: (project: string, on: boolean) => invoke<void>("share_project", { project, on }),
  projectSharing: (project: string) => invoke<ProjectSharing>("project_sharing", { project }),
  /** `prefer` settles files both PCs changed in the same place; `null` asks first. */
  pullProject: (project: string, prefer: Prefer | null) => invoke<PullResult>("pull_project", { project, prefer }),
  /** Asks where the copy should go; `null` when the user cancels. */
  takeProject: (pc: string, id: string) => invoke<string | null>("take_project", { pc, id }),
  joinProject: (project: string, id: string) => invoke<void>("join_project", { project, id }),
  undoPull: (project: string) => invoke<number>("undo_pull", { project }),

  listTeams: () => invoke<Team[]>("list_teams"),
  saveTeam: (team: Team) => invoke<Team[]>("save_team", { team }),
  deleteTeam: (id: string) => invoke<Team[]>("delete_team", { id }),
  listAgents: () => invoke<AgentDefinition[]>("list_agents"),
  saveAgent: (agent: AgentDefinition, create: boolean) => invoke<AgentDefinition[]>("save_agent", { agent, create }),
  deleteAgent: (id: string) => invoke<AgentDefinition[]>("delete_agent", { id }),
  resetAgents: () => invoke<AgentDefinition[]>("reset_agents"),
  importAgents: () => invoke<AgentPack | null>("import_agents"),
  getOrchestrator: () => invoke<AgentDefinition>("get_orchestrator"),
  saveOrchestrator: (agent: AgentDefinition) => invoke<AgentDefinition>("save_orchestrator", { agent }),

  checkWorkflow: (workflow: WorkflowDefinition) => invoke<WorkflowIssue[]>("check_workflow", { workflow }),
  listWorkflows: (project: string) => invoke<WorkflowDefinition[]>("list_workflows", { project }),
  /** Saves the workflow and returns its problems; only one without problems can run. */
  saveWorkflow: (project: string, workflow: WorkflowDefinition) => invoke<WorkflowIssue[]>("save_workflow", { project, workflow }),
  deleteWorkflow: (project: string, id: string) => invoke<void>("delete_workflow", { project, id }),

  chatHistory: (project: string) => invoke<ChatMessage[]>("chat_history", { project }),
  chatSend: (project: string, text: string, providerId: ProviderId, modelId: string, shareProject: boolean) =>
    invoke<ChatMessage>("chat_send", { project, text, providerId, modelId, effort: null, shareProject }),
  chatCancel: () => invoke<boolean>("chat_cancel"),
  chatClear: (project: string) => invoke<void>("chat_clear", { project }),
  markProjectOpened: (path: string) => invoke<void>("open_project_mark", { path }),
  projectMemory: (project: string) => invoke<string>("get_project_memory", { project }),
  saveProjectMemory: (project: string, content: string) => invoke<string>("save_project_memory", { project, content }),

  /** What the agents wrote down for each other. */
  sharedNotes: (project: string) => invoke<SharedNote[]>("shared_notes", { project }),
  deleteSharedNotes: (project: string, ids: number[]) => invoke<SharedNote[]>("delete_shared_notes", { project, ids }),

  providerStatus: () => invoke<ProviderStatus[]>("provider_status"),
  providerUsage: (providerId: ProviderId) => invoke<Usage>("provider_usage", { providerId }),
  providerModels: (providerId: ProviderId) => invoke<ModelInfo[]>("provider_models", { providerId }),
  addAccount: (providerId: ProviderId) => invoke<AccountList>("add_account", { providerId }),
  selectAccount: (providerId: ProviderId, accountId: string) =>
    invoke<AccountList>("select_account", { providerId, accountId }),
  removeAccount: (providerId: ProviderId, accountId: string) =>
    invoke<AccountList>("remove_account", { providerId, accountId }),
  signInAccount: (providerId: ProviderId) => invoke<void>("sign_in_account", { providerId }),
  backupOrder: () => invoke<PriorityEntry[]>("get_backup_order"),
  /** NOAH or its Chat; says what was opened when the program is not installed. */
  /** The terminals and programs of this PC that can be opened from a project, and those the user added. */
  listTools: () => invoke<Tool[]>("list_tools"),
  startMenuApps: () => invoke<StartApp[]>("start_menu_apps"),
  saveOwnTools: (paths: readonly string[]) => invoke<Tool[]>("save_own_tools", { paths }),
  openTools: () => invoke<OpenTool[]>("open_tools"),
  openTool: (project: string, id: string) => invoke<OpenTool[]>("open_tool", { project, id }),
  showOpenTool: (key: number) => invoke<void>("show_open_tool", { key }),
  closeOpenTool: (key: number) => invoke<void>("close_open_tool", { key }),
  openNoahProgram: (program: NoahProgram) => invoke<Opened>("open_noah_program", { program }),
  /** Opens a page in the browser. */
  openLink: (url: string) => invoke<void>("open_link", { url }),
  /** The frame of the window takes the look of the page. */
  setLook: (look: Look) => invoke<void>("set_look", { look }),
  autoUpdate: () => invoke<boolean>("auto_update"),
  setAutoUpdate: (on: boolean) => invoke<void>("set_auto_update", { on }),
  selfUpdateState: () => invoke<SelfUpdate>("self_update_state"),
  selfUpdateCheck: () => invoke<void>("self_update_check"),
  selfUpdateInstall: () => invoke<void>("self_update_install"),
  saveBackupOrder: (order: PriorityEntry[]) => invoke<PriorityEntry[]>("save_backup_order", { order }),
};

/** Tauri rejects with the command's error text; anything else is shown as is. */
export function errorText(cause: unknown): string {
  if (typeof cause === "string") return rustText(cause);
  if (cause instanceof Error) return rustText(cause.message);
  return String(cause);
}
