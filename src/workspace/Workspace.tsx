/** An open project: its pages, the run they are about, the details of what is picked, and the box for the next task. */
import { useEffect, useState, type ReactNode } from "react";
import { api } from "../api";
import { t, type MessageKey } from "../i18n";
import { attempt, go, openView, pick, useStore, NONE, type ProjectView, type ViewSides } from "../state/store";
import { ProjectUsage } from "../tokens/ProjectUsage";
import { Activity, Runs } from "./ActivityPanel";
import { AgentTree } from "./AgentTree";
import { CommandBar } from "./CommandBar";
import { FirstHelp, FirstQuestion } from "./FirstTask";
import { GitPanel } from "./GitPanel";
import { GoStrip } from "./GoStrip";
import { Home, projectName } from "./Home";
import { Inspector } from "./Inspector";
import { ListView } from "./ListView";
import { MemoryPanel } from "./MemoryPanel";
import { Overview } from "./Overview";
import { ProgressPanel } from "./ProgressPanel";
import { RunHead } from "./RunHead";
import { SetupDialog, type SetupRequest } from "./SetupDialog";
import { SharedNotes } from "./SharedNotes";
import { TopBar } from "./TopBar";
import { nodeId } from "./tree-model";
import { viewAbout, viewName } from "./views";

type Panel = "overview" | "tree" | "list" | "progress" | "activity" | "runs" | "git" | "notes" | "memory" | "usage";

/** The pages with two sides, and what their switch says. */
const SIDES: { [View in keyof ViewSides]: ReadonlyArray<readonly [side: ViewSides[View], label: MessageKey]> } = {
  workflow: [["tree", "workspace.tabTree"], ["list", "workspace.tabList"]],
  history: [["activity", "activity.tab"], ["runs", "workspace.tabRuns"]],
  knowledge: [["notes", "notes.title"], ["memory", "workspace.tabMemory"]],
};

/** These pages are about the project, not about a run or the next task. */
const ALONE: readonly ProjectView[] = ["knowledge", "usage"];

const isTwoSided = (view: ProjectView): view is keyof ViewSides => view in SIDES;

function panelOf(view: ProjectView, sides: ViewSides): Panel {
  if (isTwoSided(view)) return sides[view];
  return view === "tasks" ? "progress" : view === "files" ? "git" : view;
}

function PanelBox({ name, open, children }: { name: Panel; open: Panel; children: ReactNode }) {
  const twoSided = Object.values(SIDES).some((sides) => sides.some(([side]) => side === name));
  return (
    <div className="main-tab" id={`panel-${name}`} hidden={open !== name} {...(twoSided && { role: "tabpanel", "aria-labelledby": `tab-${name}` })}>
      {children}
    </div>
  );
}

function SideSwitch({ view }: { view: keyof ViewSides }) {
  const side = useStore((state) => state.sides[view]);
  return (
    <div className="segmented" role="tablist" aria-label={viewName(view)}>
      {SIDES[view].map(([name, label]) => (
        <button key={name} type="button" role="tab" id={`tab-${name}`} aria-selected={side === name} aria-controls={`panel-${name}`} onClick={() => openView(view, { [view]: name })}>{t(label)}</button>
      ))}
    </div>
  );
}

/** The open page. Nearly all of them stay mounted, so the tree keeps its zoom and position, Activity
 * keeps following new lines, and notes being written in Memory are not lost. */
function MainPanel({ view, panel, onSetup }: { view: ProjectView; panel: Panel; onSetup: () => void }) {
  const picked = useStore((state) => state.picked);
  const showTask = (taskId: string) => pick(nodeId.task(taskId));
  return (
    <section className="main-panel" aria-label={viewName(view)}>
      <header className="view-head">
        <h2>{viewName(view)}</h2>
        <p className="hint">{viewAbout(view)}</p>
        {isTwoSided(view) && <SideSwitch view={view} />}
      </header>
      <PanelBox name="overview" open={panel}><Overview onSetup={onSetup} /></PanelBox>
      <PanelBox name="tree" open={panel}><AgentTree selected={picked} onSelect={pick} /></PanelBox>
      <PanelBox name="list" open={panel}><ListView selected={picked} onSelect={pick} /></PanelBox>
      <PanelBox name="progress" open={panel}><ProgressPanel onSelectTask={showTask} /></PanelBox>
      <PanelBox name="activity" open={panel}><Activity visible={panel === "activity"} onSelectTask={showTask} /></PanelBox>
      <PanelBox name="runs" open={panel}><Runs onOpen={() => openView("workflow")} /></PanelBox>
      <PanelBox name="git" open={panel}><GitPanel visible={panel === "git"} /></PanelBox>
      <PanelBox name="notes" open={panel}><SharedNotes /></PanelBox>
      <PanelBox name="memory" open={panel}><MemoryPanel /></PanelBox>
      <PanelBox name="usage" open={panel}>{panel === "usage" && <ProjectUsage />}</PanelBox>
    </section>
  );
}

/** What is picked, beside the page. The X, Escape and a click on the tree's empty space close it. */
function Details() {
  const picked = useStore((state) => state.picked);
  useEffect(() => {
    if (picked === null) return;
    const close = (event: KeyboardEvent) => {
      // Whatever lies above the page closes first.
      if (event.key === "Escape" && !document.querySelector("dialog[open], .popover-panel, #floating-chat, [aria-expanded=true][aria-haspopup]")) pick(null);
    };
    // Before the listeners of those, which would have closed them by the time this one looks.
    document.addEventListener("keydown", close, true);
    return () => document.removeEventListener("keydown", close, true);
  }, [picked]);
  if (picked === null) return null;
  return (
    <aside className="details" id="panel-details" aria-label={t("inspector.label")}>
      <Inspector key={picked} selected={picked} onClose={() => pick(null)} />
    </aside>
  );
}

export function WorkspacePage() {
  const inProject = useStore((state) => state.inProject);
  const project = useStore((state) => state.project);
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const neverRan = useStore((state) => state.runsRead && state.runs.length === 0 && state.detail === null);
  const view = useStore((state) => state.view);
  const sides = useStore((state) => state.sides);
  const picked = useStore((state) => state.picked);
  const draft = useStore((state) => state.draft);
  const [asking, setAsking] = useState<SetupRequest | null>(null);
  const alone = ALONE.includes(view);
  // A task handed over from elsewhere needs the box it goes into.
  useEffect(() => {
    if (draft !== null && alone) openView("workflow");
  }, [draft, alone]);

  if (!inProject || !project) return <Home />;
  const setup = async () => {
    const info = await attempt(() => api.projectSetup(project));
    if (info) setAsking({ project, info, toAccounts: () => go("accounts") });
  };
  // Before the first run there is nothing to watch: the box for the task takes the middle.
  const first = neverRan && view === "workflow";
  return (
    <div className="workspace" data-first={first || undefined} data-details={picked !== null || undefined}>
      <TopBar project={project} onSetup={() => void setup()} />
      {!alone && (
        <div className="run-head">
          <RunHead />
          <GoStrip onOpen={() => openView("tasks")} />
        </div>
      )}
      {first && <FirstQuestion name={projectName(projects, project)} />}
      <MainPanel view={view} panel={panelOf(view, sides)} onSetup={() => void setup()} />
      <Details />
      <CommandBar hidden={alone} onAsk={setAsking} />
      {first && <FirstHelp />}
      {asking && <SetupDialog request={asking} onClose={() => setAsking(null)} />}
    </div>
  );
}
