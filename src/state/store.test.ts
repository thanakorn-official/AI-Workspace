import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { ProjectSharing } from "../bindings/ProjectSharing";
import type { State } from "./store";

// The store reads saved choices when it loads; tests run without a browser.
const memory = new Map<string, string>();
let selectTeam: (state: State) => readonly AgentDefinition[];

beforeAll(async () => {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => void memory.set(key, value),
    removeItem: (key: string) => void memory.delete(key),
  });
  ({ selectTeam } = await import("./store"));
});

const agent = (id: string) => ({ id, name: id }) as unknown as AgentDefinition;
const view = (agents: AgentDefinition[], stepAgents: AgentDefinition[] | null) =>
  ({ agents, detail: stepAgents === null ? null : { stepAgents } }) as unknown as State;

describe("the team shown for a run", () => {
  it("is the agent list itself when the run has no workflow steps", () => {
    const agents = [agent("a"), agent("b")];
    expect(selectTeam(view(agents, null))).toBe(agents);
    expect(selectTeam(view(agents, []))).toBe(agents);
  });

  it("adds a workflow's step agents and keeps returning the same array until a list changes", () => {
    const agents = [agent("a")];
    const steps = [agent("wf-build"), agent("wf-check")];
    const first = selectTeam(view(agents, steps));
    expect(first.map((item) => item.id)).toEqual(["a", "wf-build", "wf-check"]);
    // The same lists give the same array, so React does not redraw on every store change.
    expect(selectTeam(view(agents, steps))).toBe(first);
    const otherSteps = [agent("wf-fix")];
    const second = selectTeam(view(agents, otherSteps));
    expect(second).not.toBe(first);
    expect(second.map((item) => item.id)).toEqual(["a", "wf-fix"]);
    const moreAgents = [agent("a"), agent("c")];
    expect(selectTeam(view(moreAgents, otherSteps)).map((item) => item.id)).toEqual(["a", "c", "wf-fix"]);
  });
});

describe("how the other PCs' copies compare", () => {
  const standing = (standing: "same" | "theirs"): ProjectSharing => ({
    shared: true,
    pcs: [{ pc: { id: "1", name: "DESK", address: "" }, standing, problem: null, doing: null }],
    undoFrom: null,
  });

  it("ignores an answer from before a pull, which would offer the same pull again", async () => {
    const { api } = await import("../api");
    const store = await import("./store");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await store.selectProject("C:\\shop");
    let answerLate: (sharing: ProjectSharing) => void = () => undefined;
    vi.spyOn(api, "projectSharing")
      .mockReturnValueOnce(new Promise((resolve) => (answerLate = resolve)))
      .mockResolvedValue(standing("same"));
    vi.spyOn(api, "pullProject").mockResolvedValue({ pulled: [], clash: null, problems: [] });

    const before = store.loadSharing();
    await store.pullProject("C:\\shop");
    answerLate(standing("theirs"));
    await before;
    expect(store.getState().sharing).toEqual(standing("same"));
  });
});
