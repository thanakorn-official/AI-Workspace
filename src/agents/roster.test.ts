import { describe, expect, it } from "vitest";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { Team } from "../bindings/Team";
import { EVERYONE, grouped, roster, teamOf, type Staff } from "./roster";

const agent = (id: string, patch: Partial<AgentDefinition> = {}): AgentDefinition => ({
  id, name: id, group: "easy", specialty: "developer", description: "", goal: "", systemPrompt: "", icon: "", followOrchestrator: false, providerId: "claude_code", modelId: "auto",
  effort: null, tools: ["read"], pathPermissions: ["**"], useProjectMemory: true, outputKind: "edit", timeoutMs: 60_000, maxAttempts: 1, enabled: true, builtIn: false, ...patch,
});
const team = (id: string, agentIds: string[], builtIn = false): Team => ({ id, name: id, description: "", icon: "users", enabled: true, levels: [{ name: "1", agentIds }], builtIn });

const staff: Staff = {
  agents: [agent("b2"), agent("b10", { providerId: "codex_cli", outputKind: "review" }), agent("a", { enabled: false, followOrchestrator: true })],
  teams: [team("everyone", ["a", "b2"], true), team("web", ["b2"])],
  lead: agent("lead", { providerId: "antigravity" }),
};
const ids = (agents: readonly AgentDefinition[]) => agents.map(({ id }) => id);

describe("the agents that are shown", () => {
  it("are in the order of their names, numbers counted", () => {
    expect(ids(roster(staff, EVERYONE, "name"))).toEqual(["a", "b2", "b10"]);
    expect(ids(roster(staff, EVERYONE, "name-desc"))).toEqual(["b10", "b2", "a"]);
    expect(ids(roster(staff, EVERYONE, "status"))).toEqual(["b2", "b10", "a"]);
  });

  it("are narrowed by each filter", () => {
    const shown = (patch: Partial<typeof EVERYONE>) => ids(roster(staff, { ...EVERYONE, ...patch }, "name"));
    expect(shown({ query: " B " })).toEqual(["b2", "b10"]);
    expect(shown({ team: "web" })).toEqual(["b2"]);
    expect(shown({ team: "none" })).toEqual(["b10"]);
    expect(shown({ kind: "review" })).toEqual(["b10"]);
    expect(shown({ status: "off" })).toEqual(["a"]);
  });

  it("count one that follows the Orchestrator with the Orchestrator's CLI", () => {
    const shown = (cli: typeof EVERYONE.cli) => ids(roster(staff, { ...EVERYONE, cli }, "name"));
    expect(shown("antigravity")).toEqual(["a"]);
    expect(shown("claude_code")).toEqual(["b2"]);
    expect(shown("orchestrator")).toEqual(["a"]);
  });
});

describe("the headings", () => {
  const under = (by: Parameters<typeof grouped>[2]) => grouped(roster(staff, EVERYONE, "name"), staff, by).map(({ key, agents }) => [key, ids(agents)]);

  it("are left out when nothing is to be grouped", () => {
    expect(under("none")).toEqual([["all", ["a", "b2", "b10"]]]);
  });

  it("follow the order of the teams, and those without one come last", () => {
    expect(under("team")).toEqual([["everyone", ["a"]], ["web", ["b2"]], ["none", ["b10"]]]);
    expect(teamOf(staff.agents[0]!, staff.teams)?.id).toBe("web");
  });

  it("put those that are on first", () => {
    expect(under("status")).toEqual([["on", ["b2", "b10"]], ["off", ["a"]]]);
    expect(under("mode")).toEqual([["edit", ["a", "b2"]], ["review", ["b10"]]]);
  });
});
