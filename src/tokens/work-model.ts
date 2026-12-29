/** What this program's own work used, put together the way the user asks: by project, run, agent or task. */
import type { WorkUse } from "../bindings/WorkUse";
import { used } from "./tokens-model";

export const WAYS = ["project", "run", "agent", "task"] as const;
export type Way = (typeof WAYS)[number];

export interface Share {
  /** The project's path, the run's id, the agent's id, or run and task. Empty stands for what has none. */
  key: string;
  used: number;
  /** Of everything in the list, 0 to 1. */
  share: number;
  /** One of its rows, for its names. */
  row: WorkUse;
}

/** Rows without a run are the project's chat. */
export const CHAT = "chat";

function keyOf(row: WorkUse, way: Way): string {
  if (way === "project") return row.projectPath.toLowerCase();
  if (row.sessionId === null) return CHAT;
  if (way === "run") return row.sessionId;
  if (way === "agent") return row.agentId ?? "";
  return `${row.sessionId} ${row.taskId ?? ""}`;
}

export const sumOf = (rows: readonly WorkUse[]): number => rows.reduce((sum, row) => sum + used(row), 0);

/** The most used first. */
export function shares(rows: readonly WorkUse[], way: Way): Share[] {
  const all = sumOf(rows);
  const found = new Map<string, Share>();
  for (const row of rows) {
    const key = keyOf(row, way);
    const share = found.get(key) ?? { key, used: 0, share: 0, row };
    share.used += used(row);
    found.set(key, share);
  }
  const list = [...found.values()].filter((share) => share.used > 0);
  for (const share of list) share.share = share.used / all;
  return list.sort((a, b) => b.used - a.used);
}
