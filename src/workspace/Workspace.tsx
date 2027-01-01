/** An open project: the run its pages are about, the open page, and the box for the next task. */
import { Button, Choice, Page, useMedia } from "@noah/ui";
import { MessageCircleQuestionMark } from "@noah/ui/signs";
import { useEffect, type ReactNode } from "react";
import { api } from "../api";
import { t, type MessageKey } from "../i18n";
import { PullButton, useSharing } from "../pcs/Sync";
import { attempt, go, NONE, openView, pick, setChatOpen, useStore, type ProjectView, type ViewSides } from "../state/store";
import { ProjectUsage } from "../tokens/ProjectUsage";
import { AgentTree } from "./AgentTree";
import { Changes } from "./Changes";
import { FirstHelp, FirstQuestion } from "./FirstTask";
import { NotReady } from "./Fixes";
import { Activity, Runs } from "./History";
import { MemoryPanel } from "./MemoryPanel";
import { projectName } from "./names";
import { Programs } from "./Programs";
import { Overview } from "./Overview";
import { RunCard } from "./RunCard";
import { SetupDialog, type SetupRequest } from "./SetupDialog";
import { SharedNotes } from "./SharedNotes";
import { TaskBox } from "./TaskBox";
import { TaskList } from "./TaskList";
import { TaskTable } from "./TaskTable";
import { nodeId } from "./tree-model";
import { viewAbout, viewName } from "./views";

type Panel = "overview" | "tree" | "list" | "tasks" | "activity" | "runs" | "files" | "programs" | "notes" | "memory" | "usage";

/** The pages with two sides, and what their switch says. */
const SIDES: { [View in keyof ViewSides]: ReadonlyArray<readonly [side: ViewSides[View], label: MessageKey]> } = {
  workflow: [["tree", "workspace.tabTree"], ["list", "workspace.tabList"]],
  history: [["activity", "activity.tab"], ["runs", "workspace.tabRuns"]],
  knowledge: [["notes", "notes.title"], ["memory", "workspace.tabMemory"]],
};

/** These pages are about the project, not about a run or the next task. */
const ALONE: readonly ProjectView[] = ["files", "programs", "knowledge", "usage"];

/** The tree needs room to be read: until the user picks one, a window with only a rail for a menu shows the list. */
function useSides(): ViewSides {
  const picked = useStore((state) => state.sides);
  const narrow = useMedia("(max-width: 980px)");
  return { ...picked, workflow: picked.workflow ?? (narrow ? "list" : "tree") };
}

const isTwoSided = (view: ProjectView): view is keyof ViewSides => view in SIDES;

function SideSwitch<View extends keyof ViewSides>({ view }: { view: View }) {
  const side = useSides()[view];
  return <Choice bare label={viewName(view)} value={side} options={SIDES[view].map(([name, label]) => [name, t(label)] as const)} onPick={(next) => openView(view, { [view]: next })} />;
}

/** The open page. Nearly all of them stay mounted, so the tree keeps its zoom and position, the history
 *  keeps following new lines, and notes being written in the memory are not lost. */
function Panels({ open, onSetup }: { open: Panel; onSetup: () => void }) {
  const picked = useStore((state) => state.picked);
  const pickTask = (taskId: string) => pick(nodeId.task(taskId));
  const panel = (name: Panel, what: ReactNode) => <div key={name} id={`panel-${name}`} className="panel" hidden={open !== name}>{what}</div>;
  return (
    <div className="panels">
      {panel("overview", <Overview onSetup={onSetup} />)}
      {panel("tree", <AgentTree selected={picked} onSelect={pick} />)}
      {panel("list", <TaskTable selected={picked} onSelect={pick} />)}
      {panel("tasks", <TaskList onPick={pickTask} />)}
      {panel("activity", <Activity visible={open === "activity"} onPick={pickTask} />)}
      {panel("runs", <Runs />)}
      {panel("files", <Changes visible={open === "files"} />)}
      {panel("programs", <Programs />)}
      {panel("notes", <SharedNotes />)}
      {panel("memory", <MemoryPanel />)}
      {panel("usage", open === "usage" && <ProjectUsage />)}
    </div>
  );
}

export function WorkspacePage({ project, asking, onAsk }: { project: string; asking: SetupRequest | null; onAsk: (request: SetupRequest | null) => void }) {
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const neverRan = useStore((state) => state.runsRead && state.runs.length === 0 && state.detail === null);
  const view = useStore((state) => state.view);
  const sides = useSides();
  const chatOpen = useStore((state) => state.chatOpen);
  const draft = useStore((state) => state.draft);
  const alone = ALONE.includes(view);
  useSharing();
  // A task handed over from elsewhere needs the box it goes into.
  useEffect(() => {
    if (draft !== null && alone) openView("workflow");
  }, [draft, alone]);

  // Before the first run there is nothing to watch: the box for the task takes the middle.
  const first = neverRan && view === "workflow";
  const ready = useStore((state) => !state.overview?.engineProblem);
  return (
    <Page fill title={first ? projectName(projects, project) : viewName(view)} {...(alone && { lead: viewAbout(view) })}
      actions={<>
        {isTwoSided(view) && !first && <SideSwitch view={view} />}
        <PullButton />
        <Button id="ask-ai" short icon={MessageCircleQuestionMark} aria-expanded={chatOpen} onClick={() => setChatOpen(!chatOpen)}>{t("chatpage.ask")}</Button>
      </>}>
      <div className="project" data-first={first ? "" : undefined}>
        {!alone && !first && <RunCard />}
        {first && <NotReady />}
        {first ? <FirstQuestion name={projectName(projects, project)} /> : <Panels open={isTwoSided(view) ? sides[view] : view} onSetup={() => void askSetup(project, onAsk)} />}
        <TaskBox hidden={alone} large={first} onAsk={onAsk} />
        {first && ready && <FirstHelp />}
      </div>
      {asking && <SetupDialog request={asking} onClose={() => onAsk(null)} />}
    </Page>
  );
}

/** Opens the project's setup, to be changed and saved. */
export async function askSetup(project: string, onAsk: (request: SetupRequest) => void): Promise<void> {
  const info = await attempt(() => api.projectSetup(project));
  if (info) onAsk({ project, info, toAccounts: () => go("accounts") });
}
