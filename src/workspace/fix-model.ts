/** What in the open run waits for the user, and what each of them can do about it. */
import type { RunDetail } from "../bindings/RunDetail";
import type { StoredEvent } from "../bindings/StoredEvent";
import type { TaskRow } from "../bindings/TaskRow";
import { reasonKind, type ReasonKind } from "./progress-model";

/** paused: the run waits to go on. run: it failed before any task did. engine: runs cannot start on this computer. */
export type FixKind = ReasonKind | "paused" | "run" | "engine";
/** Where the one button of a fix leads. */
export type FixAction = "retry" | "resume" | "accounts" | "agents" | "commands" | "git";

export interface Fix {
  id: string;
  kind: FixKind;
  tone: "danger" | "warn";
  /** The task it is about; `null` for the run. */
  task: TaskRow | null;
  /** The reason in the engine's English. */
  text: string;
  /** Tasks that cannot start until this one is finished. */
  holds: number;
  /** `null` while the run still works: nothing can be tried again yet. */
  action: FixAction | null;
}

const ACTIONS: Record<ReasonKind, FixAction> = {
  review: "retry", paths: "retry", check: "retry", clash: "retry", format: "retry", dependency: "retry", other: "retry",
  cli: "accounts", agent: "agents", commands: "commands",
};

/** The detail of the newest run-status event, for a run that stopped with no failed task. */
export function lastRunNote(events: readonly StoredEvent[]): string {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const payload = events[index]?.payload as { type?: unknown; detail?: unknown } | null;
    if (payload?.type === "run_status" && typeof payload.detail === "string" && payload.detail.trim() !== "") return payload.detail;
  }
  return "";
}

/** How many unfinished tasks need this one, directly or through others. */
export function heldBy(taskId: string, tasks: readonly TaskRow[]): number {
  const held = new Set([taskId]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const task of tasks) {
      if (held.has(task.taskId) || task.status === "completed" || task.status === "skipped") continue;
      if (task.task.dependencies.some((id) => held.has(id))) {
        held.add(task.taskId);
        grew = true;
      }
    }
  }
  return held.size - 1;
}

export function fixesOf(detail: Pick<RunDetail, "session" | "tasks" | "events" | "running"> | null, engineProblem: string | null = null): Fix[] {
  const fixes: Fix[] = [];
  if (engineProblem) fixes.push({ id: "engine", kind: "engine", tone: "danger", task: null, text: engineProblem, holds: 0, action: "git" });
  const session = detail?.session;
  if (!detail || !session) return fixes;
  const { tasks, events, running } = detail;
  const over = session.status === "failed" && !running;
  const failed = tasks.filter((task) => task.status === "failed");
  // A task that failed only because another did is not a second place to look.
  const causes = failed.filter((task) => reasonKind(task.detail) !== "dependency");
  for (const task of causes.length > 0 ? causes : failed) {
    const kind = reasonKind(task.detail);
    fixes.push({ id: task.taskId, kind, tone: "danger", task, text: task.detail, holds: heldBy(task.taskId, tasks), action: over ? ACTIONS[kind] : null });
  }
  const note = lastRunNote(events);
  if (over && failed.length === 0) {
    const kind = reasonKind(note);
    fixes.push({ id: "run", kind: kind === "other" ? "run" : kind, tone: "danger", task: null, text: note, holds: 0, action: ACTIONS[kind] });
  }
  if (!running && ["idle", "paused", "blocked"].includes(session.status)) {
    fixes.push({ id: "paused", kind: "paused", tone: "warn", task: null, text: note, holds: 0, action: "resume" });
  }
  return fixes;
}
