import { describe, expect, it } from "vitest";
import type { WorkUse } from "../bindings/WorkUse";
import { CHAT, shares, sumOf } from "./work-model";

const row = (projectPath: string, sessionId: string | null, taskId: string | null, agentId: string | null, output: number): WorkUse => ({
  projectPath, sessionId, taskId, agentId, requirement: "", startedAt: "", taskTitle: taskId, input: 0, cacheWrite: 0, cacheRead: 1_000_000, output, thinking: 0,
});
const rows = [
  row("C:/shop", "r1", null, "orchestrator", 10),
  row("C:/shop", "r1", "a", "dev", 60),
  row("C:/shop", "r1", "a", "reviewer", 20),
  row("C:/Shop", "r2", "a", "dev", 5),
  row("C:/shop", null, null, null, 5),
  row("C:/blog", "r3", null, "orchestrator", 0),
];

describe("what the work used", () => {
  const list = (way: Parameters<typeof shares>[1]) => shares(rows, way).map((share) => [share.key, share.used]);

  it("leaves out what was read again from the cache", () => {
    expect(sumOf(rows)).toBe(100);
  });

  it("adds up by project, run, agent and task, the most first", () => {
    expect(list("project")).toEqual([["c:/shop", 100]]);
    expect(list("run")).toEqual([["r1", 90], ["r2", 5], [CHAT, 5]]);
    expect(list("agent")).toEqual([["dev", 65], ["reviewer", 20], ["orchestrator", 10], [CHAT, 5]]);
    expect(list("task")).toEqual([["r1 a", 80], ["r1 ", 10], ["r2 a", 5], [CHAT, 5]]);
  });

  it("says how much of the whole each is", () => {
    expect(shares(rows, "agent")[0]?.share).toBeCloseTo(0.65);
    expect(shares([], "run")).toEqual([]);
  });
});
