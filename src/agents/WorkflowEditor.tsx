/**
 * Draws one workflow: its steps on a canvas, the selected step's settings beside it, and what still
 * stops it from running. NOAH checks the workflow in Rust after every change and again before a run.
 */
import { ArrowLeft, Flag, GitFork, Hammer, Maximize, Minus, Play, Plus, Save, SearchCheck, Trash2, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import type { Outcome } from "../bindings/Outcome";
import type { ProviderId } from "../bindings/ProviderId";
import type { WorkflowDefinition } from "../bindings/WorkflowDefinition";
import type { WorkflowIssue } from "../bindings/WorkflowIssue";
import type { WorkflowNode } from "../bindings/WorkflowNode";
import { api } from "../api";
import { t } from "../i18n";
import { deleteWorkflow, notify, saveWorkflow } from "../state/store";
import { Confirm, modelLabel, providerName } from "../ui/common";
import { issueText } from "./workflow-issues";
import {
  GRID,
  NODE,
  addStep,
  blankStep,
  canvasSize,
  connect,
  contentSize,
  disconnect,
  edgeMiddle,
  edgePath,
  findNode,
  freeSpot,
  moveStep,
  outgoing,
  removeStep,
  renameRoutes,
  stepKind,
  updateStep,
  type StepKind,
  type StepNames,
} from "./workflow-model";
import { Select } from "../ui/Select";

const PROVIDERS: ProviderId[] = ["claude_code", "codex_cli", "antigravity"];

export function stepNames(): StepNames {
  return {
    start: t("wf.kind.start"),
    implement: t("wf.kind.implement"),
    review: t("wf.kind.review"),
    fix: t("wf.fixName"),
    decision: t("wf.kind.decision"),
    end: t("wf.kind.end"),
    approved: t("wf.route.approved"),
    needsChanges: t("wf.route.needsChanges"),
    finished: t("wf.finished"),
  };
}

const ICONS: Record<StepKind | "start", ReactNode> = {
  start: <Play size={16} aria-hidden="true" />,
  implement: <Hammer size={16} aria-hidden="true" />,
  review: <SearchCheck size={16} aria-hidden="true" />,
  decision: <GitFork size={16} aria-hidden="true" />,
  end: <Flag size={16} aria-hidden="true" />,
};

function subtitle(node: WorkflowNode): string {
  switch (node.type) {
    case "start":
      return t("wf.startSub");
    case "end":
      return t("wf.endSub");
    case "decision":
      return `${node.routeLabels.approved} / ${node.routeLabels.needs_changes}`;
    case "agent":
      return node.modelId === "auto" ? providerName(node.providerId) : `${providerName(node.providerId)} · ${modelLabel(node.modelId)}`;
  }
}

function Row({ label, hint, children }: { label: string; hint?: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="form-row wide">
      <label htmlFor={id}>{label}</label>
      {children(id)}
      {hint && <p className="hint">{hint}</p>}
    </div>
  );
}

interface CanvasProps {
  workflow: WorkflowDefinition;
  selected: string | null;
  onSelect: (id: string | null) => void;
  onMove: (id: string, position: { x: number; y: number }) => void;
  onRemove: (id: string) => void;
}

const ZOOM_MIN = 0.4;
/** Fitting never shrinks text below this; a wider workflow scrolls instead. */
const READABLE_ZOOM = 0.75;
const ZOOM_MAX = 1.5;

function Canvas({ workflow, selected, onSelect, onMove, onRemove }: CanvasProps) {
  const size = canvasSize(workflow);
  const drag = useRef<{ id: string; pointerX: number; pointerY: number; x: number; y: number } | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const fit = () => {
    const element = scroller.current;
    if (!element) return;
    const content = contentSize(workflow);
    const scale = Math.min((element.clientWidth - 48) / (content.width + 40), (element.clientHeight - 48) / (content.height + 40), 1);
    setZoom(Math.max(READABLE_ZOOM, Math.floor(scale * 100) / 100));
  };
  // The whole workflow is in view when the editor opens.
  useLayoutEffect(fit, []);
  const zoomBy = (factor: number) => setZoom((value) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(value * factor * 100) / 100)));
  const markerId = useId().replace(/:/g, "");

  const nodes = useMemo(() => new Map(workflow.nodes.map((node) => [node.id, node])), [workflow.nodes]);

  const pointerDown = (event: PointerEvent<HTMLButtonElement>, node: WorkflowNode) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: node.id, pointerX: event.clientX, pointerY: event.clientY, x: node.position.x, y: node.position.y };
    onSelect(node.id);
  };
  const pointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const current = drag.current;
    if (!current) return;
    const dx = (event.clientX - current.pointerX) / zoom;
    const dy = (event.clientY - current.pointerY) / zoom;
    if (Math.abs(dx) + Math.abs(dy) < 4) return;
    onMove(current.id, { x: current.x + dx, y: current.y + dy });
  };
  const keyDown = (event: KeyboardEvent<HTMLButtonElement>, node: WorkflowNode) => {
    const step = event.shiftKey ? GRID * 5 : GRID;
    const moves: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    const move = moves[event.key];
    if (move) {
      event.preventDefault();
      onMove(node.id, { x: node.position.x + move[0], y: node.position.y + move[1] });
    } else if ((event.key === "Delete" || event.key === "Backspace") && node.type !== "start") {
      event.preventDefault();
      onRemove(node.id);
    }
  };

  return (
    <div className="wf-canvas-area">
    <div className="canvas-tools wf-zoom" role="toolbar" aria-label={t("tree.tools")}>
      <button type="button" className="icon-button" aria-label={t("tree.zoomOut")} onClick={() => zoomBy(1 / 1.2)}><Minus size={15} aria-hidden="true" /></button>
      <span className="zoom-level">{Math.round(zoom * 100)}%</span>
      <button type="button" className="icon-button" aria-label={t("tree.zoomIn")} onClick={() => zoomBy(1.2)}><Plus size={15} aria-hidden="true" /></button>
      <button type="button" className="icon-button" aria-label={t("tree.fit")} onClick={fit}><Maximize size={15} aria-hidden="true" /></button>
    </div>
    <div ref={scroller} className="wf-canvas-scroll" onPointerDown={(event) => { if (event.target === event.currentTarget) onSelect(null); }}>
      <div className="wf-canvas-size" style={{ width: size.width * zoom, height: size.height * zoom }}>
      <div className="wf-canvas" style={{ width: size.width, height: size.height, transform: `scale(${zoom})` }} role="group" aria-label={t("wf.canvasLabel")}>
        <svg className="wf-edges" width={size.width} height={size.height} aria-hidden="true">
          <defs>
            <marker id={markerId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" />
            </marker>
          </defs>
          {workflow.edges.map((item) => {
            const from = nodes.get(item.source);
            const to = nodes.get(item.target);
            if (!from || !to) return null;
            return <path key={item.id} className="wf-edge" data-outcome={item.outcome ?? undefined} d={edgePath(from, to)} markerEnd={`url(#${markerId})`} />;
          })}
        </svg>
        {workflow.edges.map((item) => {
          const from = nodes.get(item.source);
          const to = nodes.get(item.target);
          if (!from || !to || !item.label) return null;
          const middle = edgeMiddle(from, to);
          return (
            <span key={item.id} className="wf-edge-label" data-outcome={item.outcome ?? undefined} style={{ left: middle.x, top: middle.y }}>
              {item.label}
            </span>
          );
        })}
        {workflow.nodes.map((node) => {
          const kind = stepKind(node);
          return (
            <button
              key={node.id}
              type="button"
              className="wf-node"
              data-kind={kind}
              aria-pressed={selected === node.id}
              style={{ left: node.position.x, top: node.position.y, width: NODE.w, height: NODE.h }}
              onPointerDown={(event) => pointerDown(event, node)}
              onPointerMove={pointerMove}
              onPointerUp={() => { drag.current = null; }}
              onPointerCancel={() => { drag.current = null; }}
              onKeyDown={(event) => keyDown(event, node)}
            >
              <span className="wf-node-icon">{ICONS[kind]}</span>
              <span className="wf-node-text">
                <span className="wf-node-name">{node.name}</span>
                <span className="wf-node-sub">{subtitle(node)}</span>
              </span>
            </button>
          );
        })}
      </div>
      </div>
    </div>
    </div>
  );
}

interface StepFormProps {
  workflow: WorkflowDefinition;
  node: WorkflowNode;
  onChange: (workflow: WorkflowDefinition) => void;
  onRemove: () => void;
}

function Connections({ workflow, node, onChange }: Omit<StepFormProps, "onRemove">) {
  const candidates = workflow.nodes.filter((item) => item.id !== node.id && item.type !== "start");
  const links = outgoing(workflow, node.id);
  const routeId = useId();

  if (node.type === "end") return null;
  if (node.type === "decision") {
    const route = (outcome: Outcome, label: string) => {
      const current = links.find((item) => item.outcome === outcome);
      return (
        <div className="form-row wide">
          <label htmlFor={`${routeId}-${outcome}`}>{label}</label>
          <Select
            id={`${routeId}-${outcome}`}
            value={current?.target ?? ""}
            onChange={(event) => {
              const target = event.target.value;
              if (target === "") onChange(current ? disconnect(workflow, current.id) : workflow);
              else onChange(connect(workflow, node.id, target, outcome));
            }}
          >
            <option value="">{t("wf.notConnected")}</option>
            {candidates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </Select>
        </div>
      );
    };
    return (
      <>
        {route("approved", t("wf.whenApproved", { route: node.routeLabels.approved }))}
        {route("needs_changes", t("wf.whenChanges", { route: node.routeLabels.needs_changes }))}
      </>
    );
  }
  const linked = new Set(links.map((item) => item.target));
  return (
    <div className="form-row wide">
      <label htmlFor={routeId}>{t("wf.leadsTo")}</label>
      {links.length > 0 && (
        <ul className="wf-links">
          {links.map((item) => {
            const target = findNode(workflow, item.target);
            return (
              <li key={item.id}>
                <span>{target?.name ?? item.target}</span>
                <button type="button" className="icon-button quiet" aria-label={t("wf.removeConnection", { name: target?.name ?? "" })} onClick={() => onChange(disconnect(workflow, item.id))}>
                  <X size={14} aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <Select id={routeId} value="" onChange={(event) => { if (event.target.value) onChange(connect(workflow, node.id, event.target.value)); }}>
        <option value="">{t("wf.addConnection")}</option>
        {candidates.filter((item) => !linked.has(item.id)).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </Select>
    </div>
  );
}

function StepForm({ workflow, node, onChange, onRemove }: StepFormProps) {
  const update = (change: (node: WorkflowNode) => WorkflowNode) => onChange(updateStep(workflow, node.id, change));
  return (
    <div className="wf-form">
      <p className="inspector-kind">{t(`wf.kind.${stepKind(node)}`)}</p>
      <Row label={t("wf.stepName")}>
        {(id) => <input id={id} value={node.name} maxLength={120} onChange={(event) => update((item) => ({ ...item, name: event.target.value }))} />}
      </Row>
      {node.type === "agent" && (
        <>
          <Row label={t("wf.mode")}>
            {(id) => (
              <Select id={id} value={node.mode} onChange={(event) => update((item) => (item.type === "agent" ? { ...item, mode: event.target.value as "implement" | "review" } : item))}>
                <option value="implement">{t("wf.kind.implement")}</option>
                <option value="review">{t("wf.kind.review")}</option>
              </Select>
            )}
          </Row>
          <Row label={t("wf.cli")}>
            {(id) => (
              <Select id={id} value={node.providerId} onChange={(event) => update((item) => (item.type === "agent" ? { ...item, providerId: event.target.value as ProviderId } : item))}>
                {PROVIDERS.map((provider) => <option key={provider} value={provider}>{providerName(provider)}</option>)}
              </Select>
            )}
          </Row>
          <Row label={t("wf.model")} hint={t("wf.modelHint")}>
            {(id) => <input id={id} className="mono" value={node.modelId} maxLength={120} onChange={(event) => update((item) => (item.type === "agent" ? { ...item, modelId: event.target.value } : item))} />}
          </Row>
          <Row label={t("wf.instruction")} hint={node.mode === "review" ? t("wf.reviewHint") : t("wf.instructionHint")}>
            {(id) => <textarea id={id} rows={6} value={node.instruction} maxLength={20_000} onChange={(event) => update((item) => (item.type === "agent" ? { ...item, instruction: event.target.value } : item))} />}
          </Row>
          <label className="check">
            <input type="checkbox" checked={node.includePreviousOutput} onChange={(event) => update((item) => (item.type === "agent" ? { ...item, includePreviousOutput: event.target.checked } : item))} />
            {t("wf.previous")}
          </label>
        </>
      )}
      {node.type === "decision" && (
        <>
          <Row label={t("wf.routeApproved")}>
            {(id) => <input id={id} value={node.routeLabels.approved} maxLength={60} onChange={(event) => onChange(renameRoutes(workflow, node.id, event.target.value, node.routeLabels.needs_changes))} />}
          </Row>
          <Row label={t("wf.routeChanges")}>
            {(id) => <input id={id} value={node.routeLabels.needs_changes} maxLength={60} onChange={(event) => onChange(renameRoutes(workflow, node.id, node.routeLabels.approved, event.target.value))} />}
          </Row>
          <p className="hint">{t("wf.decisionHint")}</p>
        </>
      )}
      {node.type === "end" && (
        <Row label={t("wf.summary")}>
          {(id) => <textarea id={id} rows={3} value={node.summary} maxLength={1_000} onChange={(event) => update((item) => (item.type === "end" ? { ...item, summary: event.target.value } : item))} />}
        </Row>
      )}
      <Connections workflow={workflow} node={node} onChange={onChange} />
      {node.type !== "start" && (
        <div className="wf-form-actions">
          <button type="button" className="button-danger-quiet" onClick={onRemove}><Trash2 size={15} aria-hidden="true" />{t("wf.deleteStep")}</button>
        </div>
      )}
    </div>
  );
}

interface Props {
  initial: WorkflowDefinition;
  isNew: boolean;
  onClose: () => void;
}

export function WorkflowEditor({ initial, isNew, onClose }: Props) {
  const [draft, setDraft] = useState(initial);
  const [selected, setSelected] = useState<string | null>(null);
  const [issues, setIssues] = useState<WorkflowIssue[] | null>(null);
  const [dirty, setDirty] = useState(isNew);
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState<"delete" | "leave" | null>(null);
  const nameId = useId();

  const change = (next: WorkflowDefinition) => {
    setDraft(next);
    setDirty(true);
  };

  // Rust decides whether the workflow can run; ask again once edits settle.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      api.checkWorkflow(draft).then(setIssues, () => setIssues(null));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [draft]);

  const node = findNode(draft, selected);

  const add = (kind: StepKind) => {
    const step = blankStep(kind, freeSpot(draft, node), stepNames());
    let next = addStep(draft, step);
    // A new step follows the selected one when that one can lead on without a route.
    if (node && (node.type === "start" || node.type === "agent")) next = connect(next, node.id, step.id);
    change(next);
    setSelected(step.id);
  };

  const remove = (id: string) => {
    change(removeStep(draft, id));
    setSelected(null);
  };

  const save = async () => {
    setSaving(true);
    const found = await saveWorkflow(draft);
    setSaving(false);
    if (!found) return;
    setIssues(found);
    setDirty(false);
    notify("info", found.length === 0 ? t("wf.saved", { name: draft.name }) : t("wf.savedIssues", { name: draft.name }));
  };

  const confirm = async () => {
    const action = asking;
    setAsking(null);
    if (action === "leave") onClose();
    if (action === "delete") {
      if (!isNew && !(await deleteWorkflow(draft.id))) return;
      notify("info", t("wf.deleted", { name: draft.name }));
      onClose();
    }
  };

  return (
    <div className="wf-editor">
      <header className="wf-toolbar">
        <button type="button" onClick={() => (dirty ? setAsking("leave") : onClose())}><ArrowLeft size={15} aria-hidden="true" />{t("wf.back")}</button>
        <label htmlFor={nameId} className="visually-hidden">{t("wf.name")}</label>
        <input id={nameId} className="wf-name" value={draft.name} maxLength={120} onChange={(event) => change({ ...draft, name: event.target.value })} />
        {dirty && <span className="tag">{t("wf.unsaved")}</span>}
        <span className="spacer" />
        <div className="wf-add" role="group" aria-label={t("wf.add")}>
          {(["implement", "review", "decision", "end"] as const).map((kind) => (
            <button key={kind} type="button" onClick={() => add(kind)}>{ICONS[kind]}{t(`wf.kind.${kind}`)}</button>
          ))}
        </div>
        <button type="button" className="button-danger-quiet" onClick={() => setAsking("delete")}><Trash2 size={15} aria-hidden="true" />{t("wf.delete")}</button>
        <button type="button" className="button-primary" disabled={saving} onClick={() => void save()}>
          <Save size={15} aria-hidden="true" />{saving ? t("common.saving") : t("common.save")}
        </button>
      </header>
      <Canvas workflow={draft} selected={selected} onSelect={setSelected} onMove={(id, position) => change(moveStep(draft, id, position))} onRemove={remove} />
      <aside className="wf-side" aria-label={t("wf.settings")}>
        {node ? (
          <StepForm key={node.id} workflow={draft} node={node} onChange={change} onRemove={() => remove(node.id)} />
        ) : (
          <p className="hint wf-help">{t("wf.canvasHelp")}</p>
        )}
        <section className="wf-check" aria-live="polite" data-ready={issues !== null && issues.length === 0 ? "" : undefined}>
          <h3>{issues === null ? t("wf.check") : issues.length === 0 ? t("wf.ready") : t("wf.issuesTitle")}</h3>
          {issues !== null && issues.length === 0 && <p className="hint">{dirty ? t("wf.readyUnsaved") : t("wf.readyBody")}</p>}
          {issues !== null && issues.length > 0 && (
            <ul>
              {issues.map((issue) => {
                const text = issueText(issue);
                return <li key={text}>{text}</li>;
              })}
            </ul>
          )}
        </section>
      </aside>
      <Confirm
        open={asking !== null}
        title={asking === "delete" ? t("wf.deleteTitle", { name: draft.name }) : t("wf.leaveTitle")}
        confirmLabel={asking === "delete" ? t("wf.deleteConfirm") : t("wf.leaveConfirm")}
        danger
        onConfirm={() => void confirm()}
        onCancel={() => setAsking(null)}
      >
        <p>{asking === "delete" ? t("wf.deleteBody") : t("wf.leaveBody")}</p>
      </Confirm>
    </div>
  );
}
