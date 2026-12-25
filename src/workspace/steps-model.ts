/**
 * What the agents of a run did, step by step, the way Claude Code lists its own work: the words, the
 * files read and changed, searches, and commands with their output. Built from the stored events only.
 */
import type { CommandRecord } from "../bindings/CommandRecord";
import type { StepRecord } from "../bindings/StepRecord";
import type { StoredEvent } from "../bindings/StoredEvent";

/** The key of the steps that belong to no task: the Orchestrator's planning. */
export const PLANNING = "orchestrator";

export type StepLine =
  | { kind: "attempt"; id: string; number: number }
  | { kind: "agent"; id: string; agentId: string }
  | { kind: "note"; id: string; text: string }
  | {
      kind: "tool";
      id: string;
      /** The CLI's own name for the tool. */
      tool: string;
      /** The file, the pattern, or what the agent said the command is for. */
      about: string;
      /** The command that ran; empty for other tools. */
      input: string;
      output: string;
      /** The output is a change: lines that start with - or +. */
      change: boolean;
      lines: number | null;
      failed: boolean;
    };

interface Payload {
  type?: unknown;
  task_id?: unknown;
  agent_id?: unknown;
  status?: unknown;
  detail?: unknown;
  event?: { type?: unknown; record?: unknown };
}

/** Whether an event is one small step or a count of tokens, which the Activity tab leaves to the Progress tab. */
export function isStep(event: StoredEvent): boolean {
  const type = (event.payload as Payload | null)?.event?.type;
  return type === "step" || type === "tokens";
}

export function buildTimelines(events: readonly StoredEvent[]): Map<string, StepLine[]> {
  const found = new Map<string, StepLine[]>();
  const lastAgent = new Map<string, string>();
  const linesOf = (key: string) => {
    const lines = found.get(key) ?? [];
    found.set(key, lines);
    return lines;
  };
  for (const event of events) {
    const payload = event.payload as Payload | null;
    if (typeof payload !== "object" || payload === null) continue;
    const key = typeof payload.task_id === "string" ? payload.task_id : PLANNING;
    if (payload.type === "task_status" && payload.status === "running" && typeof payload.detail === "string") {
      const number = Number(/^Attempt (\d+) of \d+/.exec(payload.detail)?.[1] ?? 0);
      if (number > 1) {
        linesOf(key).push({ kind: "attempt", id: event.id, number });
        lastAgent.delete(key);
      }
      continue;
    }
    if (payload.type !== "agent" || typeof payload.agent_id !== "string") continue;
    const line = lineOf(event.id, payload.event);
    if (!line) continue;
    if (lastAgent.get(key) !== payload.agent_id) {
      linesOf(key).push({ kind: "agent", id: `${event.id}-agent`, agentId: payload.agent_id });
      lastAgent.set(key, payload.agent_id);
    }
    linesOf(key).push(line);
  }
  return found;
}

function lineOf(id: string, event: Payload["event"]): StepLine | null {
  if (event?.type === "command") {
    const record = event.record as CommandRecord;
    // Commands saved by earlier versions have no description.
    return { kind: "tool", id, tool: "Shell", about: (record.about as string | undefined) ?? "", input: record.command, output: record.output, change: false, lines: null, failed: record.failed };
  }
  if (event?.type === "step") {
    const record = event.record as StepRecord;
    if (record.kind === "note") return { kind: "note", id, text: record.subject };
    return { kind: "tool", id, tool: record.tool, about: record.subject, input: "", output: record.output, change: record.kind === "write" && !record.failed, lines: record.lines, failed: record.failed };
  }
  return null;
}
