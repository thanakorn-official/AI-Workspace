import { describe, expect, it } from "vitest";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import { applyChanges, following } from "./bulk";

const agent: AgentDefinition = {
  id: "web", name: "Web", group: "medium", specialty: "frontend", description: "", goal: "", systemPrompt: "", icon: "",
  followOrchestrator: false, providerId: "codex_cli", modelId: "gpt-5", effort: null, tools: ["read", "edit"], pathPermissions: ["**"],
  useProjectMemory: true, outputKind: "edit", timeoutMs: 30 * 60_000, maxAttempts: 2, enabled: true, builtIn: false,
};
const keep = {
  providerId: "keep" as const, modelId: "keep", outputKind: "keep" as const,
  tools: { read: "keep" as const, edit: "keep" as const, shell: "keep" as const },
  enabled: "keep" as const, timeoutMinutes: "", maxAttempts: "",
};

describe("bulk changes", () => {
  it("leave an agent as it is when nothing is chosen", () => {
    expect(applyChanges(agent, keep)).toEqual(agent);
  });

  it("add one tool and keep the others, in the usual order", () => {
    const next = applyChanges(agent, { ...keep, tools: { ...keep.tools, shell: "on" } });
    expect(next.tools).toEqual(["read", "edit", "shell"]);
    expect(applyChanges(next, { ...keep, tools: { ...keep.tools, edit: "off" } }).tools).toEqual(["read", "shell"]);
  });

  it("a new CLI starts on its automatic model unless a model is picked", () => {
    expect(applyChanges(agent, { ...keep, providerId: "claude_code" })).toMatchObject({ providerId: "claude_code", modelId: "auto" });
    expect(applyChanges(agent, { ...keep, providerId: "claude_code", modelId: "opus" }).modelId).toBe("opus");
  });

  it("following the Orchestrator keeps the agent's own choice, and picking a CLI ends it", () => {
    const next = applyChanges(agent, { ...keep, providerId: "orchestrator" });
    expect(next).toMatchObject({ followOrchestrator: true, providerId: "codex_cli", modelId: "gpt-5" });
    expect(applyChanges(next, { ...keep, providerId: "claude_code" })).toMatchObject({ followOrchestrator: false, providerId: "claude_code", modelId: "auto" });
    expect(applyChanges(next, { ...keep, enabled: "off" }).followOrchestrator).toBe(true);
    const lead = { ...agent, id: "orchestrator", providerId: "claude_code" as const, modelId: "opus" };
    expect(following(next, lead)).toMatchObject({ id: "web", providerId: "claude_code", modelId: "opus" });
    expect(following(agent, lead)).toBe(agent);
    expect(following(next, null)).toBe(next);
  });

  it("numbers and the switch change only when given", () => {
    const next = applyChanges(agent, { ...keep, enabled: "off", timeoutMinutes: "45", maxAttempts: "3" });
    expect(next).toMatchObject({ enabled: false, timeoutMs: 45 * 60_000, maxAttempts: 3, name: "Web" });
  });
});
