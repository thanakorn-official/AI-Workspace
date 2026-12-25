/** The rules for editing several agents at once; kept apart from the screen so they can be tested. */
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { OutputKind } from "../bindings/OutputKind";
import type { ProviderId } from "../bindings/ProviderId";

export const TOOLS = ["read", "edit", "shell"] as const;
export type Toggle = "keep" | "on" | "off";

export interface Changes {
  /** "orchestrator": use whatever CLI and model the Orchestrator has. */
  providerId: ProviderId | "keep" | "orchestrator";
  modelId: string;
  outputKind: OutputKind | "keep";
  tools: Record<(typeof TOOLS)[number], Toggle>;
  enabled: Toggle;
  timeoutMinutes: string;
  maxAttempts: string;
}

export const KEEP: Changes = {
  providerId: "keep",
  modelId: "keep",
  outputKind: "keep",
  tools: { read: "keep", edit: "keep", shell: "keep" },
  enabled: "keep",
  timeoutMinutes: "",
  maxAttempts: "",
};

/** One agent with the chosen changes; the rest of it stays as it was. */
export function applyChanges(agent: AgentDefinition, changes: Changes): AgentDefinition {
  const next = { ...agent };
  if (changes.providerId === "orchestrator") {
    next.followOrchestrator = true;
    return withRest(next, agent, changes);
  }
  if (changes.providerId !== "keep") {
    next.followOrchestrator = false;
    next.providerId = changes.providerId;
    if (changes.modelId === "keep") next.modelId = "auto";
  }
  if (changes.modelId !== "keep") next.modelId = changes.modelId;
  return withRest(next, agent, changes);
}

/** The agent as it works in a run: with the Orchestrator's CLI and model when it follows it. The engine does the same. */
export function following(agent: AgentDefinition, orchestrator: AgentDefinition | null): AgentDefinition {
  if (!agent.followOrchestrator || !orchestrator) return agent;
  return { ...agent, providerId: orchestrator.providerId, modelId: orchestrator.modelId, effort: orchestrator.effort };
}

function withRest(next: AgentDefinition, agent: AgentDefinition, changes: Changes): AgentDefinition {
  if (changes.outputKind !== "keep") next.outputKind = changes.outputKind;
  let tools = [...agent.tools];
  for (const tool of TOOLS) {
    if (changes.tools[tool] === "on" && !tools.includes(tool)) tools.push(tool);
    if (changes.tools[tool] === "off") tools = tools.filter((item) => item !== tool);
  }
  next.tools = TOOLS.filter((tool) => tools.includes(tool));
  if (changes.enabled !== "keep") next.enabled = changes.enabled === "on";
  if (changes.timeoutMinutes !== "") next.timeoutMs = Math.max(1, Number(changes.timeoutMinutes)) * 60_000;
  if (changes.maxAttempts !== "") next.maxAttempts = Number(changes.maxAttempts);
  return next;
}

