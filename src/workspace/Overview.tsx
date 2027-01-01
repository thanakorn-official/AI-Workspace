/** The project at a glance: what waits for the user, where the run stands, the runs before it, and the project itself. */
import { Box, Button, Empty, Item, Moai, Section, Tile } from "@noah/ui";
import { ChartColumn, FolderOpen, SlidersHorizontal } from "@noah/ui/signs";
import { workspace as statue } from "@noah/ui/statues/workspace";
import { useMemo } from "react";
import type { TaskRow } from "../bindings/TaskRow";
import { t } from "../i18n";
import { SyncItem } from "../pcs/Sync";
import { NONE, openView, revealProject, selectRun, useStore } from "../state/store";
import { short } from "../tokens/TokenNote";
import { tokensOf, used } from "../tokens/tokens-model";
import { Status, formatTime } from "../ui/common";
import { Fixes, lookAt, useFixes } from "./Fixes";
import { PhaseBar } from "./PhaseBar";
import { phaseOf } from "./progress-model";
import { runTitle } from "./run-title";

/** More tasks at work than this are counted, not listed. */
const MOST = 5;

function TaskLinks({ title, tasks }: { title: string; tasks: readonly TaskRow[] }) {
  if (tasks.length === 0) return null;
  return (
    <div className="task-links">
      <h3>{title}</h3>
      <ul>{tasks.slice(0, MOST).map((task) => <li key={task.taskId}><button type="button" onClick={() => lookAt(task.taskId)}>{task.task.title}</button><Status status={task.status} /></li>)}</ul>
      {tasks.length > MOST && <Button small kind="quiet" flush onClick={() => openView("tasks")}>{t("go.more", { count: tasks.length - MOST })}</Button>}
    </div>
  );
}

/** Before the first run: where to begin. */
function Begin() {
  return (
    <div className="standing">
      <Empty picture={<Moai of={statue} size={124} />} title={t("overview.first")} text={t("overview.firstHint")}>
        <Button onClick={() => openView("workflow")}>{t("overview.begin")}</Button>
      </Empty>
    </div>
  );
}

function Standing() {
  const tasks = useStore((state) => state.detail?.tasks ?? NONE);
  const neverRan = useStore((state) => state.runs.length === 0);
  if (tasks.length === 0) return neverRan ? <Begin /> : <p className="nothing">{t("progress.none")}</p>;
  const over = new Set(tasks.filter((task) => ["passed", "skipped"].includes(phaseOf(task.status))).map((task) => task.taskId));
  const working = tasks.filter((task) => phaseOf(task.status) === "working");
  const next = tasks.filter((task) => phaseOf(task.status) === "waiting" && task.task.dependencies.every((id) => over.has(id) || working.some((item) => item.taskId === id)));
  return (
    <div className="standing">
      <p><strong>{over.size}</strong> {t("overview.of", { total: tasks.length })}</p>
      <PhaseBar tasks={tasks} />
      <TaskLinks title={t("go.now")} tasks={working} />
      <TaskLinks title={t("go.next")} tasks={next} />
    </div>
  );
}

function LatestRuns() {
  const runs = useStore((state) => state.runs);
  const runId = useStore((state) => state.runId);
  if (runs.length === 0) return null;
  return (
    <Section title={t("overview.runs")} actions={runs.length > MOST && <Button small kind="quiet" onClick={() => openView("history", { history: "runs" })}>{t("overview.allRuns", { count: runs.length })}</Button>}>
      <ul className="rows" id="latest-runs">
        {runs.slice(0, MOST).map((run) => (
          <li key={run.id}>
            <button type="button" aria-current={run.id === runId || undefined} onClick={() => { void selectRun(run.id); openView("workflow"); }}>
              <span>{runTitle(run.requirement).title}<small>{formatTime(run.createdAt)}</small></span>
              <Status status={run.status} />
            </button>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function ThisProject({ project, onSetup }: { project: string; onSetup: () => void }) {
  const events = useStore((state) => state.detail?.events ?? NONE);
  const spent = useMemo(() => tokensOf(events), [events]);
  return (
    <Section title={t("overview.project")}>
      <Box>
        <Item picture={<Tile icon={FolderOpen} />} title={t("overview.folder")} text={<span className="path">{project}</span>} end={<Button small onClick={() => void revealProject(project)}>{t("home.reveal")}</Button>} />
        <Item picture={<Tile icon={SlidersHorizontal} />} title={t("setup.title")} text={t("overview.setupHint")} end={<Button id="project-setup" small onClick={onSetup}>{t("overview.setup")}</Button>} />
        <Item picture={<Tile icon={ChartColumn} />} title={t("view.usage")} text={spent.byTask.size > 0 ? t("overview.used", { count: short(used(spent.all)) }) : t("view.usageAbout")} end={<Button small onClick={() => openView("usage")}>{t("overview.usage")}</Button>} />
        <SyncItem />
      </Box>
    </Section>
  );
}

export function Overview({ onSetup }: { onSetup: () => void }) {
  const fixes = useFixes();
  const project = useStore((state) => state.project);
  if (!project) return null;
  return (
    <div className="overview">
      <div>
        {fixes.length > 0 && <Section title={t("fix.title")}><Fixes fixes={fixes} /></Section>}
        <Section title={t("overview.standing")}><Standing /></Section>
      </div>
      <div>
        <LatestRuns />
        <ThisProject project={project} onSetup={onSetup} />
      </div>
    </div>
  );
}
