/** Every task of the open run in its own state, the steps its agent took, and why a failed one failed. */
import { Section } from "@noah/ui";
import { useMemo, useState } from "react";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { NONE, useStore } from "../state/store";
import { TokenNote } from "../tokens/TokenNote";
import { tokensOf, type TokenUse } from "../tokens/tokens-model";
import { Status } from "../ui/common";
import type { Names } from "./activity-model";
import { PhaseBar } from "./PhaseBar";
import { buildProgress, reasonKind, type Phase, type ProgressEntry } from "./progress-model";
import { buildTimelines, PLANNING, type StepLine } from "./steps-model";
import { StepTimeline, type WorkingTool } from "./StepTimeline";
import { useNames } from "./useNames";

/** What needs a look comes first. */
const ORDER: readonly Phase[] = ["failed", "working", "waiting", "passed", "skipped", "stopped"];

/** The steps, open while the agent works and one click away afterwards. */
function Steps({ lines, working, busy, names }: { lines: readonly StepLine[]; working: WorkingTool | undefined; busy: boolean; names: Names }) {
  const [chosen, setChosen] = useState<boolean | null>(null);
  const count = lines.filter((line) => line.kind === "tool" || line.kind === "note").length;
  if (count === 0 && !busy) return null;
  const open = chosen ?? busy;
  return (
    <details open={open}>
      <summary onClick={(event) => { event.preventDefault(); setChosen(!open); }}>{t("step.show", { count })}</summary>
      {open && <StepTimeline lines={lines} working={working} busy={busy} names={names} />}
    </details>
  );
}

function Row({ entry, tokens, lines, working, names, onPick }: { entry: ProgressEntry; tokens: TokenUse | undefined; lines: readonly StepLine[]; working: WorkingTool | undefined; names: Names; onPick: (taskId: string) => void }) {
  const { task, phase, reason, attempts } = entry;
  const failed = attempts.filter((attempt) => attempt.outcome === "failed" && attempt.reason !== "");
  const says = phase === "stopped" ? reason : phase === "working" || phase === "waiting" ? task.detail : "";
  const kind = reasonKind(reason);
  return (
    <li className="task" data-task={task.taskId} data-phase={phase}>
      <p className="task-line">
        <button type="button" onClick={() => onPick(task.taskId)}>{task.task.title}</button>
        {task.attempt > 1 && <small>{t("progress.attempt", { attempt: task.attempt })}</small>}
        {tokens && <TokenNote use={tokens} />}
        <Status status={task.status} />
      </p>
      {phase === "failed" && reason !== "" && <div className="task-reason" data-kind={kind}><b>{t(`reason.${kind}`)}</b><p>{rustText(reason)}</p></div>}
      {says !== "" && !/^Attempt \d+ of \d+$/.test(says) && <p className="task-says">{rustText(says)}</p>}
      {failed.length > 0 && phase !== "working" && (
        <details>
          <summary>{t("progress.attempts", { count: failed.length })}</summary>
          <ol className="attempts">{failed.map((attempt) => <li key={attempt.number}><b>{t("progress.attempt", { attempt: attempt.number })}</b><p>{rustText(attempt.reason)}</p></li>)}</ol>
        </details>
      )}
      <Steps lines={lines} working={working} busy={phase === "working"} names={names} />
    </li>
  );
}

export function TaskList({ onPick }: { onPick: (taskId: string) => void }) {
  const tasks = useStore((state) => state.detail?.tasks ?? NONE);
  const events = useStore((state) => state.detail?.events ?? NONE);
  const status = useStore((state) => state.detail?.session?.status ?? null);
  const working = useStore((state) => state.working);
  const names = useNames();
  const timelines = useMemo(() => buildTimelines(events), [events]);
  const { entries } = useMemo(() => buildProgress(tasks, events), [tasks, events]);
  const tokens = useMemo(() => tokensOf(events), [events]);
  const planning = status === "planning";
  const planLines = timelines.get(PLANNING) ?? NONE;
  const planned = tokens.byTask.get(PLANNING);
  const plan = (planning || planLines.length > 0) && (
    <Section title={t("progress.plan")}>
      <ul className="tasks">
        <li className="task" data-plan="" data-phase={planning ? "working" : "passed"}>
          <p className="task-line"><strong>{t("progress.planTitle")}</strong>{planned && <TokenNote use={planned} />}</p>
          <Steps lines={planLines} working={working[PLANNING]} busy={planning} names={names} />
        </li>
      </ul>
    </Section>
  );
  if (tasks.length === 0) return plan ? <div className="stack">{plan}</div> : <p className="nothing">{t("progress.none")}</p>;
  return (
    <div className="stack">
      <PhaseBar tasks={tasks}>{tokens.byTask.size > 0 && <li><TokenNote use={tokens.all} /></li>}</PhaseBar>
      {status === "failed" && !entries.some((entry) => entry.phase === "failed") && <p className="nothing">{t("progress.runFailedNoTask")}</p>}
      {ORDER.map((phase) => {
        const mine = entries.filter((entry) => entry.phase === phase);
        if (mine.length === 0) return null;
        return (
          <Section key={phase} title={t(`progress.${phase}`)} also={String(mine.length)}>
            <ul className="tasks">
              {mine.map((entry) => <Row key={entry.task.taskId} entry={entry} tokens={tokens.byTask.get(entry.task.taskId)} lines={timelines.get(entry.task.taskId) ?? NONE} working={working[entry.task.taskId]} names={names} onPick={onPick} />)}
            </ul>
          </Section>
        );
      })}
      {plan}
    </div>
  );
}
