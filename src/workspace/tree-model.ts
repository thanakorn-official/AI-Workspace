/**
 * Lays out the Agent Tree: the Orchestrator on top, one lane per team, each team's agents in its
 * lane and each agent's tasks under it. Work goes to a team first and the team hands it to an
 * agent. Pure, so it is tested without a window.
 */
import type { RunDetail } from "../bindings/RunDetail";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { AgentGroup } from "../bindings/AgentGroup";
import type { AgentStatus } from "../bindings/AgentStatus";
import type { SessionStatus } from "../bindings/SessionStatus";
import type { Team } from "../bindings/Team";
import type { TaskRow } from "../bindings/TaskRow";
import type { TaskStatus } from "../bindings/TaskStatus";

export const GROUPS: readonly AgentGroup[] = ["easy", "medium", "hard"];

export const LAYOUT = {
  laneWidth: 316,
  laneGap: 40,
  orchestrator: { w: 340, h: 76 },
  group: { h: 66 },
  agent: { w: 292, h: 58, indent: 24 },
  /** Two lines of title, and the state under them. */
  task: { w: 268, h: 78, indent: 48 },
  rowGap: 10,
  groupTop: 136,
} as const;

/** An agent with more tasks than this shows the first ones, and those that need a look. */
const MOST_TASKS = 6;

/** The line that stands for a group's agents with no work in the run, or for tasks left out. */
const IDLE_HEIGHT = 28;

export type NodeKind = "orchestrator" | "team" | "agent" | "task" | "idle" | "more";

/** Every agent on a team, level by level. */
export function teamAgentIds(team: Team): string[] {
  return team.levels.flatMap((level) => level.agentIds);
}

/** The lane for tasks no team holds: an agent that was deleted, or work with no agent. */
export const OTHER_LANE = "other";

const LANE_COLOURS: readonly AgentGroup[] = ["easy", "medium", "hard"];

export interface TreeNode {
  id: string;
  kind: NodeKind;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Only a colour key: lanes take the three group colours in turn. */
  group: AgentGroup | null;
  /** The team of a lane, and of the agents and tasks in it; `OTHER_LANE` for the catch-all lane. */
  teamId: string | null;
  /** Agent nodes: the agent's id; task nodes: the assigned agent. */
  agentId: string | null;
  taskId: string | null;
  status: AgentStatus | TaskStatus | SessionStatus | "idle";
  /** Hidden items under a collapsed group or agent, idle agents folded into one node, or tasks left out. */
  hidden: number;
  /** Team and agent nodes: tasks they hold in the run, shown or not, and how many are finished. */
  children: number;
  done: number;
  disabled: boolean;
  collapsed: boolean;
  /** An agent the run used that is no longer in the agent list. */
  missing: boolean;
}

export interface TreeEdge {
  id: string;
  from: string;
  to: string;
  kind: "tree" | "dependency";
  active: boolean;
  path: string;
}

export interface Tree {
  nodes: TreeNode[];
  edges: TreeEdge[];
  width: number;
  height: number;
}

export interface TreeInput {
  orchestrator: AgentDefinition | null;
  agents: readonly AgentDefinition[];
  teams: readonly Team[];
  tasks: readonly TaskRow[];
  runStatus: SessionStatus | null;
  collapsed: ReadonlySet<string>;
  /** Agents all of whose tasks are shown, by the id of their "more" node. */
  opened?: ReadonlySet<string>;
  /** Show agents with no task in this run. Always true when there are no tasks. */
  showIdle: boolean;
}

const WORKING: readonly TaskStatus[] = ["running", "verifying"];
const QUEUED: readonly TaskStatus[] = ["ready", "blocked", "pending", "interrupted", "planning"];
const FINISHED: readonly TaskStatus[] = ["completed", "skipped"];

export function isTaskActive(status: TaskStatus): boolean {
  return WORKING.includes(status) || status === "reviewing" || status === "assigned" || status === "retrying";
}

/** What an agent is doing, from the tasks it holds in the run. */
export function agentStatus(tasks: readonly TaskRow[], runStatus: SessionStatus | null): AgentStatus {
  const has = (statuses: readonly TaskStatus[]) => tasks.some((task) => statuses.includes(task.status));
  if (has(WORKING)) return "running";
  if (has(["reviewing"])) return "review";
  // Nothing goes on by itself once the run has failed: the failure is what there is to see.
  if (runStatus === "failed" && has(["failed"])) return "failed";
  if (has(["assigned", "retrying", "changes_requested"])) return "assigned";
  if (runStatus === "paused" && tasks.some((task) => !isFinished(task.status))) return "paused";
  if (has(QUEUED) || has(["awaiting_approval"])) return "waiting";
  if (has(["failed"])) return "failed";
  if (tasks.length > 0 && tasks.every((task) => FINISHED.includes(task.status) || task.status === "cancelled")) {
    return tasks.some((task) => FINISHED.includes(task.status)) ? "completed" : "idle";
  }
  return "idle";
}

/** The workflow a run followed, by name; `null` for a run the Orchestrator planned. */
export function workflowOf(detail: RunDetail | null): string | null {
  const session = detail?.session;
  return session?.workflowName ?? session?.workflow?.name ?? null;
}

/** An agent's box: its status, or "skipped" when every task it held was on a route not taken. */
export function agentNodeStatus(tasks: readonly TaskRow[], runStatus: SessionStatus | null): AgentStatus | "skipped" {
  if (tasks.length > 0 && tasks.every((task) => task.status === "skipped")) return "skipped";
  return agentStatus(tasks, runStatus);
}

export function isFinished(status: TaskStatus): boolean {
  return FINISHED.includes(status) || status === "failed" || status === "cancelled";
}

export const nodeId = {
  orchestrator: "orchestrator",
  team: (teamId: string) => `team:${teamId}`,
  /** An agent in a lane: the same agent can be in several teams, so the lane is part of the id. */
  agent: (teamId: string, agentId: string) => `agent:${teamId}/${agentId}`,
  task: (id: string) => `task:${id}`,
  idle: (teamId: string) => `idle:${teamId}`,
  more: (agentNode: string) => `more:${agentNode}`,
};

/** The lane and agent an agent node stands for. */
export function parseAgentNode(id: string): { teamId: string; agentId: string } | null {
  if (!id.startsWith("agent:")) return null;
  const rest = id.slice(6);
  const slash = rest.indexOf("/");
  return slash < 0 ? null : { teamId: rest.slice(0, slash), agentId: rest.slice(slash + 1) };
}

/** The lane of a task: the team on it when that team exists, else the team that holds its agent. */
export function laneOf(task: TaskRow, teams: readonly Team[]): string {
  const named = task.task.team ?? null;
  if (named !== null && teams.some((team) => team.id === named)) return named;
  const holder = task.assignedAgentId ?? null;
  if (holder !== null) {
    const holds = (team: Team) => teamAgentIds(team).includes(holder);
    const team = teams.find((item) => !item.builtIn && holds(item)) ?? teams.find(holds);
    if (team) return team.id;
  }
  return OTHER_LANE;
}

/** A connector from the bottom of one box down into the left side of another (lane spines). */
function elbow(from: TreeNode, to: TreeNode, inset: number): string {
  const x = from.x + inset;
  const y = to.y + to.h / 2;
  return `M ${x} ${from.y + from.h} V ${y - 8} Q ${x} ${y} ${x + 8} ${y} H ${to.x}`;
}

function drop(from: TreeNode, to: TreeNode): string {
  const sx = from.x + from.w / 2;
  const sy = from.y + from.h;
  const tx = to.x + to.w / 2;
  const ty = to.y;
  const mid = (sy + ty) / 2;
  return `M ${sx} ${sy} C ${sx} ${mid} ${tx} ${mid} ${tx} ${ty}`;
}

function dependency(from: TreeNode, to: TreeNode): string {
  const sameLane = Math.abs(from.x - to.x) < LAYOUT.laneWidth / 2;
  if (sameLane) {
    const x = Math.max(from.x + from.w, to.x + to.w);
    const sy = from.y + from.h / 2;
    const ty = to.y + to.h / 2;
    return `M ${from.x + from.w} ${sy} C ${x + 34} ${sy} ${x + 34} ${ty} ${to.x + to.w} ${ty}`;
  }
  const leftToRight = from.x < to.x;
  const sx = leftToRight ? from.x + from.w : from.x;
  const tx = leftToRight ? to.x : to.x + to.w;
  const sy = from.y + from.h / 2;
  const ty = to.y + to.h / 2;
  const bend = (tx - sx) / 2;
  return `M ${sx} ${sy} C ${sx + bend} ${sy} ${tx - bend} ${ty} ${tx} ${ty}`;
}

/** The tasks an agent's box shows: in plan order, never without one that works or failed. */
export function shownTasks(tasks: readonly TaskRow[]): TaskRow[] {
  if (tasks.length <= MOST_TASKS) return [...tasks];
  const urgent = new Set(tasks.filter((task) => isTaskActive(task.status) || task.status === "failed"));
  let free = Math.max(0, MOST_TASKS - 1 - urgent.size);
  return tasks.filter((task) => urgent.has(task) || free-- > 0);
}

export function buildTree(input: TreeInput): Tree {
  const { laneWidth, laneGap, orchestrator: o, group: g, agent: a, task: t, rowGap, groupTop } = LAYOUT;
  const nodes: TreeNode[] = [];
  const edges: TreeEdge[] = [];
  const hasTasks = input.tasks.length > 0;
  const showIdle = input.showIdle || !hasTasks;

  const laneOfTask = new Map(input.tasks.map((task) => [task.taskId, laneOf(task, input.teams)]));
  const laneTasks = (teamId: string) => input.tasks.filter((task) => laneOfTask.get(task.taskId) === teamId);
  const runActive = input.runStatus === "planning" || input.runStatus === "executing";

  // Teams with work in this run, or every enabled team when nothing is running or idle ones are shown.
  type Lane = { id: string; name: string | null; agentIds: readonly string[]; disabled: boolean };
  const lanes: Lane[] = input.teams
    .filter((team) => laneTasks(team.id).length > 0 || (showIdle && team.enabled))
    .map((team) => ({ id: team.id, name: team.name, agentIds: teamAgentIds(team), disabled: !team.enabled }));
  if (laneTasks(OTHER_LANE).length > 0) lanes.push({ id: OTHER_LANE, name: null, agentIds: [], disabled: false });

  const laneCount = Math.max(1, lanes.length);
  const totalWidth = laneCount * laneWidth + (laneCount - 1) * laneGap;

  const root: TreeNode = {
    id: nodeId.orchestrator,
    kind: "orchestrator",
    x: (totalWidth - o.w) / 2,
    y: 0,
    w: o.w,
    h: o.h,
    group: null,
    teamId: null,
    agentId: input.orchestrator?.id ?? null,
    taskId: null,
    status: input.runStatus ?? "idle",
    hidden: 0,
    children: 0,
    done: 0,
    disabled: false,
    collapsed: false,
    missing: false,
  };
  nodes.push(root);

  const known = new Set(input.agents.map((agent) => agent.id));
  const agentById = new Map(input.agents.map((agent) => [agent.id, agent]));
  const taskNodes = new Map<string, TreeNode>();
  let height = groupTop + g.h;

  lanes.forEach((lane, index) => {
    const left = index * (laneWidth + laneGap);
    const colour = LANE_COLOURS[index % LANE_COLOURS.length] ?? "easy";
    const collapsedLane = input.collapsed.has(nodeId.team(lane.id));
    const laneNode: TreeNode = {
      id: nodeId.team(lane.id),
      kind: "team",
      x: left,
      y: groupTop,
      w: laneWidth,
      h: g.h,
      group: colour,
      teamId: lane.id,
      agentId: null,
      taskId: null,
      status: "idle",
      hidden: 0,
      children: 0,
      done: 0,
      disabled: lane.disabled,
      collapsed: collapsedLane,
      missing: false,
    };
    nodes.push(laneNode);

    // The team's agents, then agents the run used that are not on the team (or are gone).
    const inLane = laneTasks(lane.id);
    type Member = { id: string | null; agent: AgentDefinition | null };
    const members: Member[] = lane.agentIds
      .filter((id) => known.has(id))
      .map((id) => ({ id, agent: agentById.get(id) ?? null }));
    const listed = new Set<string | null>(members.map((member) => member.id));
    for (const task of inLane) {
      const holder = task.assignedAgentId ?? null;
      if (listed.has(holder)) continue;
      listed.add(holder);
      members.push({ id: holder, agent: holder !== null ? (agentById.get(holder) ?? null) : null });
    }
    const owned = members.map((member) => inLane.filter((task) => (task.assignedAgentId ?? null) === member.id));
    const laneAll = owned.flat();
    const statuses = owned.map((own) => agentStatus(own, input.runStatus));
    laneNode.children = laneAll.length;
    laneNode.done = laneAll.filter((task) => FINISHED.includes(task.status)).length;
    laneNode.status = statuses.includes("running")
      ? "running"
      : statuses.includes("review")
        ? "review"
        : laneAll.length > 0 && laneAll.every((task) => FINISHED.includes(task.status))
          ? "completed"
          : laneAll.some((task) => task.status === "failed")
            ? "failed"
            : laneAll.length > 0
              ? "waiting"
              : "idle";
    edges.push({
      id: `${root.id}->${laneNode.id}`,
      from: root.id,
      to: laneNode.id,
      kind: "tree",
      active: runActive && (laneNode.status === "running" || laneNode.status === "review" || input.runStatus === "planning"),
      path: drop(root, laneNode),
    });

    let y = groupTop + g.h + rowGap + 6;
    if (collapsedLane) {
      laneNode.hidden = members.length;
      height = Math.max(height, y);
      return;
    }
    let idle = 0;
    for (const [at, member] of members.entries()) {
      const own = owned[at] ?? [];
      if (!showIdle && own.length === 0) {
        idle += 1;
        continue;
      }
      const key = member.id ?? "unassigned";
      const agentNodeId = nodeId.agent(lane.id, key);
      const collapsedAgent = input.collapsed.has(agentNodeId);
      const agentNode: TreeNode = {
        id: agentNodeId,
        kind: "agent",
        x: left + a.indent,
        y,
        w: a.w,
        h: a.h,
        group: colour,
        teamId: lane.id,
        agentId: member.id,
        taskId: null,
        status: agentNodeStatus(own, input.runStatus),
        hidden: collapsedAgent ? own.length : 0,
        children: own.length,
        done: own.filter((task) => FINISHED.includes(task.status)).length,
        disabled: member.agent !== null && !member.agent.enabled,
        collapsed: collapsedAgent,
        missing: member.agent === null,
      };
      nodes.push(agentNode);
      edges.push({
        id: `${laneNode.id}->${agentNode.id}`,
        from: laneNode.id,
        to: agentNode.id,
        kind: "tree",
        active: agentNode.status === "running" || agentNode.status === "review",
        path: elbow(laneNode, agentNode, 6),
      });
      y += a.h + rowGap;
      if (collapsedAgent) continue;
      const moreId = nodeId.more(agentNodeId);
      const shown = input.opened?.has(moreId) ? own : shownTasks(own);
      for (const task of shown) {
        const taskNode: TreeNode = {
          id: nodeId.task(task.taskId),
          kind: "task",
          x: left + t.indent,
          y,
          w: t.w,
          h: t.h,
          group: colour,
          teamId: lane.id,
          agentId: member.id,
          taskId: task.taskId,
          status: task.status,
          hidden: 0,
          children: 0,
          done: 0,
          disabled: false,
          collapsed: false,
          missing: false,
        };
        nodes.push(taskNode);
        taskNodes.set(task.taskId, taskNode);
        edges.push({
          id: `${agentNode.id}->${taskNode.id}`,
          from: agentNode.id,
          to: taskNode.id,
          kind: "tree",
          active: isTaskActive(task.status),
          path: elbow(agentNode, taskNode, 14),
        });
        y += t.h + rowGap;
      }
      if (shown.length < own.length) {
        const more: TreeNode = {
          id: moreId,
          kind: "more",
          x: left + t.indent,
          y,
          w: t.w,
          h: IDLE_HEIGHT,
          group: colour,
          teamId: lane.id,
          agentId: member.id,
          taskId: null,
          status: "idle",
          hidden: own.length - shown.length,
          children: 0,
          done: 0,
          disabled: false,
          collapsed: true,
          missing: false,
        };
        nodes.push(more);
        edges.push({ id: `${agentNode.id}->${more.id}`, from: agentNode.id, to: more.id, kind: "tree", active: false, path: elbow(agentNode, more, 14) });
        y += IDLE_HEIGHT + rowGap;
      }
      y += 4;
    }
    if (idle > 0) {
      const idleNode: TreeNode = {
        id: nodeId.idle(lane.id),
        kind: "idle",
        x: left + a.indent,
        y,
        w: a.w,
        h: IDLE_HEIGHT,
        group: colour,
        teamId: lane.id,
        agentId: null,
        taskId: null,
        status: "idle",
        hidden: idle,
        children: 0,
        done: 0,
        disabled: false,
        collapsed: true,
        missing: false,
      };
      nodes.push(idleNode);
      edges.push({ id: `${laneNode.id}->${idleNode.id}`, from: laneNode.id, to: idleNode.id, kind: "tree", active: false, path: elbow(laneNode, idleNode, 6) });
      y += IDLE_HEIGHT + rowGap;
    }
    height = Math.max(height, y);
  });

  for (const task of input.tasks) {
    const to = taskNodes.get(task.taskId);
    if (!to) continue;
    for (const dependencyId of task.task.dependencies) {
      const from = taskNodes.get(dependencyId);
      if (!from) continue;
      edges.push({
        id: `dep:${dependencyId}->${task.taskId}`,
        from: from.id,
        to: to.id,
        kind: "dependency",
        active: false,
        path: dependency(from, to),
      });
    }
  }

  return { nodes, edges, width: totalWidth + 40, height };
}
