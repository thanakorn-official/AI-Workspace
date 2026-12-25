import { describe, expect, it } from "vitest";
import { readableLive } from "./live-text";

describe("live output", () => {
  it("keeps the agent's words and shows the summary instead of the JSON around it", () => {
    const raw = 'I will add the page now.{"summary":"Added the about page\\nwith a heading."}';
    expect(readableLive(raw)).toBe("I will add the page now.\nAdded the about page\nwith a heading.");
  });

  it("shows a half-written answer as far as it has arrived", () => {
    expect(readableLive('{"summ')).toBe("");
    expect(readableLive('{"summary":"Added the ab')).toBe("Added the ab");
    expect(readableLive('{"summary":"Added \\u0e01')).toBe("Added ก");
    expect(readableLive('{"summary":"cut at an escape \\')).toBe("cut at an escape ");
  });

  it("shows a plan as its goal and task titles", () => {
    const plan = JSON.stringify({
      goal: "A menu page",
      tasks: [
        { id: "t1", title: "Write the menu", description: "Long text", allowedPaths: ["menu.html"], verification: [{ type: "file_exists", path: "menu.html" }] },
        { id: "t2", title: "Style it", description: "More", allowedPaths: ["style.css"], verification: [] },
      ],
    });
    expect(readableLive(plan)).toBe("A menu page\n• Write the menu\n• Style it");
  });

  it("shows a review as its verdict, summary and findings", () => {
    const review = JSON.stringify({
      verdict: "FAIL",
      summary: "No heading.",
      findings: [{ severity: "high", file: "about.html", description: "The page has no h1.", requiredCorrection: "Add one." }],
      acceptanceCriteria: [{ criterion: "has a heading", passed: false }],
    });
    expect(readableLive(review)).toBe("FAIL\nNo heading.\n• The page has no h1.");
  });

  it("leaves text with braces that are not an answer alone", () => {
    expect(readableLive("Use { and } in the template.")).toBe("Use { and } in the template.");
  });

  it("handles one answer per attempt, one after another", () => {
    const raw = '{"summary":"first try"}Trying again.{"summary":"second try"}';
    expect(readableLive(raw)).toBe("first try\nTrying again.\nsecond try");
  });
});
