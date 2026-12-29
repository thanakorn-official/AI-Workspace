/** The project at a glance: what waits for the user, where the run stands, what it used, and the runs before it. */
import { SlidersHorizontal } from "lucide-react";
import { useMemo } from "react";
import { t, type MessageKey } from "../i18n";
import { openView, selectRun, useStore, NONE } from "../state/store";
import { TokenNote } from "../tokens/TokenNote";
import { tokensOf } from "../tokens/tokens-model";
import { StatusChip, formatTime } from "../ui/common";
import { Fixes, lookAt, useFixes } from "./Fixes";
import { phaseOf, type Phase } from "./progress-model";
import { runTitle } from "./run-title";
import type { TaskRow } from "../bindings/TaskRow";

const PHASES: ReadonlyArray<readonly [Phase, MessageKey]> = [["passed", "progress.passed"], ["working", "progress.working"], ["waiting", "progress.waiting"], ["failed", "progress.failed"], ["skipped", "progress.skipped"], ["stopped", "progress.stopped"]];
/** More tasks at work than this are counted, not listed. */
const MOST = 5;

function TaskLinks({ title, tasks }: { title: string; tasks: readonly TaskRow[] }) {
  if (tasks.length === 0) return null;
  return (
    <div>
      <h3>{title}</h3>
      <ul className="overview-links">
        {tasks.slice(0, MOST).map((task) => <li key={task.taskId}><button type="button" className="link" onClick={() => lookAt(task.taskId)}>{task.task.title}</button><StatusChip status={task.status} /></li>)}
      </ul>
      {tasks.length > MOST && <button type="button" className="link hint" onClick={() => openView("tasks")}>{t("go.more", { count: tasks.length - MOST })}</button>}
    </div>
  );
}

function Standing() {
  const tasks = useStore((state) => state.detail?.tasks ?? NONE);
  const events = useStore((state) => state.detail?.events ?? NONE);
  const used = useMemo(() => tokensOf(events), [events]);
  if (tasks.length === 0) return <p className="hint">{t("progress.none")}</p>;
  const counts = PHASES.map(([phase, label]) => ({ phase, label, count: tasks.filter((task) => phaseOf(task.status) === phase).length })).filter(({ count }) => count > 0);
  const done = tasks.filter((task) => ["passed", "skipped"].includes(phaseOf(task.status)));
  const over = new Set(done.map((task) => task.taskId));
  const working = tasks.filter((task) => phaseOf(task.status) === "working");
  const next = tasks.filter((task) => phaseOf(task.status) === "waiting" && task.task.dependencies.every((id) => over.has(id) || working.some((item) => item.taskId === id)));
  return (
    <>
      <p className="overview-count"><strong>{done.length}</strong> {t("overview.of", { total: tasks.length })}</p>
      <div className="progress-bar" aria-hidden="true">{counts.map(({ phase, count }) => <span key={phase} data-phase={phase} style={{ flexGrow: count }} />)}</div>
      <ul className="progress-counts">{counts.map(({ phase, label, count }) => <li key={phase} data-phase={phase}><b>{count}</b> {t(label)}</li>)}</ul>
      <TaskLinks title={t("go.now")} tasks={working} />
      <TaskLinks title={t("go.next")} tasks={next} />
      <p className="overview-used">{used.byTask.size > 0 && <TokenNote use={used.all} />}<button type="button" className="link" onClick={() => openView("usage")}>{t("overview.usage")}</button></p>
    </>
  );
}

export function Overview({ onSetup }: { onSetup: () => void }) {
  const fixes = useFixes();
  const project = useStore((state) => state.project);
  const runs = useStore((state) => state.runs);
  const runId = useStore((state) => state.runId);
  return (
    <div className="overview">
      <section className="overview-fixes" data-any={fixes.length > 0 || undefined}><h2>{t("fix.title")}</h2><Fixes fixes={fixes} /></section>
      <section><h2>{t("overview.standing")}</h2><Standing /></section>
      <section>
        <h2>{t("overview.runs")}</h2>
        {runs.length === 0 ? <p className="hint">{t("runs.empty")}</p> : (
          <ul className="overview-runs">
            {runs.slice(0, MOST).map((run) => (
              <li key={run.id}>
                <button type="button" aria-current={run.id === runId || undefined} onClick={() => { void selectRun(run.id); openView("workflow"); }}>
                  <span>{runTitle(run.requirement).title}<small>{formatTime(run.createdAt)}</small></span>
                  <StatusChip status={run.status} />
                </button>
              </li>
            ))}
          </ul>
        )}
        {runs.length > MOST && <button type="button" className="link" onClick={() => openView("history", { history: "runs" })}>{t("overview.allRuns", { count: runs.length })}</button>}
      </section>
      <section>
        <h2>{t("overview.project")}</h2>
        <p className="hint mono path">{project}</p>
        <button type="button" onClick={onSetup}><SlidersHorizontal size={15} aria-hidden="true" />{t("setup.title")}</button>
      </section>
    </div>
  );
}
