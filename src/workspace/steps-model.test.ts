import { describe, expect, it } from "vitest";
import type { ProviderEvent } from "../bindings/ProviderEvent";
import type { StoredEvent } from "../bindings/StoredEvent";
import { PLANNING, buildTimelines } from "./steps-model";

let sequence = 0;
function stored(payload: unknown): StoredEvent {
  sequence += 1;
  return { sequence, id: `e${sequence}`, sessionId: "run", type: "agent.event", timestamp: "", payload };
}
const did = (taskId: string | null, agentId: string, event: ProviderEvent) => stored({ type: "agent", session_id: "run", task_id: taskId, agent_id: agentId, event });
const attempt = (taskId: string, number: number) => stored({ type: "task_status", session_id: "run", task_id: taskId, status: "running", agent_id: "web", detail: `Attempt ${number} of 3` });
const step = (change: Partial<Extract<ProviderEvent, { type: "step" }>["record"]>): ProviderEvent => ({ type: "step", record: { kind: "read", tool: "Read", subject: "a.ts", output: "", lines: 12, failed: false, ...change } });

describe("what an agent did, step by step", () => {
  it("keeps each task's steps apart, in order, under the agent that did them", () => {
    const lines = buildTimelines([
      did(null, "orchestrator", step({ subject: "README.md" })),
      attempt("t1", 1),
      did("t1", "web", step({ kind: "note", tool: "", subject: "Reading first.", lines: null })),
      did("t2", "api", step({ subject: "b.ts" })),
      did("t1", "web", { type: "command", record: { command: "npm test", about: "Run the tests", failed: true, exitCode: 1, output: "1 failed" } }),
      did("t1", "reviewer", step({ subject: "a.ts" })),
    ]);
    expect(lines.get(PLANNING)?.map((line) => line.kind)).toEqual(["agent", "tool"]);
    expect(lines.get("t2")).toHaveLength(2);
    expect(lines.get("t1")).toMatchObject([
      { kind: "agent", agentId: "web" },
      { kind: "note", text: "Reading first." },
      { kind: "tool", tool: "Shell", about: "Run the tests", input: "npm test", output: "1 failed", failed: true, change: false },
      { kind: "agent", agentId: "reviewer" },
      { kind: "tool", tool: "Read", about: "a.ts", input: "", lines: 12, failed: false },
    ]);
  });

  it("marks a second attempt and shows what an edit changed", () => {
    const lines = buildTimelines([
      attempt("t1", 1),
      did("t1", "web", step({ kind: "write", tool: "Edit", output: "-one\n+two", lines: null })),
      attempt("t1", 2),
      did("t1", "web", step({})),
    ]).get("t1");
    expect(lines?.map((line) => line.kind)).toEqual(["agent", "tool", "attempt", "agent", "tool"]);
    expect(lines?.[1]).toMatchObject({ change: true, output: "-one\n+two" });
    expect(lines?.[2]).toMatchObject({ number: 2 });
  });

  it("reads commands saved before they had a description, and skips everything else", () => {
    const old = did("t1", "web", { type: "command", record: { command: "npm test", failed: false, exitCode: null, output: "" } as never });
    expect(buildTimelines([old]).get("t1")?.[1]).toMatchObject({ about: "", input: "npm test" });
    expect(buildTimelines([did("t1", "web", { type: "session", id: "s" }), stored(null), stored({ type: "run_status" })]).size).toBe(0);
  });
});
