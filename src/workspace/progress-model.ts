/**
 * The run's progress, task by task: which ones are done, working, waiting or failed, and why the
 * failed ones failed, attempt by attempt. Built from the tasks and the stored events only.
 */
import type { StoredEvent } from "../bindings/StoredEvent";
import type { TaskRow } from "../bindings/TaskRow";
import type { TaskStatus } from "../bindings/TaskStatus";

/** passed: done well. failed: could not finish. working: a CLI or a review is busy with it. waiting: not started or paused. skipped: on a route not taken. stopped: cancelled by the user. */
export type Phase = "passed" | "failed" | "working" | "waiting" | "skipped" | "stopped";

export function phaseOf(status: TaskStatus): Phase {
  switch (status) {
    case "completed":
      return "passed";
    case "failed":
      return "failed";
    case "cancelled":
      return "stopped";
    case "skipped":
      return "skipped";
    case "assigned":
    case "running":
    case "verifying":
    case "reviewing":
    case "changes_requested":
    case "retrying":
      return "working";
    default:
      return "waiting";
  }
}

/** What kind of problem a reason text describes, so the window can name it before showing the text. */
export type ReasonKind = "review" | "paths" | "check" | "cli" | "clash" | "format" | "dependency" | "agent" | "commands" | "other";

export function reasonKind(reason: string): ReasonKind {
  const text = reason.trim();
  // Before the CLI: these quote file names, and a name such as client.html must not read as "CLI".
  if (/^Check failed: /.test(text)) return "check";
  if (/^The (review|sign-off) (asked for changes|did not pass)/.test(text) || /^Needs changes/.test(text)) return "review";
  if (/^Changed (files )?outside/.test(text)) return "paths";
  if (/^Another task changed the same files/.test(text)) return "clash";
  if (/answered in the wrong format/.test(text)) return "format";
  if (/^Needs task /.test(text)) return "dependency";
  if (/^This task needs to run commands/.test(text)) return "commands";
  if (/^No enabled agent|no review agent is enabled/.test(text)) return "agent";
  if (/(not installed|not signed in|usage limit|cannot use the chosen model|printed nothing|time limit|did not finish \(exit code|could not (start|finish))/i.test(text) || /\bCLI\b/.test(text)) return "cli";
  return "other";
}

export interface Attempt {
  number: number;
  outcome: "passed" | "failed" | "working";
  /** The reason in the engine's English, empty while the attempt is still working or when it passed. */
  reason: string;
}

export interface ProgressEntry {
  task: TaskRow;
  phase: Phase;
  /** Why it did not finish: the task's last detail for a failed or stopped task, otherwise empty. */
  reason: string;
  attempts: Attempt[];
}

export interface Progress {
  entries: ProgressEntry[];
  counts: Record<Phase, number>;
  /** 0 to 1: tasks that are over (passed, skipped, failed, stopped) of all tasks. */
  finished: number;
}

interface TaskStatusPayload {
  type: "task_status";
  task_id: string;
  status: TaskStatus;
  detail: string;
}

function statusPayload(event: StoredEvent): TaskStatusPayload | null {
  const payload = event.payload as Partial<TaskStatusPayload> | null;
  if (typeof payload !== "object" || payload === null || payload.type !== "task_status") return null;
  if (typeof payload.task_id !== "string" || typeof payload.status !== "string") return null;
  return { type: "task_status", task_id: payload.task_id, status: payload.status, detail: typeof payload.detail === "string" ? payload.detail : "" };
}

/** The attempts of one task, from its status events in order. */
export function attemptsOf(taskId: string, events: readonly StoredEvent[]): Attempt[] {
  const attempts: Attempt[] = [];
  for (const event of events) {
    const status = statusPayload(event);
    if (!status || status.task_id !== taskId) continue;
    const started = /^Attempt (\d+) of \d+/.exec(status.detail);
    if (status.status === "running" && started) {
      attempts.push({ number: Number(started[1]), outcome: "working", reason: "" });
      continue;
    }
    const current = attempts[attempts.length - 1];
    if (!current) continue;
    if (status.status === "completed") {
      current.outcome = "passed";
    } else if (["changes_requested", "retrying", "failed"].includes(status.status) && status.detail.trim() !== "") {
      current.outcome = "failed";
      // The longest text is the one with the findings.
      if (status.detail.length >= current.reason.length) current.reason = status.detail;
    }
  }
  // An attempt that was undone ("files restored") without a reviewer's words still failed.
  return attempts.map((attempt, index) => (attempt.outcome === "working" && index < attempts.length - 1 ? { ...attempt, outcome: "failed" as const } : attempt));
}

export function buildProgress(tasks: readonly TaskRow[], events: readonly StoredEvent[]): Progress {
  const counts: Record<Phase, number> = { passed: 0, failed: 0, working: 0, waiting: 0, skipped: 0, stopped: 0 };
  const entries = tasks.map((task) => {
    const phase = phaseOf(task.status);
    counts[phase] += 1;
    const attempts = attemptsOf(task.taskId, events);
    const last = [...attempts].reverse().find((attempt) => attempt.reason !== "")?.reason ?? "";
    const reason = phase === "failed" || phase === "stopped" ? (task.detail.trim() !== "" ? task.detail : last) : "";
    return { task, phase, reason, attempts };
  });
  const over = counts.passed + counts.skipped + counts.failed + counts.stopped;
  return { entries, counts, finished: tasks.length === 0 ? 0 : over / tasks.length };
}
