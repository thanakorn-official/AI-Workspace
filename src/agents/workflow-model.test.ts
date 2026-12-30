import { describe, expect, it } from "vitest";
import type { WorkflowDefinition } from "../bindings/WorkflowDefinition";
import type { WorkflowNode } from "../bindings/WorkflowNode";
import {
  addStep,
  blankStep,
  canvasSize,
  connect,
  disconnect,
  freeSpot,
  moveStep,
  NODE,
  outgoing,
  removeStep,
  renameRoutes,
  starterWorkflow,
  type StepNames,
} from "./workflow-model";

const names: StepNames = {
  start: "Start",
  implement: "Build",
  review: "Review",
  fix: "Apply the review",
  decision: "Decide",
  end: "End",
  approved: "approved",
  needsChanges: "needs changes",
  finished: "Workflow completed.",
};

function step(workflow: WorkflowDefinition, index: number): WorkflowNode {
  const node = workflow.nodes[index];
  if (!node) throw new Error(`no step ${index}`);
  return node;
}

function starter() {
  return starterWorkflow("Build and review", names, { build: "Build it", review: "Check it", fix: "Fix it" });
}

describe("workflow model", () => {
  it("starts from build, review and a decision with two routes", () => {
    const workflow = starter();
    expect(workflow.nodes.map((node) => node.type)).toEqual(["start", "agent", "agent", "decision", "end", "agent", "end"]);
    const decision = step(workflow, 3);
    const routes = outgoing(workflow, decision.id).map((edge) => [edge.outcome, edge.label]);
    expect(routes).toEqual([["approved", "approved"], ["needs_changes", "needs changes"]]);
    for (const node of workflow.nodes) expect(node.id).toMatch(/^[a-z0-9-]{1,60}$/);
    expect(workflow.id).toMatch(/^[a-z0-9-]{1,60}$/);
  });

  it("moves a decision route instead of adding a second one", () => {
    let workflow = starter();
    const decision = step(workflow, 3);
    const end = blankStep("end", { x: 900, y: 500 }, names);
    workflow = addStep(workflow, end);
    workflow = connect(workflow, decision.id, end.id, "approved");
    const approved = outgoing(workflow, decision.id).filter((edge) => edge.outcome === "approved");
    expect(approved).toHaveLength(1);
    expect(approved[0]?.target).toBe(end.id);
    // A route is required from a decision; a plain connection is refused.
    expect(connect(workflow, decision.id, end.id, null)).toBe(workflow);
  });

  it("refuses connections into Start, out of End and to the same step", () => {
    const workflow = starter();
    const start = step(workflow, 0);
    const build = step(workflow, 1);
    const end = step(workflow, 4);
    expect(connect(workflow, build.id, start.id)).toBe(workflow);
    expect(connect(workflow, end.id, build.id)).toBe(workflow);
    expect(connect(workflow, build.id, build.id)).toBe(workflow);
    // Connecting the same pair again keeps one connection.
    expect(outgoing(connect(workflow, start.id, build.id), start.id)).toHaveLength(1);
  });

  it("removes a step with its connections but never Start", () => {
    const workflow = starter();
    const review = step(workflow, 2);
    const without = removeStep(workflow, review.id);
    expect(without.nodes.some((node) => node.id === review.id)).toBe(false);
    expect(without.edges.some((edge) => edge.source === review.id || edge.target === review.id)).toBe(false);
    expect(removeStep(workflow, step(workflow, 0).id)).toBe(workflow);
    const first = workflow.edges[0];
    if (!first) throw new Error("no connection");
    expect(disconnect(workflow, first.id).edges).toHaveLength(workflow.edges.length - 1);
  });

  it("snaps moves to the grid and keeps steps on the canvas", () => {
    const moved = moveStep(starter(), step(starter(), 0).id, { x: 0, y: 0 });
    const workflow = starter();
    const node = step(workflow, 1);
    const next = moveStep(workflow, node.id, { x: 333, y: -50 });
    expect(step(next, 1).position).toEqual({ x: 340, y: 0 });
    expect(moved.nodes.length).toBe(7);
    const last = step(workflow, 6);
    expect(canvasSize(workflow).width).toBeGreaterThan(last.position.x + NODE.w);
    expect(canvasSize(moveStep(workflow, last.id, { x: 3000, y: 900 }))).toEqual({ width: 3240, height: 1016 });
  });

  it("puts a new step next to the selected one, below anything in the way", () => {
    const workflow = starter();
    const review = step(workflow, 2);
    // Right of the review is the decision, so the spot moves down.
    const spot = freeSpot(workflow, review);
    expect(spot.x).toBe(review.position.x + 240);
    expect(spot.y).toBeGreaterThan(review.position.y);
    // The names of a decision's two ways stand between it and what follows.
    const decision = step(workflow, 3);
    expect(freeSpot(workflow, decision).x - decision.position.x).toBe(300);
    expect(step(workflow, 4).position.x - decision.position.x).toBe(300);
    const lone = freeSpot(workflow, step(workflow, 6));
    expect(lone).toEqual({ x: step(workflow, 6).position.x + 240, y: step(workflow, 6).position.y });
  });

  it("renames a decision's routes on its connections too", () => {
    const workflow = starter();
    const decision = step(workflow, 3);
    const renamed = renameRoutes(workflow, decision.id, "ship", "rework");
    expect(outgoing(renamed, decision.id).map((edge) => edge.label)).toEqual(["ship", "rework"]);
  });
});
