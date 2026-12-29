import { describe, expect, it } from "vitest";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { AgentGroup } from "../bindings/AgentGroup";
import type { Team } from "../bindings/Team";
import type { TaskRow } from "../bindings/TaskRow";
import type { TaskStatus } from "../bindings/TaskStatus";
import { OTHER_LANE, agentNodeStatus, agentStatus, buildTree, laneOf, nodeId, parseAgentNode, teamAgentIds, type TreeInput } from "./tree-model";

function agent(id: string, group: AgentGroup, enabled = true): AgentDefinition {
  return {
    id, name: id, group, specialty: id, description: "d", goal: "g", systemPrompt: "", icon: "", providerId: "claude_code",
    followOrchestrator: false, modelId: "auto", effort: null, tools: ["read"], pathPermissions: ["**"], useProjectMemory: true, outputKind: "edit",
    timeoutMs: 600_000, maxAttempts: 2, enabled, builtIn: true,
  };
}

function task(id: string, holder: string | null, status: TaskStatus, team: string | null = null, dependencies: string[] = [], complexity: AgentGroup = "easy"): TaskRow {
  return {
    sessionId: "run", taskId: id, status, assignedAgentId: holder, attempt: 1, detail: "", output: null,
    task: {
      id, title: id, description: "d", specialty: "x", complexity, team, needsCommands: false, priority: "normal", dependencies,
      allowedPaths: ["**"], acceptanceCriteria: ["ok"], verification: [],
    },
  };
}

function team(id: string, agentIds: string[], builtIn = false, enabled = true): Team {
  return { id, name: id, description: `${id} team`, icon: "users", enabled, levels: [{ name: "Level 1", agentIds }], builtIn };
}

const agents = [agent("writer", "easy"), agent("finder", "easy"), agent("dev", "medium"), agent("arch", "hard", false)];
const teams = [team("noah-team", ["writer", "finder", "dev", "arch"], true), team("web", ["writer", "finder", "dev"]), team("ops", ["arch"], false, false)];

function input(overrides: Partial<TreeInput> = {}): TreeInput {
  return { orchestrator: null, agents, teams, tasks: [], runStatus: null, collapsed: new Set(), showIdle: false, ...overrides };
}

describe("agent tree", () => {
  it("shows every enabled team with its agents when there is no run, disabled agents marked", () => {
    const tree = buildTree(input());
    const ids = tree.nodes.map((node) => node.id);
    expect(ids).toContain("orchestrator");
    expect(ids).toContain(nodeId.team("noah-team"));
    expect(ids).toContain(nodeId.team("web"));
    // A team that is switched off has no lane of its own.
    expect(ids).not.toContain(nodeId.team("ops"));
    // An agent in two teams is in both lanes, under different ids.
    expect(ids).toContain(nodeId.agent("web", "writer"));
    expect(ids).toContain(nodeId.agent("noah-team", "writer"));
    expect(tree.nodes.find((node) => node.id === nodeId.agent("noah-team", "arch"))?.disabled).toBe(true);
    expect(tree.edges.filter((edge) => edge.from === "orchestrator")).toHaveLength(2);
  });

  it("puts a task in the team it names, under its agent, and folds idle agents of that team", () => {
    const tree = buildTree(input({ tasks: [task("t1", "writer", "running", "web"), task("t2", "dev", "ready", "web", ["t1"], "medium")], runStatus: "executing" }));
    // Only the team with work has a lane during a run.
    expect(tree.nodes.filter((node) => node.kind === "team").map((node) => node.teamId)).toEqual(["web"]);
    const writer = tree.nodes.find((node) => node.id === nodeId.agent("web", "writer"));
    const t1 = tree.nodes.find((node) => node.id === nodeId.task("t1"));
    expect(writer?.status).toBe("running");
    expect(t1 && writer && t1.y > writer.y).toBe(true);
    expect(tree.nodes.find((node) => node.id === nodeId.agent("web", "finder"))).toBeUndefined();
    expect(tree.nodes.find((node) => node.id === nodeId.idle("web"))?.hidden).toBe(1);
    expect(tree.edges.find((edge) => edge.id === "dep:t1->t2")?.kind).toBe("dependency");
    expect(tree.edges.find((edge) => edge.to === nodeId.task("t1"))?.active).toBe(true);
    expect(tree.nodes.find((node) => node.id === nodeId.team("web"))?.status).toBe("running");
  });

  it("finds the lane of work from older runs, which name no team", () => {
    expect(laneOf(task("a", "writer", "ready"), teams)).toBe("web");
    expect(laneOf(task("a", "arch", "ready"), teams)).toBe("ops");
    expect(laneOf(task("a", "writer", "ready", "noah-team"), teams)).toBe("noah-team");
    expect(laneOf(task("a", "writer", "ready", "gone-team"), teams)).toBe("web");
    expect(laneOf(task("a", "stranger", "ready"), teams)).toBe(OTHER_LANE);
    expect(laneOf(task("a", null, "ready"), teams)).toBe(OTHER_LANE);
  });

  it("keeps tasks of a deleted agent and unassigned tasks visible in a lane of their own", () => {
    const tree = buildTree(input({ tasks: [task("gone", "removed-agent", "completed"), task("open", null, "ready")], runStatus: "paused" }));
    const missing = tree.nodes.find((node) => node.id === nodeId.agent(OTHER_LANE, "removed-agent"));
    expect(missing?.missing).toBe(true);
    expect(tree.nodes.find((node) => node.id === nodeId.task("open"))?.teamId).toBe(OTHER_LANE);
    expect(tree.nodes.find((node) => node.id === nodeId.agent(OTHER_LANE, "unassigned"))).toBeDefined();
  });

  it("hides what a collapsed team or agent holds and counts it", () => {
    const tasks = [task("t1", "writer", "completed", "web"), task("t2", "writer", "completed", "web")];
    const collapsedAgent = buildTree(input({ tasks, collapsed: new Set([nodeId.agent("web", "writer")]) }));
    expect(collapsedAgent.nodes.some((node) => node.kind === "task")).toBe(false);
    expect(collapsedAgent.nodes.find((node) => node.id === nodeId.agent("web", "writer"))?.hidden).toBe(2);
    const collapsedTeam = buildTree(input({ showIdle: true, collapsed: new Set([nodeId.team("web")]) }));
    expect(collapsedTeam.nodes.some((node) => node.kind === "agent" && node.teamId === "web")).toBe(false);
    expect(collapsedTeam.nodes.find((node) => node.id === nodeId.team("web"))?.hidden).toBe(3);
  });

  it("derives agent status from the tasks it holds", () => {
    expect(agentStatus([], "executing")).toBe("idle");
    expect(agentStatus([task("a", "x", "reviewing")], "executing")).toBe("review");
    expect(agentStatus([task("a", "x", "ready")], "paused")).toBe("paused");
    expect(agentStatus([task("a", "x", "failed"), task("b", "x", "completed")], "failed")).toBe("failed");
    expect(agentStatus([task("a", "x", "completed")], "completed")).toBe("completed");
    expect(agentStatus([task("a", "x", "cancelled")], "cancelled")).toBe("idle");
  });

  it("counts a team's finished tasks, and shows the failure once the run has failed", () => {
    const tasks = [task("a", "writer", "completed", "web"), task("b", "writer", "failed", "web"), task("c", "writer", "ready", "web")];
    const tree = buildTree(input({ tasks, runStatus: "failed" }));
    expect(tree.nodes.find((node) => node.id === nodeId.team("web"))).toMatchObject({ done: 1, children: 3 });
    expect(agentStatus(tasks, "failed")).toBe("failed");
    expect(agentStatus(tasks, "executing")).toBe("waiting");
  });

  it("folds the tasks of a busy agent, but never one that works or failed", () => {
    const tasks = Array.from({ length: 12 }, (_, index) => task(`t${index}`, "writer", index === 10 ? "running" : index === 11 ? "failed" : "completed", "web"));
    const agent = nodeId.agent("web", "writer");
    const folded = buildTree(input({ tasks, runStatus: "executing" }));
    const shown = folded.nodes.filter((node) => node.kind === "task").map((node) => node.taskId);
    expect(shown).toEqual(["t0", "t1", "t2", "t10", "t11"]);
    expect(folded.nodes.find((node) => node.id === nodeId.more(agent))?.hidden).toBe(7);
    const opened = buildTree(input({ tasks, runStatus: "executing", opened: new Set([nodeId.more(agent)]) }));
    expect(opened.nodes.filter((node) => node.kind === "task")).toHaveLength(12);
    expect(opened.nodes.some((node) => node.kind === "more")).toBe(false);
  });

  it("never overlaps two boxes in a lane", () => {
    const tasks = ["a", "b", "c"].map((id) => task(id, "writer", "completed", "web"));
    const tree = buildTree(input({ tasks, showIdle: true }));
    const lane = tree.nodes.filter((node) => node.teamId === "web" && node.kind !== "team").sort((x, y) => x.y - y.y);
    for (let index = 1; index < lane.length; index += 1) {
      const above = lane[index - 1]!;
      expect(lane[index]!.y).toBeGreaterThanOrEqual(above.y + above.h);
    }
  });

  it("marks an agent whose steps were all on a route not taken as skipped, not done", () => {
    const tasks = [task("fix", "writer", "skipped", "web"), task("ship", "finder", "completed", "web"), task("other", "finder", "skipped", "web")];
    expect(agentNodeStatus([tasks[0]!], "completed")).toBe("skipped");
    expect(agentNodeStatus([tasks[1]!, tasks[2]!], "completed")).toBe("completed");
    expect(agentNodeStatus([], "completed")).toBe("idle");
    const tree = buildTree(input({ tasks, runStatus: "completed" }));
    expect(tree.nodes.find((node) => node.id === nodeId.agent("web", "writer"))?.status).toBe("skipped");
    expect(tree.nodes.find((node) => node.id === nodeId.agent("web", "finder"))?.status).toBe("completed");
  });

  it("lists the agents of every level of a team in order", () => {
    const two: Team = { ...team("x", []), levels: [{ name: "Draft", agentIds: ["a", "b"] }, { name: "Review", agentIds: ["c"] }] };
    expect(teamAgentIds(two)).toEqual(["a", "b", "c"]);
  });

  it("reads an agent node's lane and agent back from its id", () => {
    expect(parseAgentNode(nodeId.agent("web", "writer"))).toEqual({ teamId: "web", agentId: "writer" });
    expect(parseAgentNode("task:x")).toBeNull();
  });
});
