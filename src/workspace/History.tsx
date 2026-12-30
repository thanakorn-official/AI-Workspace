/** What happened in the open run, line by line, and the project's earlier runs. */
import { Badge } from "@noah/ui";
import { useMemo } from "react";
import { t } from "../i18n";
import { NONE, openView, selectRun, useStore } from "../state/store";
import { Status, formatClock, formatTime } from "../ui/common";
import { describe } from "./activity-model";
import { runTitle } from "./run-title";
import { isStep } from "./steps-model";
import { useFollow } from "./StepTimeline";
import { useNames } from "./useNames";

export function Activity({ visible, onPick }: { visible: boolean; onPick: (taskId: string) => void }) {
  const events = useStore((state) => state.detail?.events ?? null);
  const older = useStore((state) => state.detail?.olderEvents ?? 0);
  const names = useNames();
  const lines = useMemo(() => (events ?? NONE).filter((event) => !isStep(event)).map((event) => describe(event, names)), [events, names]);
  const follow = useFollow<HTMLOListElement>(visible, lines);
  if (!events || lines.length === 0) return <p className="nothing">{t(events ? "activity.empty" : "activity.none")}</p>;
  return (
    <ol className="activity" tabIndex={0} aria-label={t("activity.tab")} {...follow}>
      {older > 0 && <li className="nothing">{t("activity.older", { count: older })}</li>}
      {lines.map(({ id, time, tone, title, detail, taskId }) => (
        <li key={id} data-tone={tone}>
          <time dateTime={time}>{formatClock(time)}</time>
          <div>
            {taskId ? <button type="button" onClick={() => onPick(taskId)}>{title}</button> : <b>{title}</b>}
            {detail && <p>{detail}</p>}
          </div>
        </li>
      ))}
    </ol>
  );
}

export function Runs() {
  const runs = useStore((state) => state.runs);
  const runId = useStore((state) => state.runId);
  if (runs.length === 0) return <p className="nothing">{t("runs.empty")}</p>;
  return (
    <ul className="rows runs">
      {runs.map((run) => {
        const { title, more } = runTitle(run.requirement);
        return (
          <li key={run.id}>
            <button type="button" aria-current={run.id === runId || undefined} onClick={() => { void selectRun(run.id); openView("workflow"); }}>
              <span>{title}{more !== "" && <small>{more}</small>}</span>
              {run.source !== "noah" && <Badge>{t("run.imported")}</Badge>}
              <time dateTime={run.createdAt}>{formatTime(run.createdAt)}</time>
              <Status status={run.status} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
