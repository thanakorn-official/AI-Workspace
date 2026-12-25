import { describe, expect, it } from "vitest";
import type { AgentStatus } from "../bindings/AgentStatus";
import type { SessionStatus } from "../bindings/SessionStatus";
import type { TaskStatus } from "../bindings/TaskStatus";
import { dictionariesForTest, messageKeys } from "./index";

// Records keyed by the Rust enums: the type check fails here when Rust gains a status.
const sessionStatuses: Record<SessionStatus, true> = {
  idle: true, planning: true, awaiting_plan_approval: true, executing: true, paused: true, integrating: true,
  verifying: true, completed: true, blocked: true, failed: true, cancelled: true,
};
const taskStatuses: Record<TaskStatus, true> = {
  pending: true, planning: true, ready: true, assigned: true, running: true, verifying: true, reviewing: true,
  changes_requested: true, retrying: true, awaiting_approval: true, completed: true, blocked: true, failed: true,
  skipped: true, interrupted: true, cancelled: true,
};
const agentStatuses: Record<AgentStatus, true> = {
  idle: true, assigned: true, running: true, waiting: true, completed: true, failed: true, paused: true, review: true,
};

describe("dictionaries", () => {
  it("translate every key, keep placeholders, and leave nothing empty", () => {
    for (const key of messageKeys) {
      const english = dictionariesForTest.en[key];
      const thai = dictionariesForTest.th[key];
      expect(thai.trim(), key).not.toBe("");
      const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
      expect(placeholders(thai), key).toEqual(placeholders(english));
    }
  });

  it("name every status Rust can report", () => {
    const all = [...Object.keys(sessionStatuses), ...Object.keys(taskStatuses), ...Object.keys(agentStatuses)];
    for (const status of all) {
      expect(messageKeys, status).toContain(`status.${status}`);
    }
  });
});
