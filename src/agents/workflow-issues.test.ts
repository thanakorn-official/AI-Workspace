import { describe, expect, it } from "vitest";
import type { WorkflowIssue } from "../bindings/WorkflowIssue";
import { dictionariesForTest, messageKeys } from "../i18n";
import { issueText } from "./workflow-issues";

describe("workflow issues", () => {
  it("are put in words with the step's name filled in", () => {
    const issue: WorkflowIssue = { kind: "routeCount", step: "Gate", approved: "Ship", needsChanges: "Fix" };
    expect(issueText(issue)).toBe("Decision “Gate” needs one “Ship” route and one “Fix” route.");
    expect(issueText({ kind: "noConnectionIn", step: "Build" })).toBe("“Build” needs a connection coming in.");
    expect(issueText({ kind: "loop" })).not.toContain("{");
  });

  it("have Thai words with the same blanks as the English", () => {
    const blanks = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
    const keys = messageKeys.filter((key) => key.startsWith("wfIssue."));
    expect(keys.length).toBe(30);
    for (const key of keys) expect(blanks(dictionariesForTest.th[key])).toEqual(blanks(dictionariesForTest.en[key]));
  });
});
