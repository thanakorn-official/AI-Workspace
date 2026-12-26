/** "Go": where the open run stands, in one line: done, being worked on, and what comes next. */
import type { SessionStatus } from "../bindings/SessionStatus";
import type { TaskRow } from "../bindings/TaskRow";
import { phaseOf } from "./progress-model";

export interface Go {
  done: number;
  total: number;
  failed: number;
  /** Titles of the tasks agents are busy with. */
  working: string[];
  /** Titles of the tasks that can start once those are finished, in plan order. */
  next: string[];
  /** The stage when no single task says it: planning, or the check of the whole. */
  stage: "planning" | "checking" | null;
}

export function goOf(status: SessionStatus | null, tasks: readonly TaskRow[]): Go {
  const finished = new Set(tasks.filter((task) => ["passed", "skipped"].includes(phaseOf(task.status))).map((task) => task.taskId));
  const working = tasks.filter((task) => phaseOf(task.status) === "working");
  const soon = new Set([...finished, ...working.map((task) => task.taskId)]);
  const next = tasks.filter((task) => phaseOf(task.status) === "waiting" && task.task.dependencies.every((id) => soon.has(id)));
  return {
    done: finished.size,
    total: tasks.length,
    failed: tasks.filter((task) => phaseOf(task.status) === "failed").length,
    working: working.map((task) => task.task.title),
    next: next.map((task) => task.task.title),
    stage: status === "planning" ? "planning" : status === "verifying" ? "checking" : null,
  };
}

export type FlowState = "done" | "now" | "later" | "stopped" | "failed";

/** The three parts of every run, in order: plan, do, check. */
export function flowOf(status: SessionStatus | null, total: number): [FlowState, FlowState, FlowState] {
  if (status === "completed") return ["done", "done", "done"];
  if (status === "verifying") return ["done", "done", "now"];
  const here: FlowState = status === "failed" ? "failed" : status === "cancelled" || status === "paused" || status === "blocked" || status === "idle" ? "stopped" : "now";
  // Without tasks the plan was never finished.
  if (status === "planning" || status === "awaiting_plan_approval" || total === 0) return [here, "later", "later"];
  return ["done", here, "later"];
}
