import { describe, expect, it } from "vitest";
import { freeId, slug } from "./ids";

describe("ids", () => {
  it("are written with a-z, 0-9 and dashes", () => {
    expect(slug("  UI Designer (v2) ")).toBe("ui-designer-v2");
    expect(slug("Café Éclair")).toBe("cafe-eclair");
    expect(slug("นักออกแบบ")).toBe("");
    expect(slug(`${"a".repeat(59)} b`)).toBe("a".repeat(59));
  });

  it("are not given twice", () => {
    expect(freeId("Reviewer", "agent", [])).toBe("reviewer");
    expect(freeId("Reviewer", "agent", ["reviewer", "reviewer-2"])).toBe("reviewer-3");
  });

  it("are made up for a name in another script", () => {
    expect(freeId("ทีมเว็บ", "team", [])).toMatch(/^team-[a-z0-9]{1,6}$/);
  });
});
