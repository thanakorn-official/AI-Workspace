import { describe, expect, it } from "vitest";
import { runTitle } from "./run-title";

describe("run title", () => {
  it("takes the marks off a pasted document", () => {
    expect(runTitle("# MASTER PROMPT: Redesign\n\n---\nYou are a **Senior Designer** with `care`.\n- One")).toEqual({
      title: "MASTER PROMPT: Redesign",
      more: "You are a Senior Designer with care. One",
    });
  });

  it("leaves a plain request as it is", () => {
    expect(runTitle("Add a menu page and style it.")).toEqual({ title: "Add a menu page and style it.", more: "" });
    expect(runTitle("แก้หน้าแรก 2 * 3 * 4")).toEqual({ title: "แก้หน้าแรก 2 * 3 * 4", more: "" });
    expect(runTitle("???")).toEqual({ title: "???", more: "" });
  });
});
