/** How many tasks are done, at work, waiting and not passed: a bar, and the numbers under it. */
import type { ReactNode } from "react";
import type { TaskRow } from "../bindings/TaskRow";
import { t } from "../i18n";
import { phaseOf, type Phase } from "./progress-model";

export const PHASES: readonly Phase[] = ["passed", "working", "failed", "waiting", "skipped", "stopped"];

export function PhaseBar({ tasks, children }: { tasks: readonly TaskRow[]; children?: ReactNode }) {
  const counts = PHASES.map((phase) => ({ phase, count: tasks.filter((task) => phaseOf(task.status) === phase).length })).filter(({ count }) => count > 0);
  return (
    <div className="phases">
      <div aria-hidden="true">{counts.map(({ phase, count }) => <i key={phase} data-phase={phase} style={{ flexGrow: count }} />)}</div>
      <ul>{counts.map(({ phase, count }) => <li key={phase} data-phase={phase}><b>{count}</b> {t(`progress.${phase}`)}</li>)}{children}</ul>
    </div>
  );
}
