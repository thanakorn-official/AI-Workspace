/** The Workspace page: give work, watch the agent tree do it, step in when needed. */
import { ArrowLeft, Check, Pause, Play, RotateCcw, Square, TriangleAlert, Undo2, Users } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { StoredEvent } from "../bindings/StoredEvent";
import { t } from "../i18n";
import { chooseCommandAgents, goHome, runAction, setAllowShell, setDraft, setRunTeams, startRun, undoRun, notify, useStore, NONE } from "../state/store";
import { Confirm, StatusChip, formatTime } from "../ui/common";
import { Activity, Runs } from "./ActivityPanel";
import { AgentTree } from "./AgentTree";
import { Home, projectName } from "./Home";
import { ProgressPanel } from "./ProgressPanel";
import { buildProgress } from "./progress-model";
import { rustText } from "../i18n/rust-text";
import { Inspector } from "./Inspector";
import { MemoryPanel } from "./MemoryPanel";
import { someAgentRunsCommands } from "./run-commands";
import { Burger, Select } from "../ui/Select";

/** Which teams the next run may use. Only the agents on the chosen teams take work. */
function TeamPicker({ disabled }: { disabled: boolean }) {
  const teams = useStore((state) => state.teams).filter((team) => team.enabled);
  const chosen = useStore((state) => state.runTeams).filter((id) => teams.some((team) => team.id === id));
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  const toggle = (id: string) => setRunTeams(chosen.includes(id) ? chosen.filter((item) => item !== id) : [...chosen, id]);
  const label =
    chosen.length === 0 ? t("workspace.teamsNone")
    : chosen.length === 1 ? (teams.find((team) => team.id === chosen[0])?.name ?? "")
    : t("workspace.teamsMany", { count: chosen.length });
  return (
    <div className="team-picker" ref={box} data-empty={chosen.length === 0 || undefined}>
      <span>{t("workspace.teamsLabel")}</span>
      <button type="button" className="team-picker-button" aria-haspopup="listbox" aria-expanded={open} disabled={disabled} onClick={() => setOpen(!open)}>
        <Users size={14} aria-hidden="true" />
        <span className="team-picker-label">{label}</span>
        <Burger />
      </button>
      {open && (
        <div className="team-picker-list" role="listbox" aria-multiselectable="true" aria-label={t("workspace.teamsLabel")}>
          <p className="ui-select-title" aria-hidden="true">{t("workspace.teamsLabel")}</p>
          {teams.length === 0 && <p className="hint">{t("workspace.teamsEmpty")}</p>}
          {teams.map((team) => (
            <button key={team.id} type="button" role="option" aria-selected={chosen.includes(team.id)} onClick={() => toggle(team.id)}>
              <span className="team-picker-check" aria-hidden="true">{chosen.includes(team.id) && <Check size={13} />}</span>
              <span className="team-picker-name">{team.name}</span>
              <span className="hint">{team.levels.reduce((sum, level) => sum + level.agentIds.length, 0)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function CommandBar() {
  const project = useStore((state) => state.project);
  const engineProblem = useStore((state) => state.overview?.engineProblem ?? null);
  const workflows = useStore((state) => state.workflows);
  const draft = useStore((state) => state.draft);
  const [requirement, setRequirement] = useState("");
  const allowShell = useStore((state) => state.allowShell);
  const runTeams = useStore((state) => state.runTeams);
  const teams = useStore((state) => state.teams);
  const agents = useStore((state) => state.agents);
  const [workflowId, setWorkflowId] = useState("");
  const [sending, setSending] = useState(false);
  const blocked = !project || engineProblem !== null;
  const chosen = workflows.some((workflow) => workflow.id === workflowId) ? workflowId : "";
  // A plan from the Orchestrator needs teams to hand the work to; a workflow's steps name their own agents.
  const teamsChosen = teams.some((team) => team.enabled && runTeams.includes(team.id));
  const needsTeam = chosen === "" && !teamsChosen;
  // The option alone gives nobody commands: an agent also needs the tool, and a workflow's steps never have it.
  const commandsIdle = allowShell && !blocked && !needsTeam && (chosen !== "" || !someAgentRunsCommands(agents, teams, runTeams));

  // A task suggested in Instant Chat lands here for the user to check and start.
  useEffect(() => {
    if (draft === null) return;
    setRequirement(draft);
    setDraft(null);
    document.getElementById("requirement")?.focus();
  }, [draft]);

  const submit = async () => {
    if (blocked || sending || needsTeam || requirement.trim() === "") return;
    setSending(true);
    const started = await startRun(requirement, allowShell, chosen || null, runTeams.filter((id) => teams.some((team) => team.enabled && team.id === id)));
    setSending(false);
    if (started) {
      setRequirement("");
    }
  };

  return (
    <form className="command-bar" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <div className="command-input">
        <label htmlFor="requirement" className="visually-hidden">{t("workspace.requirementLabel")}</label>
        <textarea
          id="requirement"
          rows={2}
          value={requirement}
          maxLength={20_000}
          disabled={blocked}
          placeholder={blocked && engineProblem ? engineProblem : t("workspace.requirementPlaceholder")}
          onChange={(event) => setRequirement(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        <div className="command-options">
          <label className="plan-picker">
            <span>{t("workspace.planWith")}</span>
            <Select value={chosen} disabled={blocked} onChange={(event) => setWorkflowId(event.target.value)}>
              <option value="">{t("workspace.planOrchestrator")}</option>
              {workflows.map((workflow) => (
                <option key={workflow.id} value={workflow.id}>{t("workspace.planWorkflow", { name: workflow.name })}</option>
              ))}
            </Select>
          </label>
          {chosen === "" && <TeamPicker disabled={blocked} />}
          <label className="check">
            <input type="checkbox" checked={allowShell} disabled={blocked} onChange={(event) => setAllowShell(event.target.checked)} />
            {t("workspace.allowShell")}
          </label>
          <span className="hint">{needsTeam ? t("workspace.teamsNeeded") : t("workspace.sendHint")}</span>
          <button type="submit" className="button-primary" disabled={blocked || sending || needsTeam || requirement.trim() === ""}>
            <Play size={15} aria-hidden="true" />
            {sending ? t("workspace.starting") : t("workspace.run")}
          </button>
        </div>
        {commandsIdle && (
          <div className="command-warning" role="status">
            <TriangleAlert size={15} aria-hidden="true" />
            <p>{t(chosen !== "" ? "workspace.commandsWorkflow" : "workspace.commandsNobody")}</p>
            {chosen === "" && <button type="button" onClick={() => chooseCommandAgents(requirement)}>{t("workspace.commandsChoose")}</button>}
          </div>
        )}
      </div>
    </form>
  );
}

/** The detail of the newest run-status event, for a run that failed with no failed task. */
function lastRunNote(events: readonly StoredEvent[]): string {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const payload = events[index]?.payload as { type?: unknown; detail?: unknown } | null;
    if (payload?.type === "run_status" && typeof payload.detail === "string" && payload.detail.trim() !== "") return rustText(payload.detail);
  }
  return "";
}

function RunBar() {
  const detail = useStore((state) => state.detail);
  const summary = useStore((state) => state.runs.find((run) => run.id === state.runId) ?? null);
  const [asking, setAsking] = useState<"undo" | "stop" | null>(null);
  if (!summary && !detail) return null;
  const session = detail?.session ?? null;
  const status = session?.status ?? summary?.status ?? "idle";
  const running = detail?.running ?? false;
  const imported = summary?.source !== undefined && summary.source !== "noah";
  const stoppable = !running && ["idle", "paused", "blocked"].includes(status);
  const canUndo = !running && session?.checkpointRef != null;
  const tasks = detail?.tasks ?? [];
  const counts = buildProgress(tasks, []).counts;
  const tally = tasks.length === 0 ? "" : [
    counts.passed > 0 ? `${counts.passed} ${t("progress.passed")}` : "",
    counts.working > 0 ? `${counts.working} ${t("progress.working")}` : "",
    counts.failed > 0 ? `${counts.failed} ${t("progress.failed")}` : "",
    counts.waiting > 0 ? `${counts.waiting} ${t("progress.waiting")}` : "",
  ].filter(Boolean).join(" · ");
  // Why the run stopped, in the run's own words: the first failed task's reason, else the run's last note.
  const failedTask = tasks.find((task) => task.status === "failed" && task.detail.trim() !== "");
  const why = status === "failed" && !running ? (failedTask ? `${failedTask.task.title}: ${rustText(failedTask.detail)}` : lastRunNote(detail?.events ?? [])) : "";

  const confirm = async () => {
    const action = asking;
    setAsking(null);
    if (action === "stop") await runAction("stop");
    if (action === "undo") {
      notify("info", t("run.undoing"));
      const count = await undoRun();
      if (count !== undefined) notify("info", t("run.undone", { count }));
    }
  };

  return (
    <div className="run-bar">
      <div className="run-title">
        <StatusChip status={running && status === "paused" ? "executing" : status} />
        <p title={summary?.requirement ?? session?.requirement}>{summary?.requirement ?? session?.requirement}</p>
        <span className="hint">{formatTime(summary?.createdAt ?? session?.createdAt)}</span>
        {imported && <span className="tag">{t("run.imported")}</span>}
        {tally && <span className="run-tally" aria-label={t("progress.summary")}>{tally}</span>}
      </div>
      {why && <p className="run-why" data-tone="danger">{why}</p>}
      {!imported && (
        <div className="run-actions">
          {running && (
            <>
              <button type="button" onClick={() => void runAction("pause")}><Pause size={15} aria-hidden="true" />{t("run.pause")}</button>
              <button type="button" onClick={() => void runAction("pauseNow")}><Pause size={15} aria-hidden="true" />{t("run.pauseNow")}</button>
            </>
          )}
          {stoppable && (
            <button type="button" className="button-primary" onClick={() => void runAction("resume")}><Play size={15} aria-hidden="true" />{t("run.resume")}</button>
          )}
          {status === "failed" && !running && (
            <button type="button" className="button-primary" onClick={() => void runAction("retry")}><RotateCcw size={15} aria-hidden="true" />{t("run.retry")}</button>
          )}
          {(running || stoppable) && (
            <button type="button" onClick={() => setAsking("stop")}><Square size={14} aria-hidden="true" />{t("run.stop")}</button>
          )}
          {canUndo && (
            <button type="button" onClick={() => setAsking("undo")}><Undo2 size={15} aria-hidden="true" />{t("run.undo")}</button>
          )}
        </div>
      )}
      <Confirm
        open={asking !== null}
        title={asking === "undo" ? t("run.undoTitle") : t("run.stopTitle")}
        confirmLabel={asking === "undo" ? t("run.undoConfirm") : t("run.stopConfirm")}
        danger
        onConfirm={() => void confirm()}
        onCancel={() => setAsking(null)}
      >
        <p>{asking === "undo" ? t("run.undoBody") : t("run.stopBody")}</p>
      </Confirm>
    </div>
  );
}

const TABS = ["tree", "progress", "activity", "runs", "details", "memory"] as const;
type Tab = (typeof TABS)[number];

/** The project's views, one at a time, right under its name. */
function ProjectTabs({ tab, onTab }: { tab: Tab; onTab: (tab: Tab) => void }) {
  const runCount = useStore((state) => state.runs.length);
  const labels: Record<Tab, string> = {
    tree: t("workspace.tabTree"),
    progress: t("progress.tab"),
    activity: t("activity.tab"),
    runs: t("runs.tab", { count: runCount }),
    details: t("workspace.tabDetails"),
    memory: t("workspace.tabMemory"),
  };
  return (
    <div className="tabs project-tabs" role="tablist" aria-label={t("workspace.tabsLabel")}>
      {TABS.map((item) => (
        <button key={item} type="button" role="tab" id={`tab-${item}`} aria-selected={tab === item} aria-controls={`panel-${item}`} onClick={() => onTab(item)}>
          {labels[item]}
        </button>
      ))}
    </div>
  );
}

function TabPanel({ name, tab, children }: { name: Tab; tab: Tab; children: ReactNode }) {
  return (
    <div className="main-tab" role="tabpanel" id={`panel-${name}`} aria-labelledby={`tab-${name}`} hidden={tab !== name}>
      {children}
    </div>
  );
}

/** What the tabs show. All of it stays mounted, so the tree keeps its zoom and position, Activity
 * keeps following new lines, and notes being written in Memory are not lost. */
function MainPanel({ selected, onSelect, tab, onTab }: { selected: string | null; onSelect: (id: string | null) => void; tab: Tab; onTab: (tab: Tab) => void }) {
  const showTask = (taskId: string) => onSelect(`task:${taskId}`);
  return (
    <section className="main-panel">
      <TabPanel name="tree" tab={tab}><AgentTree selected={selected} onSelect={onSelect} /></TabPanel>
      <TabPanel name="progress" tab={tab}><ProgressPanel onSelectTask={showTask} /></TabPanel>
      <TabPanel name="activity" tab={tab}><Activity visible={tab === "activity"} onSelectTask={showTask} /></TabPanel>
      <TabPanel name="runs" tab={tab}><Runs onOpen={() => onTab("tree")} /></TabPanel>
      <TabPanel name="details" tab={tab}><Inspector selected={selected} /></TabPanel>
      <TabPanel name="memory" tab={tab}><MemoryPanel /></TabPanel>
    </section>
  );
}

/** The open project's name, with the way back to Home. */
function ProjectBar() {
  const project = useStore((state) => state.project);
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  if (!project) return null;
  return (
    <div className="project-bar">
      <button type="button" className="back" onClick={goHome}><ArrowLeft size={15} aria-hidden="true" />{t("home.back")}</button>
      <h1>{projectName(projects, project)}</h1>
      <span className="hint mono path" title={project}>{project}</span>
    </div>
  );
}

export function WorkspacePage() {
  const inProject = useStore((state) => state.inProject);
  const project = useStore((state) => state.project);
  const [selected, setSelected] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("tree");
  // Picking something opens its details; clicking the tree's empty space only clears the pick.
  const select = (id: string | null) => {
    setSelected(id);
    if (id !== null) setTab("details");
  };

  if (!inProject || !project) return <Home />;
  return (
    <div className="workspace">
      <ProjectBar />
      <ProjectTabs tab={tab} onTab={setTab} />
      <RunBar />
      <MainPanel selected={selected} onSelect={select} tab={tab} onTab={setTab} />
      <CommandBar />
    </div>
  );
}
