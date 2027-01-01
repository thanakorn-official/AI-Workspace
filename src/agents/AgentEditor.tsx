/** One agent, beside the list. Rust checks every field again when it is saved. */
import { Button, Check, Choice, Field, Form, Hint, Select, Side, Switch, TextArea } from "@noah/ui";
import { Trash2 } from "@noah/ui/signs";
import { useId, useState } from "react";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { ProviderId } from "../bindings/ProviderId";
import { t } from "../i18n";
import { CLIS, deleteAgents, leave, notify, saveAgents, saveOrchestrator, setUnsaved, useStore } from "../state/store";
import { Confirm, LEAD_ICON, modelLabel, modelOptions, providerName } from "../ui/common";
import { IconPicker } from "../ui/IconPicker";
import { useModels } from "../ui/useModels";
import { useUnsaved } from "../ui/useUnsaved";
import { TOOLS } from "./bulk";
import { freeId, slug } from "./ids";
import { KINDS } from "./roster";
import { ROLES, roleLabel } from "./roles";

const MINUTE = 60_000;

export function blankAgent(): AgentDefinition {
  return {
    id: "", name: "", group: "easy", specialty: "", description: "", goal: "", systemPrompt: "", icon: "bot",
    followOrchestrator: false, providerId: "claude_code", modelId: "auto", effort: null, tools: ["read", "edit"], pathPermissions: ["**"],
    useProjectMemory: true, outputKind: "edit", timeoutMs: 30 * MINUTE, maxAttempts: 2, enabled: true, builtIn: false,
  };
}

export function AgentEditor({ initial, kind, onClose }: {
  initial: AgentDefinition;
  /** "lead" is the Orchestrator: its icon, CLI, model, time and instructions can change, and it stays. */
  kind: "new" | "agent" | "lead"; onClose: () => void;
}) {
  const agents = useStore((state) => state.agents);
  const orchestrator = useStore((state) => state.orchestrator);
  const [draft, setDraft] = useState(initial);
  const [paths, setPaths] = useState(initial.pathPermissions.join("\n"));
  const [minutes, setMinutes] = useState(String(Math.round(initial.timeoutMs / MINUTE)));
  const [attempts, setAttempts] = useState(String(initial.maxAttempts));
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const form = useId();
  const staff = kind !== "lead";
  const follows = staff && draft.followOrchestrator;
  const models = useModels(follows ? null : draft.providerId);
  const change = (patch: Partial<AgentDefinition>) => setDraft((now) => ({ ...now, ...patch }));

  const next: AgentDefinition = {
    ...draft,
    pathPermissions: paths.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
    timeoutMs: Number(minutes) === Math.round(initial.timeoutMs / MINUTE) ? initial.timeoutMs : Number(minutes) * MINUTE,
    maxAttempts: Number(attempts),
  };
  useUnsaved(!saving && JSON.stringify(next) !== JSON.stringify(initial));

  const pickCli = (cli: ProviderId | "orchestrator") => {
    if (cli === "orchestrator") change({ followOrchestrator: true });
    else change({ followOrchestrator: false, providerId: cli, ...(cli !== draft.providerId && { modelId: "auto" }) });
  };
  const save = async () => {
    setSaving(true);
    const agent = kind === "new" ? { ...next, id: next.id || freeId(next.name, "agent", agents.map(({ id }) => id)) } : next;
    const saved = staff ? (await saveAgents([agent], kind === "new")) === 0 : await saveOrchestrator(agent);
    setSaving(false);
    if (!saved) return;
    setUnsaved(false);
    onClose();
    notify("info", t("agents.saved", { name: agent.name }));
  };
  const remove = async () => {
    setDeleting(false);
    if ((await deleteAgents([initial.id])) > 0) return;
    setUnsaved(false);
    onClose();
    notify("info", t("agents.deleted", { name: initial.name }));
  };

  return (
    <Side room of={`${kind} ${initial.id}`} title={kind === "lead" ? t("tree.orchestrator") : kind === "new" ? t("agents.newTitle") : initial.name} close={{ name: t("common.close"), run: () => leave(onClose) }}
      foot={<>
        {kind === "agent" && <Button id="delete-agent" kind="quiet" tone="danger" icon={Trash2} onClick={() => setDeleting(true)}>{t("agents.delete")}</Button>}
        <Button id="save-agent" type="submit" form={form} kind="primary" disabled={saving}>{saving ? t("common.saving") : t("common.save")}</Button>
      </>}>
      <Form id={form} onSend={() => void save()}>
        <div className="named">
          <IconPicker lead={!staff} value={draft.icon || (staff ? "bot" : LEAD_ICON)} label={t("agents.pickIcon")} onChange={(icon) => change({ icon })} />
          <Field name="name" label={t("field.name")} needed={t("field.nameNeeded")} maxLength={80} readOnly={!staff} autoFocus={kind === "new"} value={draft.name} onChange={(event) => change({ name: event.target.value })} />
        </div>
        {staff && <>
          <Switch label={t("field.enabled")} hint={t("field.enabledHint")} on={draft.enabled} onChange={(enabled) => change({ enabled })} />
          <Field name="role" label={t("field.specialty")} hint={t("field.specialtyHint")} needed={t("field.specialtyNeeded")} maxLength={64} suggestions={ROLES.map((role) => [role, roleLabel(role)] as const)}
            value={draft.specialty} onChange={(event) => change({ specialty: event.target.value })} />
          <TextArea name="skill" label={t("field.skill")} hint={t("field.skillHint")} needed={t("field.skillNeeded")} rows={3} maxLength={500}
            value={draft.description || draft.goal} onChange={(event) => change({ description: event.target.value, goal: event.target.value })} />
        </>}
        <Select name="cli" label={t("field.cli")} value={follows ? "orchestrator" : draft.providerId} onPick={pickCli}
          options={[...(staff ? [["orchestrator", t("agents.follow")] as const] : []), ...CLIS.map((cli) => [cli, providerName(cli)] as const)]}
          {...(follows && orchestrator && { hint: t("agents.followHint", { cli: providerName(orchestrator.providerId), model: modelLabel(orchestrator.modelId) }) })} />
        {!follows && <Select name="model" label={t("field.model")} value={draft.modelId} options={modelOptions(models, draft.modelId)} onPick={(modelId) => change({ modelId })} />}
        {staff && <>
          <Choice label={t("field.output")} hint={t(`output.${draft.outputKind}.about`)} value={draft.outputKind} options={KINDS.map((one) => [one, t(`output.${one}`)] as const)} onPick={(outputKind) => change({ outputKind })} />
          <fieldset className="picks">
            <legend>{t("field.tools")}</legend>
            {TOOLS.map((tool) => <Check key={tool} name={tool} checked={draft.tools.includes(tool)} onChange={(event) => change({ tools: TOOLS.filter((one) => (one === tool ? event.target.checked : draft.tools.includes(one))) })}>{t(`tool.${tool}`)}</Check>)}
            <Hint>{t("field.toolsHint")}</Hint>
          </fieldset>
        </>}
        <TextArea name="instructions" label={t("field.prompt")} hint={t("field.promptHint")} rows={5} maxLength={20_000} value={draft.systemPrompt} onChange={(event) => change({ systemPrompt: event.target.value })} />
        <details>
          <summary>{t("field.more")}</summary>
          <div className="ui-form">
            <Field name="minutes" type="number" min={1} max={240} label={t("field.timeout")} needed={t("field.timeoutNeeded")} value={minutes} onChange={(event) => setMinutes(event.target.value)} />
            {staff && <>
              <Field name="attempts" type="number" min={1} max={10} label={t("field.attempts")} needed={t("field.attemptsNeeded")} value={attempts} onChange={(event) => setAttempts(event.target.value)} />
              <TextArea name="paths" label={t("field.paths")} hint={t("field.pathsHint")} rows={3} value={paths} onChange={(event) => setPaths(event.target.value)} />
            </>}
            {kind === "new" && <Field name="id" label={t("field.id")} hint={t("field.idHint")} maxLength={60} placeholder={slug(draft.name)} value={draft.id} onChange={(event) => change({ id: event.target.value.toLowerCase().replace(/[^a-z0-9-]+/g, "-") })} />}
          </div>
        </details>
      </Form>
      {deleting && <Confirm danger title={t("agents.deleteTitle", { name: initial.name })} does={t("agents.delete")} onConfirm={() => void remove()} onCancel={() => setDeleting(false)}>{t(initial.builtIn ? "agents.deleteBuiltInBody" : "agents.deleteBody")}</Confirm>}
    </Side>
  );
}
