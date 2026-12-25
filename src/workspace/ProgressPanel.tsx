/** The Progress tab: every task of the open run in its own state, and why a failed one failed. */
import { useMemo, useState } from "react";
import { CheckCircle2, ChevronRight, CircleDashed, Loader, MinusCircle, OctagonX, XCircle } from "lucide-react";
import { t, type MessageKey } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { useStore } from "../state/store";
import { StatusChip } from "../ui/common";
import { buildProgress, reasonKind, type Phase, type ProgressEntry } from "./progress-model";
import { useNames } from "./ActivityPanel";
import type { Names } from "./activity-model";
import { TokenNote } from "../tokens/TokenNote";
import { tokensOf, type TokenUse } from "../tokens/tokens-model";
import { StepTimeline, type WorkingTool } from "./StepTimeline";
import { PLANNING, buildTimelines, type StepLine } from "./steps-model";

const NO_LINES: readonly StepLine[] = [];

const PHASES: readonly Phase[] = ["failed", "working", "waiting", "passed", "skipped", "stopped"];

const PHASE_LABEL: Record<Phase, MessageKey> = {
  passed: "progress.passed",
  failed: "progress.failed",
  working: "progress.working",
  waiting: "progress.waiting",
  skipped: "progress.skipped",
  stopped: "progress.stopped",
};

const REASON_LABEL = {
  review: "reason.review",
  paths: "reason.paths",
  check: "reason.check",
  cli: "reason.cli",
  clash: "reason.clash",
  format: "reason.format",
  dependency: "reason.dependency",
  agent: "reason.agent",
  commands: "reason.commands",
  other: "reason.other",
} as const satisfies Record<string, MessageKey>;

function PhaseIcon({ phase }: { phase: Phase }) {
  const props = { size: 16, "aria-hidden": true } as const;
  switch (phase) {
    case "passed":
      return <CheckCircle2 {...props} />;
    case "failed":
      return <XCircle {...props} />;
    case "working":
      return <Loader {...props} className="spin" />;
    case "stopped":
      return <OctagonX {...props} />;
    case "skipped":
      return <MinusCircle {...props} />;
    default:
      return <CircleDashed {...props} />;
  }
}

function Reason({ text }: { text: string }) {
  const kind = reasonKind(text);
  return (
    <div className="progress-reason" data-kind={kind}>
      <strong>{t(REASON_LABEL[kind])}</strong>
      <p>{rustText(text)}</p>
    </div>
  );
}

/** The steps, open while the agent works and one click away afterwards. */
function Steps({ lines, working, busy, names }: { lines: readonly StepLine[]; working: WorkingTool | undefined; busy: boolean; names: Names }) {
  const [chosen, setChosen] = useState<boolean | null>(null);
  const count = lines.filter((line) => line.kind === "tool" || line.kind === "note").length;
  if (count === 0 && !busy) return null;
  const open = chosen ?? busy;
  return (
    <div className="progress-steps">
      <button type="button" className="link steps-toggle" aria-expanded={open} onClick={() => setChosen(!open)}>
        <ChevronRight size={14} aria-hidden="true" />
        {t("step.show", { count })}
      </button>
      {open && <StepTimeline lines={lines} working={working} busy={busy} names={names} />}
    </div>
  );
}

function Row({ entry, tokens, lines, working, names, onSelect }: { entry: ProgressEntry; tokens: TokenUse | undefined; lines: readonly StepLine[]; working: WorkingTool | undefined; names: Names; onSelect: (taskId: string) => void }) {
  const { task, phase, reason, attempts } = entry;
  const failedAttempts = attempts.filter((attempt) => attempt.outcome === "failed" && attempt.reason !== "");
  return (
    <li className="progress-row" data-phase={phase} data-task={task.taskId}>
      <span className="progress-icon" data-phase={phase}><PhaseIcon phase={phase} /></span>
      <div className="progress-body">
        <div className="progress-line">
          <button type="button" className="link" onClick={() => onSelect(task.taskId)}>{task.task.title}</button>
          <StatusChip status={task.status} />
          {task.attempt > 0 && <span className="hint">{t("progress.attempt", { attempt: task.attempt })}</span>}
          {tokens && <TokenNote use={tokens} />}
        </div>
        {phase === "failed" && reason !== "" && <Reason text={reason} />}
        {phase === "stopped" && reason !== "" && <p className="hint">{rustText(reason)}</p>}
        {phase === "working" && task.detail !== "" && <p className="hint">{rustText(task.detail)}</p>}
        {phase === "waiting" && task.detail !== "" && <p className="hint">{rustText(task.detail)}</p>}
        {failedAttempts.length > 0 && phase !== "working" && (
          <details className="progress-attempts">
            <summary>{t("progress.attempts", { count: failedAttempts.length })}</summary>
            <ol>
              {failedAttempts.map((attempt) => (
                <li key={attempt.number}>
                  <span className="hint">{t("progress.attempt", { attempt: attempt.number })}</span>
                  <p>{rustText(attempt.reason)}</p>
                </li>
              ))}
            </ol>
          </details>
        )}
        <Steps lines={lines} working={working} busy={phase === "working"} names={names} />
      </div>
    </li>
  );
}

export function ProgressPanel({ onSelectTask }: { onSelectTask: (taskId: string) => void }) {
  const tasks = useStore((state) => state.detail?.tasks);
  const events = useStore((state) => state.detail?.events);
  const session = useStore((state) => state.detail?.session ?? null);
  const working = useStore((state) => state.working);
  const names = useNames();
  const timelines = useMemo(() => buildTimelines(events ?? []), [events]);
  const progress = useMemo(() => buildProgress(tasks ?? [], events ?? []), [tasks, events]);
  const tokens = useMemo(() => tokensOf(events ?? []), [events]);
  const planning = session?.status === "planning";
  const planLines = timelines.get(PLANNING) ?? NO_LINES;
  const plan = (planning || planLines.length > 0) && (
    <section className="progress-group" data-phase={planning ? "working" : "passed"}>
      <h3>{t("progress.plan")}</h3>
      <ul>
        <li className="progress-row" data-plan="" data-phase={planning ? "working" : "passed"}>
          <span className="progress-icon" data-phase={planning ? "working" : "passed"}><PhaseIcon phase={planning ? "working" : "passed"} /></span>
          <div className="progress-body">
            <div className="progress-line"><strong>{t("progress.planTitle")}</strong>{tokens.byTask.has(PLANNING) && <TokenNote use={tokens.byTask.get(PLANNING)!} />}</div>
            <Steps lines={planLines} working={working[PLANNING]} busy={planning} names={names} />
          </div>
        </li>
      </ul>
    </section>
  );
  if (!tasks || tasks.length === 0) return plan ? <div className="progress-panel">{plan}</div> : <p className="hint panel-empty">{t("progress.none")}</p>;
  const { counts } = progress;
  const total = tasks.length;
  const runFailed = session?.status === "failed" || session?.status === "blocked";
  return (
    <div className="progress-panel">
      <div className="progress-summary" role="group" aria-label={t("progress.summary")}>
        <div className="progress-bar" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={counts.passed + counts.skipped + counts.failed + counts.stopped}>
          {PHASES.map((phase) => counts[phase] > 0 && <span key={phase} data-phase={phase} style={{ flexGrow: counts[phase] }} />)}
        </div>
        <ul className="progress-counts">
          {PHASES.filter((phase) => counts[phase] > 0).map((phase) => (
            <li key={phase} data-phase={phase}><b>{counts[phase]}</b> {t(PHASE_LABEL[phase])}</li>
          ))}
          {tokens.byTask.size > 0 && <li><TokenNote use={tokens.all} /></li>}
        </ul>
      </div>
      {runFailed && counts.failed === 0 && session?.status === "failed" && <p className="hint">{t("progress.runFailedNoTask")}</p>}
      {PHASES.map((phase) => {
        const entries = progress.entries.filter((entry) => entry.phase === phase);
        if (entries.length === 0) return null;
        return (
          <section key={phase} className="progress-group" data-phase={phase}>
            <h3>{t(PHASE_LABEL[phase])} <span className="hint">{entries.length}</span></h3>
            <ul>{entries.map((entry) => <Row key={entry.task.taskId} entry={entry} tokens={tokens.byTask.get(entry.task.taskId)} lines={timelines.get(entry.task.taskId) ?? NO_LINES} working={working[entry.task.taskId]} names={names} onSelect={onSelectTask} />)}</ul>
          </section>
        );
      })}
      {plan}
    </div>
  );
}
