/**
 * Editing a workflow as data: add, move, connect and remove steps. Pure, so it is tested without a
 * window. Whether a workflow can run is decided in Rust (check_workflow); the editor shows the answer.
 */
import type { Outcome } from "../bindings/Outcome";
import type { ProviderId } from "../bindings/ProviderId";
import type { WorkflowDefinition } from "../bindings/WorkflowDefinition";
import type { WorkflowEdge } from "../bindings/WorkflowEdge";
import type { WorkflowNode } from "../bindings/WorkflowNode";

export const NODE = { w: 200, h: 76 } as const;
export const GRID = 20;
/** Space between steps placed by NOAH. */
export const GAP = 40;
const MARGIN = 240;

export type StepKind = "implement" | "review" | "decision" | "end";
export type AgentNode = Extract<WorkflowNode, { type: "agent" }>;
export type DecisionNode = Extract<WorkflowNode, { type: "decision" }>;
export type EndNode = Extract<WorkflowNode, { type: "end" }>;

/** Names for new steps, in the user's language. */
export interface StepNames {
  start: string;
  implement: string;
  review: string;
  /** The starter's step that applies a review's findings. */
  fix: string;
  decision: string;
  end: string;
  approved: string;
  needsChanges: string;
  finished: string;
}

export function newId(): string {
  return crypto.randomUUID();
}

function snap(value: number): number {
  return Math.max(0, Math.round(value / GRID) * GRID);
}

export function blankStep(kind: StepKind, position: { x: number; y: number }, names: StepNames, provider: ProviderId = "claude_code"): WorkflowNode {
  const at = { x: snap(position.x), y: snap(position.y) };
  if (kind === "decision") {
    return { type: "decision", id: newId(), name: names.decision, position: at, routeLabels: { approved: names.approved, needs_changes: names.needsChanges } };
  }
  if (kind === "end") return { type: "end", id: newId(), name: names.end, position: at, summary: names.finished };
  return {
    type: "agent",
    id: newId(),
    name: kind === "review" ? names.review : names.implement,
    position: at,
    mode: kind,
    providerId: provider,
    modelId: "auto",
    instruction: "",
    includePreviousOutput: true,
  };
}

function edge(source: string, target: string, outcome: Outcome | null, label: string | null): WorkflowEdge {
  return { id: newId(), source, target, outcome, label };
}

/**
 * A workflow to start from: build, review, then either finish or apply the review's findings.
 * `instructions` fills the two working steps and the review.
 */
export function starterWorkflow(name: string, names: StepNames, instructions: { build: string; review: string; fix: string }): WorkflowDefinition {
  const column = (index: number) => 40 + index * (NODE.w + GAP);
  const start: WorkflowNode = { type: "start", id: newId(), name: names.start, position: { x: column(0), y: 120 } };
  const build = { ...(blankStep("implement", { x: column(1), y: 120 }, names) as AgentNode), instruction: instructions.build };
  const review = { ...(blankStep("review", { x: column(2), y: 120 }, names) as AgentNode), instruction: instructions.review };
  const decide = blankStep("decision", { x: column(3), y: 120 }, names);
  const done = blankStep("end", { x: column(4), y: 40 }, names);
  const fix = { ...(blankStep("implement", { x: column(4), y: 200 }, names) as AgentNode), name: names.fix, instruction: instructions.fix };
  const fixed = blankStep("end", { x: column(5), y: 200 }, names);
  return {
    id: newId(),
    name,
    version: 1,
    nodes: [start, build, review, decide, done, fix, fixed],
    edges: [
      edge(start.id, build.id, null, null),
      edge(build.id, review.id, null, null),
      edge(review.id, decide.id, null, null),
      edge(decide.id, done.id, "approved", names.approved),
      edge(decide.id, fix.id, "needs_changes", names.needsChanges),
      edge(fix.id, fixed.id, null, null),
    ],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

export function findNode(workflow: WorkflowDefinition, id: string | null): WorkflowNode | null {
  return workflow.nodes.find((node) => node.id === id) ?? null;
}

export function addStep(workflow: WorkflowDefinition, node: WorkflowNode): WorkflowDefinition {
  return { ...workflow, nodes: [...workflow.nodes, node] };
}

/** Removes a step and its connections. Start cannot be removed. */
export function removeStep(workflow: WorkflowDefinition, id: string): WorkflowDefinition {
  const node = findNode(workflow, id);
  if (!node || node.type === "start") return workflow;
  return {
    ...workflow,
    nodes: workflow.nodes.filter((item) => item.id !== id),
    edges: workflow.edges.filter((item) => item.source !== id && item.target !== id),
  };
}

export function moveStep(workflow: WorkflowDefinition, id: string, position: { x: number; y: number }): WorkflowDefinition {
  const at = { x: snap(position.x), y: snap(position.y) };
  return { ...workflow, nodes: workflow.nodes.map((node) => (node.id === id ? { ...node, position: at } : node)) };
}

export function updateStep(workflow: WorkflowDefinition, id: string, change: (node: WorkflowNode) => WorkflowNode): WorkflowDefinition {
  return { ...workflow, nodes: workflow.nodes.map((node) => (node.id === id ? change(node) : node)) };
}

/**
 * Connects two steps. A Decision has one connection per route, so connecting a route again moves it;
 * other steps may lead to several. A step never connects to itself or into Start.
 */
export function connect(workflow: WorkflowDefinition, source: string, target: string, outcome: Outcome | null = null): WorkflowDefinition {
  const from = findNode(workflow, source);
  const to = findNode(workflow, target);
  if (!from || !to || source === target || to.type === "start" || from.type === "end") return workflow;
  const route = from.type === "decision" ? outcome : null;
  if (from.type === "decision" && route === null) return workflow;
  const label = from.type === "decision" && route ? (route === "approved" ? from.routeLabels.approved : from.routeLabels.needs_changes) : null;
  const kept = workflow.edges.filter((item) => {
    if (item.source !== source) return true;
    if (route !== null) return item.outcome !== route;
    return item.target !== target;
  });
  return { ...workflow, edges: [...kept, edge(source, target, route, label)] };
}

export function disconnect(workflow: WorkflowDefinition, edgeId: string): WorkflowDefinition {
  return { ...workflow, edges: workflow.edges.filter((item) => item.id !== edgeId) };
}

/** Keeps the labels on a Decision's two connections in step with its route names. */
export function renameRoutes(workflow: WorkflowDefinition, id: string, approved: string, needsChanges: string): WorkflowDefinition {
  const renamed = updateStep(workflow, id, (node) => (node.type === "decision" ? { ...node, routeLabels: { approved, needs_changes: needsChanges } } : node));
  return {
    ...renamed,
    edges: renamed.edges.map((item) => {
      if (item.source !== id || item.outcome === null) return item;
      return { ...item, label: item.outcome === "approved" ? approved : needsChanges };
    }),
  };
}

export function outgoing(workflow: WorkflowDefinition, id: string): WorkflowEdge[] {
  return workflow.edges.filter((item) => item.source === id);
}

/** A curve from the right side of one step to the left side of the next. */
export function edgePath(from: WorkflowNode, to: WorkflowNode): string {
  const x1 = from.position.x + NODE.w;
  const y1 = from.position.y + NODE.h / 2;
  const x2 = to.position.x;
  const y2 = to.position.y + NODE.h / 2;
  const bend = Math.max(48, Math.abs(x2 - x1) / 2);
  return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
}

export function edgeMiddle(from: WorkflowNode, to: WorkflowNode): { x: number; y: number } {
  return {
    x: (from.position.x + NODE.w + to.position.x) / 2,
    y: (from.position.y + to.position.y + NODE.h) / 2,
  };
}

/** The right and bottom edges of the drawn steps. */
export function contentSize(workflow: WorkflowDefinition): { width: number; height: number } {
  let width = 0;
  let height = 0;
  for (const node of workflow.nodes) {
    width = Math.max(width, node.position.x + NODE.w);
    height = Math.max(height, node.position.y + NODE.h);
  }
  return { width, height };
}

export function canvasSize(workflow: WorkflowDefinition): { width: number; height: number } {
  let width = 0;
  let height = 0;
  for (const node of workflow.nodes) {
    width = Math.max(width, node.position.x + NODE.w);
    height = Math.max(height, node.position.y + NODE.h);
  }
  return { width: Math.max(width + MARGIN, 960), height: Math.max(height + MARGIN, 480) };
}

function overlaps(workflow: WorkflowDefinition, x: number, y: number): boolean {
  return workflow.nodes.some((node) => Math.abs(node.position.x - x) < NODE.w + GAP / 2 && Math.abs(node.position.y - y) < NODE.h + GAP / 2);
}

/**
 * A free spot for a new step: just right of the selected step, moved down until nothing is in the
 * way; without a selection, right of the right-most step.
 */
export function freeSpot(workflow: WorkflowDefinition, near: WorkflowNode | null): { x: number; y: number } {
  const right = workflow.nodes.reduce((max, node) => Math.max(max, node.position.x), 0);
  const x = near ? near.position.x + NODE.w + GAP : right + NODE.w + GAP;
  let y = near?.position.y ?? 120;
  while (overlaps(workflow, x, y)) y += NODE.h + GAP;
  return { x, y };
}

export function stepKind(node: WorkflowNode): StepKind | "start" {
  if (node.type === "agent") return node.mode;
  return node.type;
}
