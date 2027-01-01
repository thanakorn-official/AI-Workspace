/** One workflow, drawn: its steps, the picked one's settings beside them, and what still keeps it from running. Rust
 *  checks it after every change and again before a run. */
import { Badge, Button, Dialog, Field, Form, Menu, Note, Page } from "@noah/ui";
import { Ellipsis, Pencil, Plus, Trash2, TriangleAlert } from "@noah/ui/signs";
import { useEffect, useState } from "react";
import { api } from "../api";
import type { WorkflowDefinition } from "../bindings/WorkflowDefinition";
import type { WorkflowIssue } from "../bindings/WorkflowIssue";
import { t } from "../i18n";
import { deleteWorkflow, leave, notify, saveWorkflow, setUnsaved } from "../state/store";
import { Confirm } from "../ui/common";
import { useUnsaved } from "../ui/useUnsaved";
import { StepForm } from "./StepForm";
import { STEP_ICON, WorkflowCanvas } from "./WorkflowCanvas";
import { issueText } from "./workflow-issues";
import { addStep, blankStep, connect, findNode, freeSpot, moveStep, removeStep, type StepKind, type StepNames } from "./workflow-model";

const KINDS: readonly StepKind[] = ["implement", "review", "decision", "end"];

export function stepNames(): StepNames {
  return {
    start: t("wf.kind.start"), implement: t("wf.kind.implement"), review: t("wf.kind.review"), fix: t("wf.fixName"), decision: t("wf.kind.decision"), end: t("wf.kind.end"),
    approved: t("wf.route.approved"), needsChanges: t("wf.route.needsChanges"), finished: t("wf.finished"),
  };
}

export function WorkflowEditor({ initial, isNew, onClose }: { initial: WorkflowDefinition; isNew: boolean; onClose: () => void }) {
  const [draft, setDraft] = useState(initial);
  const [picked, setPicked] = useState<string | null>(null);
  const [issues, setIssues] = useState<WorkflowIssue[] | null>(null);
  const [kept, setKept] = useState(!isNew);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState<"name" | "delete" | null>(null);
  const node = findNode(draft, picked);
  useUnsaved(dirty);

  const change = (next: WorkflowDefinition) => {
    setDraft(next);
    setDirty(true);
  };
  // Asked again once the changes settle.
  useEffect(() => {
    const timer = window.setTimeout(() => void api.checkWorkflow(draft).then(setIssues, () => setIssues(null)), 250);
    return () => window.clearTimeout(timer);
  }, [draft]);

  const add = (kind: StepKind) => {
    const step = blankStep(kind, freeSpot(draft, node), stepNames());
    const next = addStep(draft, step);
    // A new step follows the picked one when that can lead on without a route.
    change(node && (node.type === "start" || node.type === "agent") ? connect(next, node.id, step.id) : next);
    setPicked(step.id);
  };
  const removeOne = (id: string) => {
    change(removeStep(draft, id));
    setPicked(null);
  };
  const save = async () => {
    setSaving(true);
    const found = await saveWorkflow(draft);
    setSaving(false);
    if (!found) return;
    setIssues(found);
    setDirty(false);
    setKept(true);
    notify("info", t(found.length === 0 ? "wf.saved" : "wf.savedIssues", { name: draft.name }));
  };
  const remove = async () => {
    setAsking(null);
    if (kept && !(await deleteWorkflow(draft.id))) return;
    setUnsaved(false);
    onClose();
    notify("info", t("wf.deleted", { name: draft.name }));
  };

  const ready = issues?.length === 0;
  return (
    <Page fill title={draft.name} close={{ name: t("wf.back"), run: () => leave(onClose) }}
      lead={<span id="workflow-state" className="flow-state" role="status">
        {issues && <Badge dot tone={ready ? "good" : "warn"}>{ready ? t("wf.ready") : t("wf.issues", { count: issues.length })}</Badge>}
        {(dirty || !kept) && <Badge dot tone="accent">{t("wf.unsaved")}</Badge>}
      </span>}
      actions={<>
        <Menu id="add-step" icon={Plus} side="end" name={t("wf.add")} items={KINDS.map((kind) => ({ key: kind, name: t(`wf.kind.${kind}`), hint: t(`wf.kind.${kind}.about`), icon: STEP_ICON[kind], run: () => add(kind) }))} />
        <Menu id="workflow-menu" bare kind="quiet" side="end" icon={Ellipsis} name={t("wf.more")} items={[
          { key: "rename", name: t("wf.rename"), icon: Pencil, run: () => setAsking("name") },
          null,
          { key: "delete", name: t("wf.delete"), icon: Trash2, tone: "danger", run: () => setAsking("delete") },
        ]} />
        <Button id="save-workflow" kind="primary" disabled={saving || (kept && !dirty)} onClick={() => void save()}>{saving ? t("common.saving") : t("common.save")}</Button>
      </>}>
      <div className="flow">
        {issues && issues.length > 0 && <Note tone="warn" icon={TriangleAlert} title={t("wf.issuesTitle")} text={<ul id="workflow-issues">{issues.map(issueText).map((text) => <li key={text}>{text}</li>)}</ul>} />}
        <WorkflowCanvas workflow={draft} selected={picked} onSelect={setPicked} onMove={(id, position) => change(moveStep(draft, id, position))} onRemove={removeOne} />
      </div>
      {node && <StepForm key={node.id} workflow={draft} node={node} onChange={change} onRemove={() => removeOne(node.id)} onClose={() => setPicked(null)} />}
      {asking === "name" && (
        <Dialog title={t("wf.rename")} close={{ name: t("common.closeQuestion"), run: () => setAsking(null) }} actions={<Button type="submit" form="rename-workflow" kind="primary">{t("wf.renameDo")}</Button>}>
          <Form id="rename-workflow" onSend={(filled) => { change({ ...draft, name: String(filled.get("name")).trim() || draft.name }); setAsking(null); }}>
            <Field name="name" label={t("wf.name")} needed={t("wf.nameNeeded")} maxLength={120} defaultValue={draft.name} autoFocus onFocus={(event) => event.target.select()} />
          </Form>
        </Dialog>
      )}
      {asking === "delete" && <Confirm danger title={t("wf.deleteTitle", { name: draft.name })} does={t("wf.delete")} onConfirm={() => void remove()} onCancel={() => setAsking(null)}>{t("wf.deleteBody")}</Confirm>}
    </Page>
  );
}
