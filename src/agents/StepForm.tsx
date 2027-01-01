/** One step of a workflow, beside the drawing: what it does, and where it leads. */
import { Button, Check, Choice, Field, Form, Hint, IconButton, Select, Side, TextArea } from "@noah/ui";
import { Trash2, X } from "@noah/ui/signs";
import type { Outcome } from "../bindings/Outcome";
import type { WorkflowDefinition } from "../bindings/WorkflowDefinition";
import type { WorkflowNode } from "../bindings/WorkflowNode";
import { t } from "../i18n";
import { CLIS } from "../state/store";
import { providerName } from "../ui/common";
import { useModels } from "../ui/useModels";
import { connect, disconnect, findNode, outgoing, renameRoutes, stepKind, updateStep, type AgentNode } from "./workflow-model";

interface Props { workflow: WorkflowDefinition; node: WorkflowNode; onChange: (workflow: WorkflowDefinition) => void }

function Connections({ workflow, node, onChange }: Props) {
  const others = workflow.nodes.filter((other) => other.id !== node.id && other.type !== "start");
  const links = outgoing(workflow, node.id);
  if (node.type === "end") return null;
  if (node.type === "decision") {
    const routes: ReadonlyArray<readonly [Outcome, string]> = [["approved", node.routeLabels.approved], ["needs_changes", node.routeLabels.needs_changes]];
    return routes.map(([outcome, route]) => {
      const now = links.find((link) => link.outcome === outcome);
      return (
        <Select key={outcome} name={`route-${outcome}`} label={t("wf.when", { route })} value={now?.target ?? ""} options={[["", t("wf.notConnected")], ...others.map((other) => [other.id, other.name] as const)]}
          onPick={(target) => onChange(target !== "" ? connect(workflow, node.id, target, outcome) : now ? disconnect(workflow, now.id) : workflow)} />
      );
    });
  }
  const free = others.filter((other) => !links.some((link) => link.target === other.id));
  return (
    <>
      <Select name="leads-to" label={t("wf.leadsTo")} value="" disabled={free.length === 0} options={[["", t("wf.addConnection")], ...free.map((other) => [other.id, other.name] as const)]} onPick={(target) => target !== "" && onChange(connect(workflow, node.id, target))} />
      {links.length > 0 && (
        <ul className="members">
          {links.map((link) => {
            const name = findNode(workflow, link.target)?.name ?? link.target;
            return <li key={link.id}><span>{name}</span><IconButton small kind="quiet" icon={X} name={t("wf.removeConnection", { name })} onClick={() => onChange(disconnect(workflow, link.id))} /></li>;
          })}
        </ul>
      )}
    </>
  );
}

function AgentFields({ node, onNode }: { node: AgentNode; onNode: (patch: Partial<AgentNode>) => void }) {
  const models = useModels(node.providerId);
  return (
    <>
      <Choice label={t("wf.mode")} value={node.mode} options={[["implement", t("wf.kind.implement")], ["review", t("wf.kind.review")]]} onPick={(mode) => onNode({ mode })} />
      <Select name="cli" label={t("wf.cli")} value={node.providerId} options={CLIS.map((cli) => [cli, providerName(cli)] as const)} onPick={(providerId) => onNode({ providerId, modelId: "auto" })} />
      <Field name="model" label={t("wf.model")} hint={t("wf.modelHint")} maxLength={120} placeholder={t("model.auto")} suggestions={models.filter(({ id }) => id !== "auto").map((model) => [model.id, model.name] as const)}
        value={node.modelId === "auto" ? "" : node.modelId} onChange={(event) => onNode({ modelId: event.target.value.trim() === "" ? "auto" : event.target.value })} />
      <TextArea name="instruction" label={t("wf.instruction")} hint={t(node.mode === "review" ? "wf.reviewHint" : "wf.instructionHint")} rows={6} maxLength={20_000} value={node.instruction} onChange={(event) => onNode({ instruction: event.target.value })} />
      <Check name="previous" checked={node.includePreviousOutput} onChange={(event) => onNode({ includePreviousOutput: event.target.checked })}>{t("wf.previous")}</Check>
    </>
  );
}

export function StepForm({ workflow, node, onChange, onRemove, onClose }: Props & { onRemove: () => void; onClose: () => void }) {
  const patch = (values: Partial<WorkflowNode>) => onChange(updateStep(workflow, node.id, (now) => ({ ...now, ...values }) as WorkflowNode));
  return (
    <Side room of={node.id} title={t(`wf.kind.${stepKind(node)}`)} close={{ name: t("common.close"), run: onClose }}
      foot={node.type !== "start" && <Button id="delete-step" kind="quiet" tone="danger" icon={Trash2} onClick={onRemove}>{t("wf.deleteStep")}</Button>}>
      <Form onSend={onClose}>
        <Field name="name" label={t("wf.stepName")} maxLength={120} value={node.name} onChange={(event) => patch({ name: event.target.value })} />
        {node.type === "agent" && <AgentFields node={node} onNode={patch} />}
        {node.type === "decision" && <>
          <Hint>{t("wf.decisionHint")}</Hint>
          <Field name="approved" label={t("wf.routeApproved")} maxLength={60} value={node.routeLabels.approved} onChange={(event) => onChange(renameRoutes(workflow, node.id, event.target.value, node.routeLabels.needs_changes))} />
          <Field name="changes" label={t("wf.routeChanges")} maxLength={60} value={node.routeLabels.needs_changes} onChange={(event) => onChange(renameRoutes(workflow, node.id, node.routeLabels.approved, event.target.value))} />
        </>}
        {node.type === "end" && <TextArea name="summary" label={t("wf.summary")} rows={3} maxLength={1_000} value={node.summary} onChange={(event) => patch({ summary: event.target.value })} />}
        <Connections workflow={workflow} node={node} onChange={onChange} />
      </Form>
    </Side>
  );
}
