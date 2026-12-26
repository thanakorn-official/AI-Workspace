import { describe, expect, it } from "vitest";
import type { Pcs } from "../bindings/Pcs";
import type { ProjectSharing } from "../bindings/ProjectSharing";
import type { Standing } from "../bindings/Standing";
import { namesOf, pullSummary, syncState } from "./pull-model";

const pcs = (on: boolean): Pcs => ({ on, name: "DESK", hasKey: on, multiDesk: false, addresses: [], linked: [], problem: null });
const sharing = (...standings: Array<Standing | null>): ProjectSharing => ({
  shared: true,
  undoFrom: null,
  pcs: standings.map((standing, index) => ({ pc: { id: String(index), name: `PC${index}`, address: "" }, standing, problem: standing ? null : "x", doing: null })),
});

describe("the pull button", () => {
  it("offers to pull as soon as one PC has something new", () => {
    expect(syncState(null, null)).toBeNull();
    expect(syncState(pcs(false), sharing("theirs"))).toBe("off");
    expect(syncState(pcs(true), null)).toBeNull();
    expect(syncState(pcs(true), { shared: false, pcs: [], undoFrom: null })).toBe("private");
    expect(syncState(pcs(true), sharing())).toBe("alone");
    expect(syncState(pcs(true), sharing("same", "theirs", "ours"))).toBe("news");
    expect(syncState(pcs(true), sharing("same", "ours"))).toBe("ours");
    expect(syncState(pcs(true), sharing("same", null))).toBe("same");
    expect(syncState(pcs(true), sharing(null))).toBe("problem");
    expect(namesOf(sharing("theirs", "same", "theirs"), "theirs")).toBe("PC0, PC2");
  });

  it("says what came, and what did not", () => {
    const part = { path: "", files: 3, commits: 2, apart: false, added: false, skipped: false };
    const done = pullSummary({ pulled: [{ pc: "LAPTOP", parts: [part, { ...part, path: "shop", files: 1, commits: 0, apart: true }] }], clash: null, problems: [] });
    expect(done.kind).toBe("info");
    expect(done.text).toContain("LAPTOP");
    expect(done.text).toContain("Files brought over: 4");
    expect(done.text).toContain("commits: 2");
    expect(done.text).toContain("shop");
    const lost = pullSummary({ pulled: [], clash: null, problems: ["LAPTOP: The connection to the other PC was lost. Try again."] });
    expect(lost.kind).toBe("error");
    expect(lost.text).toMatch(/^LAPTOP: /);
    expect(pullSummary({ pulled: [], clash: null, problems: [] }).text).toBe("Nothing new on the other PCs.");
  });
});
