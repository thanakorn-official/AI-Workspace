import { describe, expect, it } from "vitest";
import type { SessionStatus } from "../bindings/SessionStatus";
import type { StoredEvent } from "../bindings/StoredEvent";
import type { TaskRow } from "../bindings/TaskRow";
import type { TaskStatus } from "../bindings/TaskStatus";
import { fixesOf, heldBy } from "./fix-model";

function task(taskId: string, status: TaskStatus, detail = "", dependencies: string[] = []): TaskRow {
  return {
    sessionId: "r", taskId, status, assignedAgentId: null, attempt: 1, detail, output: null,
    task: { id: taskId, title: taskId, description: "", specialty: "", complexity: "easy", team: null, needsCommands: false, priority: "normal", dependencies, allowedPaths: [], acceptanceCriteria: [], verification: [] },
  };
}

function detail(status: SessionStatus, tasks: TaskRow[], running = false, note = "") {
  const events: StoredEvent[] = note ? [{ sequence: 1, id: "e", sessionId: "r", type: "run.status", timestamp: "", payload: { type: "run_status", detail: note } }] : [];
  const session = { id: "r", projectPath: "C:/p", requirement: "x", status, plan: null, checkpointRef: null, workflowName: null, workflow: null, createdAt: "", updatedAt: "" };
  return { session, tasks, events, running };
}

describe("what the user has to fix", () => {
  it("names the cause once, with what it holds up", () => {
    const tasks = [
      task("page", "failed", "Check failed: client.html does not exist"),
      task("style", "failed", "Needs task page", ["page"]),
      task("test", "blocked", "", ["style"]),
      task("other", "completed"),
    ];
    const fixes = fixesOf(detail("failed", tasks));
    expect(fixes.map((fix) => [fix.id, fix.kind, fix.holds, fix.action])).toEqual([["page", "check", 2, "retry"]]);
    expect(heldBy("other", tasks)).toBe(0);
  });

  it("leads to the place where each kind is fixed", () => {
    const of = (text: string) => fixesOf(detail("failed", [task("a", "failed", text)]))[0]?.action;
    expect(of("Claude Code is not signed in")).toBe("accounts");
    expect(of("No enabled agent can do this")).toBe("agents");
    expect(of("This task needs to run commands, such as a build")).toBe("commands");
    expect(of("The review asked for changes: no title")).toBe("retry");
  });

  it("offers nothing to press while the run still works", () => {
    expect(fixesOf(detail("executing", [task("a", "failed", "x"), task("b", "running")], true))).toMatchObject([{ id: "a", action: null }]);
  });

  it("says why a run without tasks failed, and that a paused one waits", () => {
    expect(fixesOf(detail("failed", [], false, "The plan was empty"))).toMatchObject([{ kind: "run", text: "The plan was empty", action: "retry" }]);
    expect(fixesOf(detail("failed", [], false, "Codex is not signed in"))).toMatchObject([{ kind: "cli", action: "accounts" }]);
    expect(fixesOf(detail("paused", [task("a", "ready")]))).toMatchObject([{ kind: "paused", tone: "warning", action: "resume" }]);
  });

  it("is quiet when all is well", () => {
    expect(fixesOf(detail("completed", [task("a", "completed")]))).toEqual([]);
    expect(fixesOf(detail("executing", [task("a", "running")], true))).toEqual([]);
    expect(fixesOf(null)).toEqual([]);
    expect(fixesOf(null, "Git is missing")).toMatchObject([{ kind: "engine", action: null }]);
  });
});
