/** The Agent Tree: who works on what, live. Drag to move; the mouse wheel (around the pointer) or the buttons zoom. */
import { ChevronDown, ChevronRight, Eye, EyeOff, Minus, Plus, Scan } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { AgentGroup } from "../bindings/AgentGroup";
import type { GroupPolicy } from "../bindings/GroupPolicy";
import type { Team } from "../bindings/Team";
import type { TaskRow } from "../bindings/TaskRow";
import { t } from "../i18n";
import { following } from "../agents/bulk";
import { selectTeam, useStore } from "../state/store";
import { ProviderIcon, StatusChip, modelLabel } from "../ui/common";
import { buildTree, workflowOf, type TreeNode } from "./tree-model";

interface View {
  x: number;
  y: number;
  k: number;
}

const MIN_ZOOM = 0.35;
const MAX_ZOOM = 1.6;
const READABLE_ZOOM = 0.85;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

export function groupName(group: AgentGroup): string {
  return t(`group.${group}`);
}

/** The CLI an agent uses, and its model when one is chosen. */
function agentLine(agent: AgentDefinition): string {
  const cli = t(`provider.${agent.providerId}`);
  return agent.modelId === "auto" ? cli : `${cli} · ${modelLabel(agent.modelId)}`;
}

export function policySummary(policy: GroupPolicy | undefined): string {
  if (!policy) return "";
  const checks = policy.orchestratorSignoff ? t("policy.reviewAndSignoff") : policy.review ? t("policy.review") : t("policy.checksOnly");
  return t("policy.summary", { tries: policy.maxAttempts, checks });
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
  onShowIdle: () => void;
}

function NodeBox({ node, selected, agent, task, team, workflow, onSelect, onToggle, onShowIdle }: NodeProps) {
  const style = { left: node.x, top: node.y, width: node.w, height: node.h };
  if (node.kind === "idle") {
    return (
      <button type="button" className="node-idle" style={style} onClick={onShowIdle} title={t("tree.showIdle")}>
        <Plus size={13} aria-hidden="true" />
        {t("tree.idleAgents", { count: node.hidden })}
      </button>
    );
  }
  const canCollapse = node.kind === "team" || (node.kind === "agent" && node.children > 0);
  let title = "";
  let sub = "";
  if (node.kind === "orchestrator" && workflow !== null) {
    // A workflow run has no Orchestrator: the drawn steps are the plan.
    title = workflow;
    sub = t("tree.workflowRoot");
  } else if (node.kind === "orchestrator") {
    title = t("tree.orchestrator");
    sub = agent ? agentLine(agent) : "";
  } else if (node.kind === "team") {
    title = team?.name ?? t("tree.otherTeam");
    sub = node.collapsed ? t("tree.hiddenAgents", { count: node.hidden }) : (team?.description ?? t("tree.otherTeamAbout"));
  } else if (node.kind === "agent") {
    title = agent?.name ?? (node.agentId ? node.agentId : t("tree.unassigned"));
    sub = node.missing
      ? t("tree.missingAgent")
      : node.disabled
        ? t("tree.disabled")
        : agent
          ? agentLine(agent)
          : "";
    if (node.collapsed && node.hidden > 0) sub = t("tree.hiddenTasks", { count: node.hidden });
  } else {
    title = task?.task.title ?? node.taskId ?? "";
    sub = task && task.attempt > 1 ? t("tree.attempt", { attempt: task.attempt }) : "";
  }
  return (
    <div
      className={`node node-${node.kind}`}
      data-group={node.group ?? undefined}
      data-status={node.status}
      data-selected={selected || undefined}
      data-disabled={node.disabled || undefined}
      style={style}
    >
      <button type="button" className="node-main" aria-pressed={selected} onClick={() => onSelect(node.id)}>
        {node.kind === "orchestrator" && agent && <ProviderIcon provider={agent.providerId} size={18} />}
        {node.kind === "agent" && agent && <ProviderIcon provider={agent.providerId} size={14} />}
        <span className="node-text">
          <span className="node-title">{title}</span>
          {sub && <span className="node-sub">{sub}</span>}
        </span>
        {node.kind !== "team" && node.status !== "idle" && <StatusChip status={node.status} />}
      </button>
      {canCollapse && (
        <button
          type="button"
          className="node-toggle"
          aria-expanded={!node.collapsed}
          aria-label={node.collapsed ? t("tree.expand", { name: title }) : t("tree.collapse", { name: title })}
          onClick={() => onToggle(node.id)}
        >
          {node.collapsed ? <ChevronRight size={15} aria-hidden="true" /> : <ChevronDown size={15} aria-hidden="true" />}
        </button>
      )}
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
  const [showIdle, setShowIdle] = useState(false);
  const [view, setView] = useState<View>({ x: 24, y: 24, k: 1 });
  const canvas = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; view: View } | null>(null);

  const tasks = useMemo(() => detail?.tasks ?? [], [detail]);
  const runStatus = detail?.session?.status ?? null;
  const workflow = workflowOf(detail);
  const root = workflow === null ? orchestrator : null;
  const tree = useMemo(
    () => buildTree({ orchestrator: root, agents, teams, tasks, runStatus, collapsed, showIdle }),
    [root, agents, teams, tasks, runStatus, collapsed, showIdle],
  );
  const agentById = useMemo(() => new Map(agents.map((agent) => [agent.id, following(agent, orchestrator)])), [agents, orchestrator]);
  const taskById = useMemo(() => new Map(tasks.map((task) => [task.taskId, task])), [tasks]);
  const groupOf = useMemo(() => new Map(tree.nodes.map((node) => [node.id, node.group])), [tree]);

  // A fit asked for while the tree's tab is hidden waits until the tab shows again.
  const fitPending = useRef(false);
  const fit = useCallback(() => {
    const element = canvas.current;
    if (!element) return;
    if (element.clientWidth === 0) {
      fitPending.current = true;
      return;
    }
    fitPending.current = false;
    const pad = 28;
    // Fit the width; fit the height too, but never below a size that stays readable. What does not
    // fit below is reached by scrolling.
    const widthFit = (element.clientWidth - pad * 2) / tree.width;
    const heightFit = (element.clientHeight - pad * 2) / tree.height;
    // A small tree is enlarged to fill a big window, up to a size that stays crisp.
    const k = clamp(Math.min(widthFit, Math.max(heightFit, READABLE_ZOOM)), MIN_ZOOM, 1.4);
    setView({ k, x: Math.max(pad, (element.clientWidth - tree.width * k) / 2), y: pad });
  }, [tree.width, tree.height]);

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
    let width = element.clientWidth;
    let height = element.clientHeight;
    const observer = new ResizeObserver(() => {
      // Hidden (another tab is open): nothing to fit, and the view the user chose stays.
      if (element.clientWidth === 0) return;
      if (element.clientWidth === width && element.clientHeight === height && !fitPending.current) return;
      width = element.clientWidth;
      height = element.clientHeight;
      fitRef.current();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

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
    if (event.button !== 0 || (event.target as HTMLElement).closest(".node, .canvas-tools")) return;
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
    <section className="tree-panel" aria-label={t("tree.label")}>
      <div
        ref={canvas}
        className="canvas"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
      >
        <div className="world" style={{ width: tree.width, height: tree.height, transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
          <svg className="edges" width={tree.width} height={tree.height} aria-hidden="true">
            {tree.edges.map((edge) => (
              <path key={edge.id} d={edge.path} className={`edge edge-${edge.kind}`} data-group={groupOf.get(edge.to) ?? undefined} data-active={edge.active || undefined} />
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
              onShowIdle={() => setShowIdle(true)}
            />
          ))}
        </div>
        {tasks.length === 0 && !detail?.session?.plan && (
          <p className="canvas-hint">{runId ? t("tree.noTasks") : t("tree.noRun")}</p>
        )}
        <div className="canvas-tools" role="toolbar" aria-label={t("tree.tools")}>
          {tasks.length > 0 && (
            <button type="button" aria-pressed={showIdle} onClick={() => setShowIdle((value) => !value)} title={showIdle ? t("tree.hideIdle") : t("tree.showIdle")}>
              {showIdle ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
              <span className="visually-hidden">{showIdle ? t("tree.hideIdle") : t("tree.showIdle")}</span>
            </button>
          )}
          <button type="button" onClick={() => zoomAt(1 / 1.2)} title={t("tree.zoomOut")}><Minus size={15} aria-hidden="true" /><span className="visually-hidden">{t("tree.zoomOut")}</span></button>
          <span className="zoom-level" aria-live="polite">{Math.round(view.k * 100)}%</span>
          <button type="button" onClick={() => zoomAt(1.2)} title={t("tree.zoomIn")}><Plus size={15} aria-hidden="true" /><span className="visually-hidden">{t("tree.zoomIn")}</span></button>
          <button type="button" onClick={fit} title={t("tree.fit")}><Scan size={15} aria-hidden="true" /><span className="visually-hidden">{t("tree.fit")}</span></button>
        </div>
      </div>
    </section>
  );
}
