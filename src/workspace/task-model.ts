/** One task as the details show it: which step it is at, and which points the reviewer let through. */
import type { TaskRow } from "../bindings/TaskRow";
import type { TaskStatus } from "../bindings/TaskStatus";

export const STAGES = ["wait", "work", "check", "done"] as const;
export type Stage = (typeof STAGES)[number];

export function stageOf(status: TaskStatus): Stage | null {
  switch (status) {
    case "completed":
      return "done";
    case "verifying":
    case "reviewing":
    case "awaiting_approval":
      return "check";
    case "assigned":
    case "running":
    case "changes_requested":
    case "retrying":
      return "work";
    // These left the way: no step says where they are.
    case "failed":
    case "skipped":
    case "cancelled":
      return null;
    default:
      return "wait";
  }
}

export interface Point {
  text: string;
  /** `null`: nobody has checked it. */
  met: boolean | null;
}

/** What the task has to fulfil, ticked as the last reviewer said. */
export function pointsOf(task: TaskRow): Point[] {
  const said = (task.output as { criteria?: unknown } | null)?.criteria;
  const checked = (Array.isArray(said) ? said : []).filter(
    (item): item is { criterion: string; passed: boolean } => typeof item === "object" && item !== null && typeof (item as { criterion?: unknown }).criterion === "string" && typeof (item as { passed?: unknown }).passed === "boolean",
  );
  const points = task.task.acceptanceCriteria;
  return points.map((text, index) => {
    // Reviewers may put a point in their own words; then the order says which one is meant.
    const found = checked.find((item) => item.criterion === text) ?? (checked.length === points.length ? checked[index] : undefined);
    return { text, met: found ? found.passed : null };
  });
}
