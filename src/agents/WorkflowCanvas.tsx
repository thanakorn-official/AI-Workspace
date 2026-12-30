/** The steps of a workflow and the ways between them. A step is moved with the mouse, a finger or the arrow keys. */
import { IconButton } from "@noah/ui";
import { Flag, GitFork, Hammer, Minus, Play, Plus, Scan, SearchCheck, type LucideIcon } from "lucide-react";
import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { WorkflowDefinition } from "../bindings/WorkflowDefinition";
import type { WorkflowNode } from "../bindings/WorkflowNode";
import { t } from "../i18n";
import { modelLabel, providerName } from "../ui/common";
import { canvasSize, edgeMiddle, edgePath, GRID, NODE, stepKind, type StepKind } from "./workflow-model";

export const STEP_ICON: Record<StepKind | "start", LucideIcon> = { start: Play, implement: Hammer, review: SearchCheck, decision: GitFork, end: Flag };

const MIN_ZOOM = 0.4;
const MAX_ZOOM = 1.5;
/** Fitting never makes the words smaller than this; what is wider is scrolled to. */
const READABLE_ZOOM = 0.75;

function about(node: WorkflowNode): string {
  switch (node.type) {
    case "start":
      return t("wf.startSub");
    case "end":
      return t("wf.endSub");
    case "decision":
      return t("wf.decisionSub");
    case "agent":
      return node.modelId === "auto" ? providerName(node.providerId) : `${providerName(node.providerId)}, ${modelLabel(node.modelId)}`;
  }
}

export function WorkflowCanvas({ workflow, selected, onSelect, onMove, onRemove }: {
  workflow: WorkflowDefinition; selected: string | null; onSelect: (id: string | null) => void;
  onMove: (id: string, position: { x: number; y: number }) => void; onRemove: (id: string) => void;
}) {
  const size = canvasSize(workflow);
  const drag = useRef<{ id: string; pointerX: number; pointerY: number; x: number; y: number } | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const arrow = useId();
  const nodes = useMemo(() => new Map(workflow.nodes.map((node) => [node.id, node])), [workflow.nodes]);
  const ways = workflow.edges.flatMap((edge) => {
    const [from, to] = [nodes.get(edge.source), nodes.get(edge.target)];
    return from && to ? [{ edge, from, to }] : [];
  });

  const fit = () => {
    const element = scroller.current;
    if (!element) return;
    const scale = Math.min(element.clientWidth / size.width, element.clientHeight / size.height, 1);
    setZoom(Math.max(READABLE_ZOOM, Math.floor(scale * 100) / 100));
  };
  // All of it is in view when the editor opens.
  useLayoutEffect(fit, []);
  const zoomBy = (factor: number) => setZoom((now) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(now * factor * 100) / 100)));

  const take = (event: PointerEvent<HTMLButtonElement>, node: WorkflowNode) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: node.id, pointerX: event.clientX, pointerY: event.clientY, x: node.position.x, y: node.position.y };
  };
  const pull = (event: PointerEvent<HTMLButtonElement>) => {
    const held = drag.current;
    if (!held) return;
    const dx = (event.clientX - held.pointerX) / zoom;
    const dy = (event.clientY - held.pointerY) / zoom;
    if (Math.abs(dx) + Math.abs(dy) >= 4) onMove(held.id, { x: held.x + dx, y: held.y + dy });
  };
  const drop = () => { drag.current = null; };
  const keys = (event: KeyboardEvent<HTMLButtonElement>, node: WorkflowNode) => {
    const step = event.shiftKey ? GRID * 5 : GRID;
    const moves: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    const by = moves[event.key];
    if (by) {
      event.preventDefault();
      onMove(node.id, { x: node.position.x + by[0], y: node.position.y + by[1] });
    } else if ((event.key === "Delete" || event.key === "Backspace") && node.type !== "start") {
      event.preventDefault();
      onRemove(node.id);
    }
  };

  return (
    <section className="tree flow-canvas" aria-label={t("wf.canvasLabel")}>
      <div ref={scroller} className="canvas" onClick={(event) => { if (!(event.target as HTMLElement).closest(".node")) onSelect(null); }}>
        <div style={{ width: size.width * zoom, height: size.height * zoom }}>
          <div className="world" style={{ width: size.width, height: size.height, transform: `scale(${zoom})` }}>
            <svg width={size.width} height={size.height} aria-hidden="true">
              <defs><marker id={arrow} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 10 5 0 10z" fill="context-stroke" stroke="none" /></marker></defs>
              {ways.map(({ edge, from, to }) => <path key={edge.id} d={edgePath(from, to)} data-kind="way" data-outcome={edge.outcome ?? undefined} data-near={selected !== null && (from.id === selected || to.id === selected) ? "" : undefined} markerEnd={`url(#${arrow})`} />)}
            </svg>
            {ways.map(({ edge, from, to }) => {
              const middle = edgeMiddle(from, to);
              return edge.label && <span key={edge.id} className="flow-label" data-outcome={edge.outcome ?? undefined} style={{ left: middle.x, top: middle.y }}>{edge.label}</span>;
            })}
            {workflow.nodes.map((node) => {
              const kind = stepKind(node);
              const Sign = STEP_ICON[kind];
              return (
                <div key={node.id} className="node" data-kind={kind} data-step={node.id} data-selected={selected === node.id ? "" : undefined} style={{ left: node.position.x, top: node.position.y, width: NODE.w, height: NODE.h }}>
                  <button type="button" className="node-main" aria-pressed={selected === node.id} onClick={() => onSelect(node.id)} onPointerDown={(event) => take(event, node)} onPointerMove={pull} onPointerUp={drop} onPointerCancel={drop} onKeyDown={(event) => keys(event, node)}>
                    <Sign size={20} aria-hidden="true" />
                    <span className="node-text"><span className="node-title">{node.name}</span><span className="node-sub">{about(node)}</span></span>
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      <p className="canvas-hint">{t("wf.canvasHelp")}</p>
      <div className="canvas-tools" role="toolbar" aria-label={t("tree.tools")}>
        <IconButton small kind="quiet" icon={Minus} name={t("tree.zoomOut")} onClick={() => zoomBy(1 / 1.2)} />
        <span aria-live="polite">{Math.round(zoom * 100)}%</span>
        <IconButton small kind="quiet" icon={Plus} name={t("tree.zoomIn")} onClick={() => zoomBy(1.2)} />
        <IconButton small kind="quiet" icon={Scan} name={t("tree.fit")} onClick={fit} />
      </div>
    </section>
  );
}
