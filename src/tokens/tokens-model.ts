/** The numbers of the Tokens page and of the runs, ready to show. */
import type { DayTokens } from "../bindings/DayTokens";
import type { Source } from "../bindings/Source";
import type { StoredEvent } from "../bindings/StoredEvent";
import type { TokenSum } from "../bindings/TokenSum";
import type { TokenUse } from "../bindings/TokenUse";
import { PLANNING } from "../workspace/steps-model";

export type { TokenUse };
type Counts = Pick<TokenUse, "input" | "cacheWrite" | "output">;

export const CLIS: readonly Source[] = ["codex", "claude", "antigravity", "gemini", "copilot"];
export const PERIODS = { today: 1, week: 7, month: 30, all: null } as const;
export type Period = keyof typeof PERIODS;

/** Sent for the first time, or written. What came from the cache hardly counts. */
export const used = (sum: Counts): number => sum.input + sum.cacheWrite + sum.output;

export function total(sums: readonly TokenSum[]): TokenSum {
  const all: TokenSum = { answers: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, thinking: 0 };
  for (const sum of sums) for (const key of Object.keys(all) as Array<keyof TokenSum>) all[key] += sum[key];
  return all;
}

export interface Column {
  /** 2026-12-26, or 2026-12 for a month. */
  key: string;
  used: number;
  /** In the order of CLIS, only those that were used. */
  parts: Array<{ cli: Source; used: number }>;
}

/** More days than this become months. */
const MOST_DAYS = 62;

const pad = (number: number) => String(number).padStart(2, "0");
const keyOf = (day: Date) => `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
const dateOf = (key: string) => {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(year ?? 0, (month ?? 1) - 1, day ?? 1);
};

/** One column per day from the start of the period to today, days without tokens included. */
export function columns(days: readonly DayTokens[], period: Period, today: Date): Column[] {
  const length = PERIODS[period];
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  let start = new Date(end);
  if (length !== null) start.setDate(end.getDate() - length + 1);
  else if (days[0]) start = dateOf(days[0].day);
  const keys: string[] = [];
  for (const day = new Date(start); day <= end; day.setDate(day.getDate() + 1)) keys.push(keyOf(day));
  const size = keys.length > MOST_DAYS ? 7 : 10;
  const found = new Map(keys.map((key) => [key.slice(0, size), new Map<Source, number>()]));
  for (const { day, source, sum } of days) {
    const column = found.get(day.slice(0, size));
    column?.set(source, (column.get(source) ?? 0) + used(sum));
  }
  return [...found].map(([key, by]) => {
    const parts = CLIS.flatMap((cli) => (by.get(cli) ? [{ cli, used: by.get(cli)! }] : []));
    return { key, parts, used: parts.reduce((sum, part) => sum + part.used, 0) };
  });
}

export const isMonth = (key: string): boolean => key.length === 7;
export const columnDate = dateOf;

/** Clean steps from 0 to the first one at or above `most`. */
export function ticks(most: number): number[] {
  if (most <= 0) return [0];
  const rough = most / 3;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((times) => times * power).find((size) => size >= rough)!;
  const found = [0];
  while (found[found.length - 1]! < most) found.push(step * found.length);
  return found;
}

/** What the calls of a run used, by task and in all. */
export function tokensOf(events: readonly StoredEvent[]): { all: TokenUse; byTask: Map<string, TokenUse> } {
  const none = (): TokenUse => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0, thinking: 0 });
  const all = none();
  const byTask = new Map<string, TokenUse>();
  for (const { payload } of events) {
    const { task_id: task, event } = (payload ?? {}) as { task_id?: string | null; event?: { type?: string; tokens?: TokenUse } };
    if (event?.type !== "tokens" || !event.tokens) continue;
    const key = task ?? PLANNING;
    const mine = byTask.get(key) ?? none();
    byTask.set(key, mine);
    for (const name of Object.keys(all) as Array<keyof TokenUse>) {
      all[name] += event.tokens[name];
      mine[name] += event.tokens[name];
    }
  }
  return { all, byTask };
}
