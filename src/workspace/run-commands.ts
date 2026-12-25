/** Whether "Let agents run commands" can do anything for a run; kept apart from the screen so it can be tested. */
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { Team } from "../bindings/Team";

/** The engine's own rule: an agent that is on, edits files, has the tool, and is on a chosen team that is on. */
export function someAgentRunsCommands(agents: readonly AgentDefinition[], teams: readonly Team[], chosen: readonly string[]): boolean {
  const members = new Set(
    teams
      .filter((team) => team.enabled && chosen.includes(team.id))
      .flatMap((team) => team.levels.flatMap((level) => level.agentIds)),
  );
  return agents.some((agent) => agent.enabled && agent.outputKind === "edit" && agent.tools.includes("shell") && members.has(agent.id));
}
