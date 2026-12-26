import { describe, expect, it } from "vitest";
import type { TaskRow } from "../bindings/TaskRow";
import type { TaskStatus } from "../bindings/TaskStatus";
import { flowOf, goOf } from "./go-model";

const task = (taskId: string, status: TaskStatus, dependencies: string[] = []) =>
  ({ sessionId: "r", taskId, status, assignedAgentId: null, attempt: 1, detail: "", output: null, task: { title: taskId.toUpperCase(), dependencies } }) as unknown as TaskRow;

describe("Go", () => {
  it("says what is done, being worked on and next", () => {
    const go = goOf("executing", [task("a", "completed"), task("b", "running", ["a"]), task("c", "pending", ["b"]), task("d", "pending", ["c"]), task("e", "pending", ["a"])]);
    expect(go).toEqual({ done: 1, total: 5, failed: 0, working: ["B"], next: ["C", "E"], stage: null });
  });

  it("names the stage when no single task says it", () => {
    expect(goOf("planning", [])).toMatchObject({ total: 0, stage: "planning" });
    expect(goOf("verifying", [task("a", "completed")])).toMatchObject({ done: 1, stage: "checking" });
    expect(goOf(null, []).stage).toBeNull();
  });

  it("counts what failed, and offers no task that waits for it", () => {
    expect(goOf("failed", [task("a", "failed"), task("b", "blocked", ["a"])])).toMatchObject({ done: 0, failed: 1, next: [] });
  });

  it("tells which part of the run it is in", () => {
    expect(flowOf("planning", 0)).toEqual(["now", "later", "later"]);
    expect(flowOf("executing", 3)).toEqual(["done", "now", "later"]);
    expect(flowOf("verifying", 3)).toEqual(["done", "done", "now"]);
    expect(flowOf("completed", 3)).toEqual(["done", "done", "done"]);
    expect(flowOf("failed", 0)).toEqual(["failed", "later", "later"]);
    expect(flowOf("failed", 3)).toEqual(["done", "failed", "later"]);
    expect(flowOf("paused", 3)).toEqual(["done", "stopped", "later"]);
  });
});
