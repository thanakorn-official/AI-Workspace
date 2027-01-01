/** The Agent Tree: who works on what, live. Drag to move; the mouse wheel (around the pointer) or the buttons zoom. */
import { IconButton, Popover } from "@noah/ui";
import { ChevronDown, ChevronRight, CircleHelp, Eye, EyeOff, Minus, Plus, Scan, Users, Workflow } from "@noah/ui/signs";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { Team } from "../bindings/Team";
import type { TaskRow } from "../bindings/TaskRow";
import { t } from "../i18n";
import { following } from "../agents/bulk";
import { selectTeam, useStore } from "../state/store";
import { LeadIcon, modelLabel, ProviderLogo, providerName, Status } from "../ui/common";
import { toneOf } from "./activity-model";
import { Legend } from "./Legend";
import { buildTree, laneOf, nodeId, workflowOf, type TreeNode } from "./tree-model";

interface View {
  x: number;
  y: number;
  k: number;
}

const MIN_ZOOM = 0.35;
const MAX_ZOOM = 1.6;
/** All of it is shown down to this; where it would be smaller still, it begins with the Orchestrator at the next. */
const WHOLE_ZOOM = 0.5;
const LEAST_ZOOM = 0.6;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** The CLI an agent uses, and its model when one is chosen. */
function agentLine(agent: AgentDefinition): string {
  const cli = providerName(agent.providerId);
  return agent.modelId === "auto" ? cli : `${cli}, ${modelLabel(agent.modelId)}`;
}

interface NodeProps {
  node: TreeNode;
  selected: boolean;
  agent: AgentDefinition | null;
  task: TaskRow | null;
  team: Team | null;
  /** The run's workflow name; the top box then stands for the workflow, not the Orchestrator. */
  workflow: string | null;
  onSelect: (id: string) => void;
  onToggle: (id: string) => void;
  /** Shows what a "more" or "idle" line stands for. */
  onOpen: (node: TreeNode) => void;
}

/** What a box says: its name, and a line under it. */
function wordsOf({ node, agent, task, team, workflow }: NodeProps): [title: string, sub: string] {
  switch (node.kind) {
    case "orchestrator":
      // A workflow run has no Orchestrator: the drawn steps are the plan.
      return workflow !== null ? [workflow, t("tree.workflowRoot")] : [t("tree.orchestrator"), agent ? agentLine(agent) : ""];
    case "team":
      return [team?.name ?? t("tree.otherTeam"), node.collapsed ? t("tree.hiddenAgents", { count: node.hidden }) : (team?.description ?? t("tree.otherTeamAbout"))];
    case "agent":
      return [
        agent?.name ?? (node.agentId || t("tree.unassigned")),
        node.collapsed && node.hidden > 0 ? t("tree.hiddenTasks", { count: node.hidden }) : node.missing ? t("tree.missingAgent") : node.disabled ? t("tree.disabled") : agent ? agentLine(agent) : "",
      ];
    default:
      return [task?.task.title ?? node.taskId ?? "", task && task.attempt > 1 ? t("tree.attempt", { attempt: task.attempt }) : ""];
  }
}

function NodeBox(props: NodeProps) {
  const { node, selected, agent, workflow, onSelect, onToggle, onOpen } = props;
  const style = { left: node.x, top: node.y, width: node.w, height: node.h };
  if (node.kind === "idle" || node.kind === "more") {
    return (
      <button type="button" className="node-more" data-kind={node.kind} style={style} onClick={() => onOpen(node)} title={t(node.kind === "idle" ? "tree.showIdle" : "tree.showTasks")}>
        <Plus size={14} aria-hidden="true" />
        {t(node.kind === "idle" ? "tree.idleAgents" : "tree.moreTasks", { count: node.hidden })}
      </button>
    );
  }
  const [title, sub] = wordsOf(props);
  const status = node.kind !== "team" && node.status !== "idle" && <Status status={node.status} />;
  const line = sub && <span className="node-sub">{sub}</span>;
  return (
    <div className="node" data-kind={node.kind} data-status={node.status} data-tone={node.kind === "team" ? undefined : toneOf(node.status)} data-selected={selected ? "" : undefined} data-off={node.disabled ? "" : undefined} style={style}>
      <button type="button" className="node-main" aria-pressed={selected} title={title} onClick={() => onSelect(node.id)}>
        {node.kind === "orchestrator" && (workflow === null ? <LeadIcon size={22} /> : <Workflow size={22} aria-hidden="true" />)}
        {node.kind === "team" && <Users size={19} aria-hidden="true" />}
        {node.kind === "agent" && agent && <ProviderLogo provider={agent.providerId} size={22} />}
        <span className="node-text">
          <span className="node-title">{title}</span>
          {node.kind === "agent" || node.kind === "task" ? (status || line) && <span className="node-state">{status}{line}</span> : line}
        </span>
        {node.kind === "team" && node.children > 0 && <span className="node-count" title={t("go.count", { done: node.done, total: node.children })}>{node.done}/{node.children}</span>}
        {node.kind === "orchestrator" && status}
      </button>
      {(node.kind === "team" || (node.kind === "agent" && node.children > 0)) && (
        <button type="button" className="node-toggle" aria-expanded={!node.collapsed} aria-label={t(node.collapsed ? "tree.expand" : "tree.collapse", { name: title })} onClick={() => onToggle(node.id)}>
          {node.collapsed ? <ChevronRight size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
        </button>
      )}
      {node.kind === "team" && node.children > 0 && <span className="node-done" aria-hidden="true" style={{ width: `${(node.done / node.children) * 100}%` }} />}
    </div>
  );
}

export function AgentTree({ selected, onSelect }: { selected: string | null; onSelect: (id: string | null) => void }) {
  const agents = useStore(selectTeam);
  const orchestrator = useStore((state) => state.orchestrator);
  const teams = useStore((state) => state.teams);
  const detail = useStore((state) => state.detail);
  const runId = useStore((state) => state.runId);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  /** Agents all of whose tasks are shown. */
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [showIdle, setShowIdle] = useState(false);
  const [view, setView] = useState<View>({ x: 24, y: 24, k: 1 });
  const canvas = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; view: View } | null>(null);

  const tasks = useMemo(() => detail?.tasks ?? [], [detail]);
  const runStatus = detail?.session?.status ?? null;
  const workflow = workflowOf(detail);
  const root = workflow === null ? orchestrator : null;
  const tree = useMemo(
    () => buildTree({ orchestrator: root, agents, teams, tasks, runStatus, collapsed, opened, showIdle }),
    [root, agents, teams, tasks, runStatus, collapsed, opened, showIdle],
  );
  const agentById = useMemo(() => new Map(agents.map((agent) => [agent.id, following(agent, orchestrator)])), [agents, orchestrator]);
  const taskById = useMemo(() => new Map(tasks.map((task) => [task.taskId, task])), [tasks]);

  // A fit asked for while the tree's tab is hidden waits until the tab shows again.
  const fitPending = useRef(false);
  const fit = useCallback((all = false) => {
    const element = canvas.current;
    if (!element) return;
    if (element.clientWidth === 0) {
      fitPending.current = true;
      return;
    }
    fitPending.current = false;
    const pad = 28;
    // All of the width, and never larger than the words around the tree. A tall one begins at its top;
    // only when all of it is asked for does it shrink to the height too.
    const widthFit = (element.clientWidth - pad * 2) / tree.width;
    const heightFit = (element.clientHeight - pad * 2) / tree.height;
    const k = clamp(all ? Math.min(widthFit, heightFit) : widthFit, all || widthFit >= WHOLE_ZOOM ? MIN_ZOOM : LEAST_ZOOM, 1);
    const spare = element.clientWidth - tree.width * k;
    // Too wide even so: it begins with the Orchestrator in the middle.
    const root = tree.nodes[0];
    const x = spare >= pad * 2 || !root ? Math.max(pad, spare / 2) : clamp(element.clientWidth / 2 - (root.x + root.w / 2) * k, spare - pad, pad);
    setView({ k, x, y: pad });
  }, [tree]);

  // The tree fits the window when the team loads, another run opens, its plan arrives or the window
  // is resized; never on other live updates, so a view the user moved stays put while agents work.
  const fitRef = useRef(fit);
  fitRef.current = fit;
  const hasTeam = agents.length > 0;
  const hasTasks = tasks.length > 0;
  useLayoutEffect(() => {
    fitRef.current();
  }, [runId, hasTeam, hasTasks]);
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    let width = window.innerWidth;
    let height = window.innerHeight;
    const observer = new ResizeObserver(() => {
      // Hidden (another page is open): nothing to fit, and the view the user chose stays.
      if (element.clientWidth === 0) return;
      // The details opening beside the tree make it narrower too; that must not move what the user looks at.
      if (window.innerWidth === width && window.innerHeight === height && !fitPending.current) return;
      width = window.innerWidth;
      height = window.innerHeight;
      fitRef.current();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // What is picked is in sight: folded lines around it open, and the tree moves only when it lies outside.
  useLayoutEffect(() => {
    const element = canvas.current;
    if (!selected || !element || element.clientWidth === 0) return;
    const node = tree.nodes.find((item) => item.id === selected);
    if (!node) {
      const task = tasks.find((item) => nodeId.task(item.taskId) === selected);
      if (!task) return;
      const lane = laneOf(task, teams);
      const holder = nodeId.agent(lane, task.assignedAgentId ?? "unassigned");
      setCollapsed((current) => new Set([...current].filter((id) => id !== holder && id !== nodeId.team(lane))));
      setOpened((current) => new Set([...current, nodeId.more(holder)]));
      return;
    }
    const pad = 20;
    /** How far to move so that this stretch of the tree lies inside the window. */
    const into = (start: number, length: number, room: number) => (start < pad ? pad - start : start + length > room - pad ? Math.max(room - pad - start - length, pad - start) : 0);
    setView((current) => {
      const x = into(current.x + node.x * current.k, node.w * current.k, element.clientWidth);
      const y = into(current.y + node.y * current.k, node.h * current.k, element.clientHeight);
      return x === 0 && y === 0 ? current : { ...current, x: current.x + x, y: current.y + y };
    });
    // Only when something else is picked, or its folded lines have just opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, opened, collapsed]);

  const zoomAt = (factor: number, cx?: number, cy?: number) => {
    const element = canvas.current;
    if (!element) return;
    const px = cx ?? element.clientWidth / 2;
    const py = cy ?? element.clientHeight / 2;
    setView((current) => {
      const k = clamp(current.k * factor, MIN_ZOOM, MAX_ZOOM);
      const scale = k / current.k;
      return { k, x: px - (px - current.x) * scale, y: py - (py - current.y) * scale };
    });
  };

  // React's onWheel is passive and cannot stop the page from scrolling, so the wheel is a native,
  // non-passive listener: it zooms around the pointer.
  const zoomRef = useRef(zoomAt);
  zoomRef.current = zoomAt;
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.deltaY === 0) return;
      const box = element.getBoundingClientRect();
      zoomRef.current(event.deltaY < 0 ? 1.1 : 1 / 1.1, event.clientX - box.left, event.clientY - box.top);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest(".node, .node-more, .canvas-tools, .ui-popover")) return;
    drag.current = { x: event.clientX, y: event.clientY, view };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start) return;
    setView({ ...start.view, x: start.view.x + event.clientX - start.x, y: start.view.y + event.clientY - start.y });
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    drag.current = null;
    // A click on empty canvas (no drag) clears the selection.
    if (start && Math.abs(event.clientX - start.x) + Math.abs(event.clientY - start.y) < 4) onSelect(null);
  };

  const toggle = (id: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <section id="tree" className="tree" aria-label={t("tree.label")}>
      <div ref={canvas} className="canvas" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}>
        <div className="world" style={{ width: tree.width, height: tree.height, transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
          <svg width={tree.width} height={tree.height} aria-hidden="true">
            {tree.edges.map((edge) => (
              <path key={edge.id} d={edge.path} data-kind={edge.kind} data-active={edge.active ? "" : undefined} data-near={selected !== null && (edge.from === selected || edge.to === selected) ? "" : undefined} />
            ))}
          </svg>
          {tree.nodes.map((node) => (
            <NodeBox
              key={node.id}
              node={node}
              selected={selected === node.id}
              agent={node.kind === "orchestrator" ? root : node.agentId ? (agentById.get(node.agentId) ?? null) : null}
              task={node.taskId ? (taskById.get(node.taskId) ?? null) : null}
              team={node.teamId ? (teams.find((item) => item.id === node.teamId) ?? null) : null}
              workflow={workflow}
              onSelect={onSelect}
              onToggle={toggle}
              onOpen={(line) => (line.kind === "idle" ? setShowIdle(true) : setOpened((current) => new Set([...current, line.id])))}
            />
          ))}
        </div>
      </div>
      {tasks.length === 0 && !detail?.session?.plan && <p className="canvas-hint">{t(runId ? "tree.noTasks" : "tree.noRun")}</p>}
      <div className="canvas-tools" role="toolbar" aria-label={t("tree.tools")}>
        {tasks.length > 0 && <IconButton id="show-idle" small kind="quiet" icon={showIdle ? EyeOff : Eye} name={t(showIdle ? "tree.hideIdle" : "tree.showIdle")} aria-pressed={showIdle} onClick={() => setShowIdle((value) => !value)} />}
        <IconButton small kind="quiet" icon={Minus} name={t("tree.zoomOut")} onClick={() => zoomAt(1 / 1.2)} />
        <span aria-live="polite">{Math.round(view.k * 100)}%</span>
        <IconButton small kind="quiet" icon={Plus} name={t("tree.zoomIn")} onClick={() => zoomAt(1.2)} />
        <IconButton small kind="quiet" icon={Scan} name={t("tree.fit")} onClick={() => fit(true)} />
        <Popover id="open-legend" small bare kind="quiet" side="end" icon={CircleHelp} name={t("legend.title")}><Legend /></Popover>
      </div>
    </section>
  );
}
