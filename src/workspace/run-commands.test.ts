import { describe, expect, it } from "vitest";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { Team } from "../bindings/Team";
import { someAgentRunsCommands } from "./run-commands";

const agent = (id: string, change: Partial<AgentDefinition> = {}) =>
  ({ id, tools: ["read", "edit", "shell"], outputKind: "edit", enabled: true, ...change }) as unknown as AgentDefinition;
const team = (id: string, agentIds: string[], enabled = true) =>
  ({ id, enabled, levels: [{ id: "l", name: "L", agentIds }] }) as unknown as Team;

describe("whether a run has an agent that can run commands", () => {
  it("looks only at the teams chosen for the run", () => {
    const agents = [agent("a"), agent("b", { tools: ["read", "edit"] })];
    const teams = [team("one", ["a"]), team("two", ["b"])];
    expect(someAgentRunsCommands(agents, teams, ["one"])).toBe(true);
    expect(someAgentRunsCommands(agents, teams, ["two"])).toBe(false);
    expect(someAgentRunsCommands(agents, teams, ["two", "one"])).toBe(true);
  });

  it("counts only agents and teams that are on, and agents that edit files", () => {
    expect(someAgentRunsCommands([agent("a", { enabled: false })], [team("one", ["a"])], ["one"])).toBe(false);
    expect(someAgentRunsCommands([agent("a", { outputKind: "report" })], [team("one", ["a"])], ["one"])).toBe(false);
    expect(someAgentRunsCommands([agent("a")], [team("one", ["a"], false)], ["one"])).toBe(false);
    expect(someAgentRunsCommands([agent("a")], [team("one", ["a"])], [])).toBe(false);
  });
});
