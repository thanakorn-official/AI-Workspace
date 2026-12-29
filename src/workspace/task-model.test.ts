import { describe, expect, it } from "vitest";
import type { TaskRow } from "../bindings/TaskRow";
import { pointsOf, stageOf } from "./task-model";

const task = (acceptanceCriteria: string[], output: unknown): TaskRow => ({
  sessionId: "r", taskId: "a", status: "completed", assignedAgentId: null, attempt: 1, detail: "", output,
  task: { id: "a", title: "a", description: "", specialty: "", complexity: "easy", team: null, needsCommands: false, priority: "normal", dependencies: [], allowedPaths: [], acceptanceCriteria, verification: [] },
});

describe("a task's details", () => {
  it("ticks what the reviewer said, by words or by place", () => {
    expect(pointsOf(task(["A", "B"], { criteria: [{ criterion: "B", passed: false }] }))).toEqual([{ text: "A", met: null }, { text: "B", met: false }]);
    expect(pointsOf(task(["A", "B"], { criteria: [{ criterion: "a is there", passed: true }, { criterion: "b", passed: false }] }))).toEqual([{ text: "A", met: true }, { text: "B", met: false }]);
  });

  it("claims nothing when nobody checked", () => {
    for (const output of [null, { summary: "x" }, { criteria: "all" }, { criteria: [null, { criterion: 1 }] }]) {
      expect(pointsOf(task(["A"], output))).toEqual([{ text: "A", met: null }]);
    }
  });

  it("knows the step of a task that is on its way", () => {
    expect(["ready", "running", "reviewing", "completed", "failed"].map((status) => stageOf(status as TaskRow["status"]))).toEqual(["wait", "work", "check", "done", null]);
  });
});
