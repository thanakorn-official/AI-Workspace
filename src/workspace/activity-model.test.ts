import { describe, expect, it } from "vitest";
import type { StoredEvent } from "../bindings/StoredEvent";
import { describe as line } from "./activity-model";

const event = (type: string, payload: unknown): StoredEvent => ({ sequence: 1, id: "e1", sessionId: "s", type, timestamp: "2026-12-19T10:00:00Z", payload });

describe("activity lines", () => {
  it("describe NOAH 2 events and link task lines to their task", () => {
    const task = line(event("task.status", { type: "task_status", session_id: "s", task_id: "t1", status: "failed", agent_id: "dev", detail: "Check failed" }));
    expect(task.taskId).toBe("t1");
    expect(task.tone).toBe("danger");
    expect(task.detail).toBe("Check failed");
    const switched = line(event("agent.switched", { type: "switched", session_id: "s", task_id: "t1", from: "claude_code", to: "codex_cli", reason: "x" }));
    expect(switched.tone).toBe("warn");
    expect(switched.taskId).toBe("t1");
    expect(switched.title).toBe("Claude Code could not be used; moved to Codex");
    const restored = line(event("files.restored", { type: "files_restored", session_id: "s", task_id: null, paths: ["a", "b"], reason: "Undo" }));
    expect(restored.title).toContain("2");
  });

  it("leave out a detail that only repeats the state", () => {
    const run = (status: string, detail: string) => line(event("session.status", { type: "run_status", session_id: "s", status, detail }));
    expect(run("planning", "Planning")).toMatchObject({ title: "Run: Planning", detail: "" });
    expect(run("paused", "Paused").detail).toBe("");
    expect(run("paused", "Codex is not signed in.").detail).toBe("Codex is not signed in.");
  });

  it("put NOAH 1 events in words and never show raw ids for known types", () => {
    expect(line(event("session.created", {})).title).toBe("Run created");
    expect(line(event("task.state", { taskId: "x", status: "ready" })).title).toBe("x: In queue");
    expect(line(event("review.completed", { taskId: "x", verdict: "FAIL", summary: "No label" })).tone).toBe("danger");
    expect(line(event("session.failed", { error: "boom" })).detail).toBe("boom");
    expect(line(event("something.new", {})).title).toBe("something.new");
  });

  it("tell a command that failed from one that worked", () => {
    const ran = (failed: boolean) => line(event("agent", { type: "agent", session_id: "s", task_id: "t1", agent_id: "dev", event: { type: "command", record: { command: "pnpm test", failed, exitCode: failed ? 1 : 0, output: "" } } }));
    expect(ran(false)).toMatchObject({ title: "dev ran a command", tone: "plain" });
    expect(ran(true)).toMatchObject({ title: "dev ran a command that failed", tone: "danger" });
  });

  it("name tasks and agents by title when the run's lists are known", () => {
    const names = { task: (id: string) => (id === "t1" ? "Review step" : id), agent: (id: string) => (id === "wf-t1" ? "Claude review" : id) };
    const task = line(event("task.status", { type: "task_status", session_id: "s", task_id: "t1", status: "completed", agent_id: "wf-t1", detail: "" }), names);
    expect(task.title).toBe("Review step: Done");
    expect(task.taskId).toBe("t1");
    const said = line(event("agent", { type: "agent", session_id: "s", task_id: "t1", agent_id: "wf-t1", event: { type: "text", text: "checking" } }), names);
    expect(said.title).toBe("Claude review");
    expect(said.detail).toBe("checking");
    // Without names, ids are shown as they are.
    expect(line(event("task.status", { type: "task_status", session_id: "s", task_id: "t1", status: "completed", agent_id: null, detail: "" })).title).toBe("t1: Done");
  });
});
