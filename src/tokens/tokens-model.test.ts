import { describe, expect, it } from "vitest";
import type { DayTokens } from "../bindings/DayTokens";
import type { StoredEvent } from "../bindings/StoredEvent";
import { columns, ticks, tokensOf, used } from "./tokens-model";

const today = new Date(2026, 2, 2, 15);
const day = (key: string, source: DayTokens["source"], output: number): DayTokens => ({ day: key, source, sum: { answers: 1, input: 1, cacheWrite: 2, cacheRead: 900, output, thinking: 0 } });

describe("columns", () => {
  it("has every day of the period, in a fixed order of CLIs", () => {
    const found = columns([day("2026-02-24", "copilot", 7), day("2026-02-24", "codex", 1), day("2026-03-02", "claude", 3)], "week", today);
    expect(found.map((column) => column.key)).toEqual(["2026-02-24", "2026-02-25", "2026-02-26", "2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02"]);
    expect(found[0]).toEqual({ key: "2026-02-24", used: 14, parts: [{ cli: "codex", used: 4 }, { cli: "copilot", used: 10 }] });
    expect(found[1]!.parts).toEqual([]);
  });

  it("goes over to months when there are too many days", () => {
    const found = columns([day("2025-11-30", "claude", 1), day("2026-01-01", "claude", 1), day("2026-01-31", "claude", 1)], "all", today);
    expect(found.map((column) => [column.key, column.used])).toEqual([["2025-11", 4], ["2025-12", 0], ["2026-01", 8], ["2026-02", 0], ["2026-03", 0]]);
  });

  it("is only today without anything", () => {
    expect(columns([], "all", today).map((column) => column.key)).toEqual(["2026-03-02"]);
  });
});

it("has clean steps that reach the highest column", () => {
  expect(ticks(0)).toEqual([0]);
  expect(ticks(100)).toEqual([0, 50, 100]);
  expect(ticks(2_900_000)).toEqual([0, 1_000_000, 2_000_000, 3_000_000]);
});

it("adds up the calls of each task and of the planning", () => {
  const event = (task: string | null, output: number) => ({ payload: { type: "agent", task_id: task, event: { type: "tokens", tokens: { input: 1, cacheWrite: 1, cacheRead: 5, output, thinking: 0 } } } }) as unknown as StoredEvent;
  const { all, byTask } = tokensOf([event("t1", 3), event(null, 1), event("t1", 4), { payload: null } as unknown as StoredEvent]);
  expect(used(byTask.get("t1")!)).toBe(11);
  expect(used(byTask.get("orchestrator")!)).toBe(3);
  expect([used(all), all.cacheRead]).toEqual([14, 15]);
});
