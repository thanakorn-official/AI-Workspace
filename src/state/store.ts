/**
 * The one app store. Pages read it with useStore(selector) and change it only through the actions
 * below, which call Rust and then put the answer here. Live engine events update the open run.
 */
import { listen } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";
import { api, CHAT_EVENT, ENGINE_EVENT, errorText, PCS_EVENT, RUN_ERROR_EVENT, SELF_UPDATE_EVENT, type ChatStreamEvent, type RunErrorEvent, type SelfUpdate } from "../api";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { Team } from "../bindings/Team";
import type { ChatMessage } from "../bindings/ChatMessage";
import type { EngineEvent } from "../bindings/EngineEvent";
import type { GroupPolicy } from "../bindings/GroupPolicy";
import type { NoahProgram } from "../bindings/NoahProgram";
import type { Overview } from "../bindings/Overview";
import type { Pcs } from "../bindings/Pcs";
import type { Prefer } from "../bindings/Prefer";
import type { ProjectSharing } from "../bindings/ProjectSharing";
import type { RunDetail } from "../bindings/RunDetail";
import type { ProviderId } from "../bindings/ProviderId";
import type { SessionSummary } from "../bindings/SessionSummary";
import type { WorkflowDefinition } from "../bindings/WorkflowDefinition";
import type { WorkflowIssue } from "../bindings/WorkflowIssue";
import { setLanguage as setDictionary, language as savedLanguage, t, type Language } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { pullSummary } from "../pcs/pull-model";
import { ALL_AGENTS } from "../workspace/run-commands";

export const CLIS: readonly ProviderId[] = ["claude_code", "codex_cli", "antigravity"];
export const isCli = (id: string): id is ProviderId => (CLIS as readonly string[]).includes(id);
export type Page = "workspace" | "pcs" | "chat" | "agents" | "accounts" | "tokens" | "settings";
export type Theme = "auto" | "light" | "dark";
export type SettingsSection = "appearance" | "updates" | "data" | "about";
/** The pages of an open project, in the order of its menu. */
export const PROJECT_VIEWS = ["overview", "workflow", "tasks", "history", "files", "knowledge", "usage"] as const;
export type ProjectView = (typeof PROJECT_VIEWS)[number];
/** The two sides some of them have. */
export interface ViewSides {
  workflow: "tree" | "list";
  history: "activity" | "runs";
  knowledge: "notes" | "memory";
}
export type AgentsTab = "agents" | "teams" | "workflows";

export interface Notice {
  kind: "error" | "info";
  text: string;
}

/** Files two PCs changed in the same place, waiting for the user to pick a version. */
export interface Clash {
  project: string;
  pc: string;
  files: string[];
}

export interface State {
  page: Page;
  /** Kept here so changing the language, which redraws every page, keeps the user in place. */
  settingsSection: SettingsSection;
  agentsTab: AgentsTab;
  language: Language;
  theme: Theme;
  overview: Overview | null;
  loadError: string | null;
  project: string | null;
  /** Workspace: false shows Home (the project list), true shows the open project. */
  inProject: boolean;
  view: ProjectView;
  sides: ViewSides;
  /** The box, task or agent whose details are open beside the page; a node id of the tree. */
  picked: string | null;
  /** The floating Instant Chat, opened from the logo. */
  chatOpen: boolean;
  /** "Let agents run commands": used by a new run and by Retry. */
  allowShell: boolean;
  /** The teams chosen for the next run; only their agents take work. Every agent until the user says otherwise. */
  runTeams: string[];
  runs: SessionSummary[];
  /** False until the open project's runs were read, so that "no runs yet" is said only when it is so. */
  runsRead: boolean;
  runId: string | null;
  detail: RunDetail | null;
  /** The latest text each working agent printed, by task id ("orchestrator" while planning). */
  live: Record<string, string>;
  /** The tool each task's agent has started and not finished, by task (or "orchestrator"). */
  working: Record<string, { tool: string; subject: string }>;
  agents: AgentDefinition[];
  teams: Team[];
  orchestrator: AgentDefinition | null;
  policies: GroupPolicy[];
  /** The current project's workflows. */
  workflows: WorkflowDefinition[];
  /** The CLI that answers in the chat. */
  chatCli: ProviderId;
  /** The messages of the current project's chat. */
  chat: ChatMessage[];
  chatSending: boolean;
  /** The answer being written, as far as it has arrived. */
  chatStream: string;
  /** Text handed to the command bar (from a chat suggestion); the bar takes it and clears it. */
  draft: string | null;
  notice: Notice | null;
  /** This PC among the user's PCs. */
  pcs: Pcs | null;
  /** How the open project compares with the other PCs; `null` until they were asked. */
  sharing: ProjectSharing | null;
  /** A project is being brought up to date. */
  pulling: boolean;
  clash: Clash | null;
  /** A newer version of AI Workspace itself. */
  selfUpdate: SelfUpdate;
}

/**
 * What is kept of a call's live output. Generous, because the Inspector reads the answer's JSON from its
 * start: cut in the middle, the rest would show as raw text.
 */
const LIVE_LIMIT = 200_000;

function savedRunTeams(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem("noah.runTeams") ?? `["${ALL_AGENTS}"]`);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function savedTheme(): Theme {
  const value = localStorage.getItem("noah.theme");
  return value === "light" || value === "dark" ? value : "auto";
}

function savedCli(): ProviderId {
  const value = localStorage.getItem("noah.chat.provider") ?? "";
  return isCli(value) ? value : "claude_code";
}

let state: State = {
  page: "workspace",
  settingsSection: "appearance",
  agentsTab: "agents",
  language: savedLanguage(),
  theme: savedTheme(),
  overview: null,
  loadError: null,
  project: localStorage.getItem("noah.project"),
  inProject: false,
  view: "workflow",
  sides: { workflow: localStorage.getItem("noah.workflowSide") === "list" ? "list" : "tree", history: "activity", knowledge: "notes" },
  picked: null,
  chatOpen: false,
  allowShell: false,
  runTeams: savedRunTeams(),
  runs: [],
  runsRead: false,
  runId: null,
  detail: null,
  live: {},
  working: {},
  agents: [],
  teams: [],
  orchestrator: null,
  policies: [],
  workflows: [],
  chatCli: savedCli(),
  chat: [],
  chatSending: false,
  chatStream: "",
  draft: null,
  notice: null,
  pcs: null,
  sharing: null,
  pulling: false,
  clash: null,
  selfUpdate: { step: "idle" },
};

const listeners = new Set<() => void>();

export function getState(): State {
  return state;
}

function set(patch: Partial<State>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Selectors return this for "no items", never a fresh `[]`: a new array on each read makes React re-render forever. */
export const NONE: readonly never[] = Object.freeze([]);

export function useStore<T>(selector: (state: State) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state));
}

export function notify(kind: Notice["kind"], text: string): void {
  set({ notice: { kind, text } });
}

export function dismissNotice(): void {
  set({ notice: null });
}

/** Runs an action and shows its error, if any, as a notice. */
export async function attempt<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (cause) {
    notify("error", errorText(cause));
    return undefined;
  }
}

// ----- appearance and navigation

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
}

export function setTheme(theme: Theme): void {
  localStorage.setItem("noah.theme", theme);
  applyTheme(theme);
  set({ theme });
}

export function setLanguage(language: Language): void {
  setDictionary(language);
  set({ language });
}

export function go(page: Page): void {
  set({ page });
}

export function openSettings(section: SettingsSection): void {
  set({ settingsSection: section });
}

export function openAgentsTab(tab: AgentsTab): void {
  set({ agentsTab: tab });
}

/** A page of the open project; `side` when it has two. */
export function openView(view: ProjectView, side?: Partial<ViewSides>): void {
  if (side?.workflow) localStorage.setItem("noah.workflowSide", side.workflow);
  set({ page: "workspace", inProject: state.project !== null, view, ...(side && { sides: { ...state.sides, ...side } }) });
}

/** Opens or closes the details beside the page. */
export function pick(id: string | null): void {
  set({ picked: id });
}

/** The Teams tab of the Agents page. */
export function openTeams(): void {
  set({ page: "agents", agentsTab: "teams" });
}

// ----- loading

export async function loadOverview(): Promise<void> {
  try {
    const overview = await api.appOverview();
    const known = overview.projects.some((project) => project.path === state.project);
    const project = known ? state.project : (overview.projects[0]?.path ?? null);
    set({ overview, loadError: null, project });
    if (project) localStorage.setItem("noah.project", project);
  } catch (cause) {
    set({ loadError: errorText(cause) });
  }
}

export async function loadTeam(): Promise<void> {
  const [agents, orchestrator, policies, teams] = await Promise.all([api.listAgents(), api.getOrchestrator(), api.groupPolicies(), api.listTeams()]);
  set({ agents, orchestrator, policies, teams });
}

export async function loadRuns(): Promise<void> {
  const project = state.project;
  if (!project) {
    set({ runs: [] });
    return;
  }
  const runs = await api.listRuns(project);
  if (state.project === project) set({ runs, runsRead: true });
}

export async function loadDetail(): Promise<void> {
  const id = state.runId;
  if (!id) {
    set({ detail: null });
    return;
  }
  const detail = await api.runDetail(id);
  if (state.runId === id) set({ detail });
}

/** `also` changes in the same step as the messages. */
async function loadChat(also: Partial<State> = {}): Promise<void> {
  const project = state.project;
  const chat = project ? await api.chatHistory(project) : [];
  set(state.project === project ? { ...also, chat } : also);
}

/** Things that belong to the current project besides its runs, and the chat. */
async function loadProjectData(): Promise<void> {
  const project = state.project;
  const [workflows] = await Promise.all([project ? api.listWorkflows(project) : [], loadChat()]);
  if (state.project === project) set({ workflows });
}

export async function init(): Promise<void> {
  applyTheme(state.theme);
  await loadOverview();
  await attempt(loadTeam);
  await attempt(loadRuns);
  await attempt(loadProjectData);
  const first = state.runs[0];
  if (first) await selectRun(first.id);
  await listen<SelfUpdate>(SELF_UPDATE_EVENT, (event) => set({ selfUpdate: event.payload }));
  const selfUpdate = await attempt(() => api.selfUpdateState());
  if (selfUpdate) set({ selfUpdate });
  await listen<EngineEvent>(ENGINE_EVENT, (event) => onEngineEvent(event.payload));
  await listen(PCS_EVENT, () => void loadPcs());
  await attempt(loadPcs);
  await listen<RunErrorEvent>(RUN_ERROR_EVENT, (event) => {
    notify("error", rustText(event.payload.message));
    scheduleRefresh(event.payload.sessionId);
  });
  await listen<ChatStreamEvent>(CHAT_EVENT, (event) => {
    if (event.payload.project === state.project && state.chatSending) set({ chatStream: event.payload.text });
  });
}

// ----- projects and runs

export async function selectProject(path: string): Promise<void> {
  localStorage.setItem("noah.project", path);
  set({ project: path, picked: null, runId: null, detail: null, live: {}, working: {}, runs: [], runsRead: false, workflows: [], chat: [], chatStream: "", sharing: null });
  await attempt(loadRuns);
  await attempt(loadProjectData);
  const first = state.runs[0];
  if (first) await selectRun(first.id);
}

export async function pickProject(): Promise<void> {
  const project = await attempt(() => api.pickProjectFolder());
  if (!project) return;
  await loadOverview();
  await selectProject(project.path);
  set({ inProject: true, view: "workflow" });
}

/** Takes projects off Home; their folders and run history stay. */
export async function removeProjects(paths: string[]): Promise<boolean> {
  const left = await attempt(() => api.removeProjects(paths));
  if (!left) return false;
  await loadOverview();
  return true;
}

export async function renameProject(path: string, name: string): Promise<boolean> {
  if (!(await attempt(() => api.renameProject(path, name)))) return false;
  await loadOverview();
  return true;
}

/** Moves the project's folder to the Recycle Bin and takes it off Home. */
export async function trashProject(path: string): Promise<boolean> {
  if (!(await attempt(() => api.trashProject(path)))) return false;
  if (state.project === path) set({ project: null, inProject: false });
  await loadOverview();
  return true;
}

export async function revealProject(path: string): Promise<void> {
  await attempt(() => api.revealProject(path));
}

/** Opens a project from Home. */
export async function openProject(path: string): Promise<void> {
  set({ page: "workspace", inProject: true, view: "workflow", picked: null });
  if (path !== state.project) await selectProject(path);
  await attempt(() => api.markProjectOpened(path));
  await loadOverview();
}

/** The sidebar's Workspace always shows the list of projects. */
export function openWorkspaceHome(): void {
  set({ page: "workspace", inProject: false });
  void loadOverview();
}

export function goHome(): void {
  set({ inProject: false });
  void loadOverview();
}

export async function selectRun(id: string): Promise<void> {
  set({ runId: id, picked: null, detail: null, live: {}, working: {} });
  await attempt(loadDetail);
}

export async function startRun(requirement: string, allowShell: boolean, workflowId: string | null = null, teams: string[] = state.runTeams): Promise<boolean> {
  const project = state.project;
  if (!project) return false;
  const id = await attempt(() => api.startRun(project, requirement, allowShell, workflowId, teams));
  if (!id) return false;
  await attempt(loadRuns);
  await selectRun(id);
  return true;
}

export async function runAction(action: "pause" | "pauseNow" | "resume" | "retry" | "stop"): Promise<void> {
  const id = state.runId;
  if (!id) return;
  await attempt(async () => {
    if (action === "pause" || action === "pauseNow") await api.pauseRun(id, action === "pauseNow");
    if (action === "resume") await api.resumeRun(id);
    if (action === "retry") await api.retryRun(id, state.allowShell);
    if (action === "stop") await api.stopRun(id);
  });
  scheduleRefresh(id);
}

export async function undoRun(): Promise<number | undefined> {
  const id = state.runId;
  if (!id) return undefined;
  const changes = await attempt(() => api.undoRun(id));
  scheduleRefresh(id);
  return changes?.length;
}

// ----- the user's PCs

export async function loadPcs(): Promise<void> {
  set({ pcs: await api.pcs() });
}

/** Counts the questions about the open project and what makes their answers old, such as a pull. */
let asked = 0;

/** Asks the other PCs how their copy of the open project compares. Quiet: it runs in the background. */
export async function loadSharing(): Promise<void> {
  if (!state.pulling) await compare();
}

async function compare(): Promise<void> {
  const project = state.project;
  if (!project) return;
  const question = ++asked;
  try {
    const sharing = await api.projectSharing(project);
    // An answer from before a pull would offer the same pull again.
    if (state.project === project && question === asked) set({ sharing });
  } catch {
    // The next look tries again; a pull says what is wrong.
  }
}

export async function shareProject(project: string, on: boolean): Promise<void> {
  await attempt(() => api.shareProject(project, on));
  if (project === state.project) await loadSharing();
}

/** The one button: takes over what is new on the other PCs. False when the user has to act first. */
export async function pullProject(project: string, prefer: Prefer | null = null): Promise<boolean> {
  if (state.pulling) return false;
  asked++;
  set({ pulling: true });
  const result = await attempt(() => api.pullProject(project, prefer));
  // A clash is asked about in its own dialog; anything that did come first is still said.
  if (result && (!result.clash || result.pulled.length > 0)) {
    const { kind, text } = pullSummary(result);
    notify(kind, text);
  }
  // Until the others have answered, the button would offer what just came.
  if (project === state.project && !result?.clash) await compare();
  set({ pulling: false, clash: result?.clash ? { project, ...result.clash } : null });
  if (!result) return false;
  if (result.clash) void loadSharing();
  return !result.clash && result.problems.length === 0;
}

export function closeClash(): void {
  set({ clash: null });
}

/** Makes a new folder from another PC's project. */
export async function takeProject(pc: string, id: string): Promise<void> {
  const path = await attempt(() => api.takeProject(pc, id));
  if (!path) return;
  await loadOverview();
  notify("info", t("pcs.taken", { path }));
}

/** Says that a folder here and a project there are the same one, then brings it up to date. */
export async function joinProject(project: string, id: string): Promise<void> {
  const joined = await attempt(async () => {
    await api.joinProject(project, id);
    return true;
  });
  if (joined) await pullProject(project);
}

export async function undoPull(project: string): Promise<void> {
  if (state.pulling) return;
  asked++;
  set({ pulling: true });
  const files = await attempt(() => api.undoPull(project));
  if (files !== undefined) notify("info", t("sync.undone", { files }));
  if (project === state.project) await compare();
  set({ pulling: false });
}

// ----- live events

let refreshTimer: number | undefined;
let refreshAt = Infinity;

/** Reads the run again soon. Steps come in quick succession, so they may wait longer than a status. */
function scheduleRefresh(sessionId: string, wait = 120): void {
  const at = Date.now() + wait;
  if (at >= refreshAt) return;
  window.clearTimeout(refreshTimer);
  refreshAt = at;
  refreshTimer = window.setTimeout(() => {
    refreshAt = Infinity;
    void attempt(loadRuns);
    if (state.runId === sessionId) void attempt(loadDetail);
  }, wait);
}

function setWorking(key: string, tool: { tool: string; subject: string } | null): void {
  if (tool === null && !(key in state.working)) return;
  const { [key]: _done, ...others } = state.working;
  set({ working: tool ? { ...others, [key]: tool } : others });
}

function onEngineEvent(event: EngineEvent): void {
  if (event.type === "agent" && event.event.type === "text") {
    if (event.session_id !== state.runId) return;
    const key = event.task_id ?? "orchestrator";
    const text = ((state.live[key] ?? "") + event.event.text).slice(-LIVE_LIMIT);
    set({ live: { ...state.live, [key]: text } });
    return;
  }
  if (event.session_id === state.runId) {
    if (event.type === "agent") {
      const { event: did, task_id: task } = event;
      setWorking(task ?? "orchestrator", did.type === "working" ? { tool: did.tool, subject: did.subject } : null);
      if (did.type === "working") return;
    } else if (event.type === "task_status") {
      setWorking(event.task_id, null);
    }
  }
  if (event.type === "agent") {
    if (event.event.type !== "working") scheduleRefresh(event.session_id, 400);
    return;
  }
  scheduleRefresh(event.session_id);
}

// ----- the team the open run uses

let teamCache: { agents: readonly AgentDefinition[]; steps: readonly AgentDefinition[]; team: AgentDefinition[] } | null = null;

/**
 * The agents to show for the open run: the agent list plus, in a workflow run, the agents of its
 * steps. Cached, so the selector returns the same array until either list changes.
 */
export function selectTeam(current: State): readonly AgentDefinition[] {
  const steps = current.detail?.stepAgents ?? NONE;
  if (steps.length === 0) return current.agents;
  if (teamCache?.agents !== current.agents || teamCache.steps !== steps) {
    teamCache = { agents: current.agents, steps, team: [...current.agents, ...steps] };
  }
  return teamCache.team;
}

/** The accounts that worked in the open run, as one text: the same text means nothing changed. */
export function selectNames(current: State): string {
  const names = new Set<string>();
  for (const { payload } of current.detail?.events ?? NONE) {
    const event = payload as Partial<Extract<EngineEvent, { type: "account" }>> | null;
    if (event?.type === "account" && event.provider && event.account) names.add(`${t(`provider.${event.provider}`)} ${event.account}`);
  }
  return [...names].join(", ");
}

// ----- workflows

export async function loadWorkflows(): Promise<void> {
  const project = state.project;
  if (!project) return;
  const workflows = await api.listWorkflows(project);
  if (state.project === project) set({ workflows });
}

/** Saves a workflow of the current project and returns its problems; `undefined` if saving failed. */
export async function saveWorkflow(workflow: WorkflowDefinition): Promise<WorkflowIssue[] | undefined> {
  const project = state.project;
  if (!project) return undefined;
  const issues = await attempt(() => api.saveWorkflow(project, workflow));
  if (issues) await attempt(loadWorkflows);
  return issues;
}

export async function deleteWorkflow(id: string): Promise<boolean> {
  const project = state.project;
  if (!project) return false;
  const done = await attempt(async () => {
    await api.deleteWorkflow(project, id);
    return true;
  });
  await attempt(loadWorkflows);
  return done === true;
}

// ----- Instant Chat

export async function sendChat(text: string, cli: ProviderId, model: string, shareProject: boolean): Promise<boolean> {
  const project = state.project;
  if (state.chatSending || !project) return false;
  const shown: ChatMessage = { id: `pending-${Date.now()}`, role: "user", text, meta: {}, createdAt: new Date().toISOString() };
  set({ chat: [...state.chat, shown], chatSending: true, chatStream: "" });
  try {
    await api.chatSend(project, text, cli, model, shareProject);
    return true;
  } catch (cause) {
    notify("error", errorText(cause));
    return false;
  } finally {
    // In one step, so the answer being written gives way to the saved one and is never gone in between.
    const done = { chatSending: false, chatStream: "" };
    await attempt(() => loadChat(done));
    if (state.chatSending) set(done);
  }
}

export async function stopChat(): Promise<void> {
  await attempt(() => api.chatCancel());
}

export async function clearChat(): Promise<void> {
  const project = state.project;
  if (project) await attempt(() => api.chatClear(project));
  await attempt(loadChat);
}

/** Switches who answers. The conversation goes on: the next one gets the messages so far. */
export function setChatCli(chatCli: ProviderId): void {
  localStorage.setItem("noah.chat.provider", chatCli);
  set({ chatCli });
}

/** Opens NOAH, which connects AI providers, or the program that does the rest: Chat, or Cast for other PCs. */
export async function openNoahProgram(program: NoahProgram): Promise<void> {
  const opened = await attempt(() => api.openNoahProgram(program));
  if (opened === "noah") notify("info", t("noah.install", { program: program === "cast" ? "Cast" : "Chat" }));
  if (opened === "page") notify("info", t("noah.getNoah"));
}

export function setDraft(draft: string | null): void {
  set({ draft });
}

/** A task Instant Chat suggested: it goes to the open project's command bar to check and start. */
export function applySuggestion(text: string): void {
  set({ draft: text, page: "workspace", inProject: state.project !== null, view: "workflow", chatOpen: false });
}

/** To the Agents page to let some run commands. The request typed so far waits in the command bar. */
export function chooseCommandAgents(requirement: string): void {
  set({ draft: requirement.trim() === "" ? null : requirement, page: "agents", agentsTab: "agents" });
  notify("info", t("workspace.commandsHow"));
}

export function setRunTeams(runTeams: string[]): void {
  localStorage.setItem("noah.runTeams", JSON.stringify(runTeams));
  set({ runTeams });
}

export function setAllowShell(allowShell: boolean): void {
  set({ allowShell });
}

export function setChatOpen(chatOpen: boolean): void {
  set({ chatOpen });
}

// ----- team

export function setAgents(agents: AgentDefinition[]): void {
  set({ agents });
}

export function setTeams(teams: Team[]): void {
  set({ teams });
}

export function setOrchestrator(orchestrator: AgentDefinition): void {
  set({ orchestrator });
}

export function setPolicies(policies: GroupPolicy[]): void {
  set({ policies });
}
