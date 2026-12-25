import { describe, expect, it } from "vitest";
import type { StoredEvent } from "../bindings/StoredEvent";
import type { TaskRow } from "../bindings/TaskRow";
import type { TaskStatus } from "../bindings/TaskStatus";
import { attemptsOf, buildProgress, phaseOf, reasonKind } from "./progress-model";

function task(taskId: string, status: TaskStatus, detail = ""): TaskRow {
  return {
    sessionId: "run", taskId, status, assignedAgentId: "web", attempt: 1, detail, output: null,
    task: { id: taskId, title: taskId, description: "", specialty: "web", complexity: "medium", priority: "normal", dependencies: [], allowedPaths: [], acceptanceCriteria: [], verification: [], team: null },
  } as unknown as TaskRow;
}

let sequence = 0;
function status(taskId: string, state: TaskStatus, detail = ""): StoredEvent {
  sequence += 1;
  return { sequence, id: `e${sequence}`, sessionId: "run", type: "task.status", timestamp: "", payload: { type: "task_status", task_id: taskId, status: state, detail } };
}

describe("progress", () => {
  it("puts every status in one phase", () => {
    expect(phaseOf("completed")).toBe("passed");
    expect(phaseOf("failed")).toBe("failed");
    expect(phaseOf("cancelled")).toBe("stopped");
    expect(phaseOf("skipped")).toBe("skipped");
    for (const state of ["assigned", "running", "verifying", "reviewing", "changes_requested", "retrying"] as const) expect(phaseOf(state)).toBe("working");
    for (const state of ["pending", "ready", "blocked", "interrupted", "planning"] as const) expect(phaseOf(state)).toBe("waiting");
  });

  it("counts the phases and how much is over", () => {
    const progress = buildProgress([task("a", "completed"), task("b", "failed", "The review asked for changes: bad"), task("c", "running"), task("d", "skipped")], []);
    expect(progress.counts).toMatchObject({ passed: 1, failed: 1, working: 1, skipped: 1, waiting: 0 });
    expect(progress.finished).toBe(0.75);
    expect(progress.entries[1]?.reason).toBe("The review asked for changes: bad");
    expect(progress.entries[0]?.reason).toBe("");
  });

  it("lists each attempt with the reason it failed", () => {
    const events = [
      status("a", "running", "Attempt 1 of 3"),
      status("a", "changes_requested", "Short"),
      status("a", "retrying", "The review asked for changes: Short and the findings"),
      status("a", "running", "Attempt 2 of 3"),
      status("a", "completed"),
      status("b", "running", "Attempt 1 of 3"),
    ];
    expect(attemptsOf("a", events)).toEqual([
      { number: 1, outcome: "failed", reason: "The review asked for changes: Short and the findings" },
      { number: 2, outcome: "passed", reason: "" },
    ]);
    expect(attemptsOf("b", events)).toEqual([{ number: 1, outcome: "working", reason: "" }]);
  });

  it("falls back to the last attempt's reason when a failed task has no detail", () => {
    const events = [status("a", "running", "Attempt 1 of 1"), status("a", "retrying", "Changed files outside the allowed paths (x.css); those changes were undone")];
    expect(buildProgress([task("a", "failed", "")], events).entries[0]?.reason).toContain("outside the allowed paths");
  });

  it("names the kind of problem", () => {
    expect(reasonKind("The review asked for changes: x")).toBe("review");
    expect(reasonKind("The sign-off did not pass: x")).toBe("review");
    expect(reasonKind("Changed files outside the allowed paths (a); those changes were undone")).toBe("paths");
    expect(reasonKind("Claude Code has reached its usage limit; no API billing is used")).toBe("cli");
    expect(reasonKind("The review answered in the wrong format")).toBe("format");
    expect(reasonKind("Needs task 'a', which did not finish")).toBe("dependency");
    expect(reasonKind("Another task changed the same files first (a); trying again on the new version")).toBe("clash");
    expect(reasonKind("This task needs to run commands, but “Let agents run commands” is off for this run. Turn it on, then retry.")).toBe("commands");
    expect(reasonKind("something unexpected")).toBe("other");
  });

  it("names a failed check as one, whatever the file is called", () => {
    expect(reasonKind("Check failed: the file 'client.html' does not exist")).toBe("check");
    expect(reasonKind("Check failed: the file 'a.txt' could not be read")).toBe("check");
    expect(reasonKind("Check failed: 'clip.css' does not contain \"body\"")).toBe("check");
    expect(reasonKind("Check failed: the task changed no files")).toBe("check");
    expect(reasonKind("Claude Code did not finish (exit code 3): the file does not exist")).toBe("cli");
    expect(reasonKind("the CLI was stopped")).toBe("cli");
  });
});
