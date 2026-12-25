/** The Workspace's Activity and Runs tabs: what happened in the open run, and the project's earlier runs. */
import { useEffect, useMemo, useRef } from "react";
import { t } from "../i18n";
import { selectRun, selectTeam, useStore } from "../state/store";
import { StatusChip, formatClock, formatTime } from "../ui/common";
import { describe, type Names } from "./activity-model";
import { isStep } from "./steps-model";

/** Names for the open run's tasks and agents, so history reads "Build step: Done", not an id. */
export function useNames(): Names {
  const tasks = useStore((state) => state.detail?.tasks);
  const team = useStore(selectTeam);
  return useMemo(() => {
    const taskTitles = new Map((tasks ?? []).map((task) => [task.taskId, task.task.title]));
    const agentNames = new Map(team.map((agent) => [agent.id, agent.name]));
    return {
      task: (id: string) => taskTitles.get(id) ?? id,
      agent: (id: string) => agentNames.get(id) ?? id,
    };
  }, [tasks, team]);
}

export function Activity({ visible, onSelectTask }: { visible: boolean; onSelectTask: (taskId: string) => void }) {
  const events = useStore((state) => state.detail?.events);
  const older = useStore((state) => state.detail?.olderEvents ?? 0);
  const names = useNames();
  const lines = useMemo(() => (events ?? []).filter((event) => !isStep(event)).map((event) => describe(event, names)), [events, names]);
  const list = useRef<HTMLOListElement>(null);
  const stuck = useRef(true);

  // Follows new lines unless the user scrolled up to read, also when the tab is opened again.
  useEffect(() => {
    const element = list.current;
    if (visible && element && stuck.current) element.scrollTop = element.scrollHeight;
  }, [lines, visible]);

  if (!events) return <p className="hint panel-empty">{t("activity.none")}</p>;
  if (lines.length === 0) return <p className="hint panel-empty">{t("activity.empty")}</p>;
  return (
    <ol
      ref={list}
      className="activity"
      onScroll={(event) => {
        const element = event.currentTarget;
        stuck.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
      }}
    >
      {older > 0 && <li className="hint">{t("activity.older", { count: older })}</li>}
      {lines.map((line) => (
        <li key={line.id} data-tone={line.tone}>
          <time dateTime={line.time}>{formatClock(line.time)}</time>
          {line.taskId ? (
            <button type="button" className="link" onClick={() => onSelectTask(line.taskId ?? "")}>{line.title}</button>
          ) : (
            <span className="activity-title">{line.title}</span>
          )}
          {line.detail && <span className="activity-detail">{line.detail}</span>}
        </li>
      ))}
    </ol>
  );
}

export function Runs({ onOpen }: { onOpen: () => void }) {
  const runs = useStore((state) => state.runs);
  const runId = useStore((state) => state.runId);
  if (runs.length === 0) return <p className="hint panel-empty">{t("runs.empty")}</p>;
  return (
    <ul className="runs">
      {runs.map((run) => (
        <li key={run.id}>
          <button type="button" aria-current={run.id === runId || undefined} onClick={() => {
            void selectRun(run.id);
            onOpen();
          }}>
            <span className="run-requirement">{run.requirement}</span>
            <span className="run-meta">
              {run.source !== "noah" && <span className="tag">{t("run.imported")}</span>}
              <time dateTime={run.createdAt}>{formatTime(run.createdAt)}</time>
              <StatusChip status={run.status} />
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
