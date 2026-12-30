/** Several agents at once. Every field starts at "Keep as it is"; only what the user changes is written, to each. */
import { Button, Field, Form, Hint, Select, Side } from "@noah/ui";
import { useId, useState } from "react";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import { t } from "../i18n";
import { CLIS, isCli, leave, notify, saveAgents, setUnsaved } from "../state/store";
import { providerName } from "../ui/common";
import { useModels } from "../ui/useModels";
import { useUnsaved } from "../ui/useUnsaved";
import { applyChanges, KEEP, TOOLS, type Changes, type Toggle } from "./bulk";
import { KINDS } from "./roster";

/** More names than this are counted, not listed. */
const NAMES = 8;

function OnOff({ name, label, value, onPick }: { name: string; label: string; value: Toggle; onPick: (value: Toggle) => void }) {
  return <Select name={name} label={label} value={value} options={[["keep", t("bulk.keep")], ["on", t("bulk.on")], ["off", t("bulk.off")]]} onPick={onPick} />;
}

export function BulkEditor({ agents, onClose }: { agents: readonly AgentDefinition[]; onClose: () => void }) {
  const [changes, setChanges] = useState<Changes>(KEEP);
  const [saving, setSaving] = useState(false);
  const form = useId();
  const { providerId: cli } = changes;
  const models = useModels(isCli(cli) ? cli : null);
  const change = (patch: Partial<Changes>) => setChanges((now) => ({ ...now, ...patch }));
  const touched = JSON.stringify(changes) !== JSON.stringify(KEEP);
  useUnsaved(!saving && touched);

  const save = async () => {
    setSaving(true);
    const changed = agents.map((agent) => [agent, applyChanges(agent, changes)] as const).filter(([before, after]) => JSON.stringify(before) !== JSON.stringify(after)).map(([, after]) => after);
    const failed = await saveAgents(changed);
    setSaving(false);
    setUnsaved(false);
    onClose();
    notify(failed > 0 ? "error" : "info", failed > 0 ? t("bulk.someFailed", { count: failed }) : t("bulk.saved", { count: agents.length }));
  };

  return (
    <Side room of="several" title={t("bulk.title", { count: agents.length })} close={{ name: t("common.close"), run: () => leave(onClose) }}
      foot={<Button id="save-chosen" type="submit" form={form} kind="primary" disabled={saving || !touched}>{saving ? t("common.saving") : t("bulk.save", { count: agents.length })}</Button>}>
      <p className="nothing">{agents.slice(0, NAMES).map(({ name }) => name).join(", ")}{agents.length > NAMES && ` ${t("bulk.more", { count: agents.length - NAMES })}`}</p>
      <Form id={form} onSend={() => void save()}>
        <Hint>{t("bulk.intro")}</Hint>
        <OnOff name="enabled" label={t("field.enabled")} value={changes.enabled} onPick={(enabled) => change({ enabled })} />
        <Select name="cli" label={t("field.cli")} value={cli} options={[["keep", t("bulk.keep")], ["orchestrator", t("agents.follow")], ...CLIS.map((one) => [one, providerName(one)] as const)]} onPick={(providerId) => change({ providerId, modelId: "keep" })} />
        {cli !== "orchestrator" && (
          <Select name="model" label={t("field.model")} value={changes.modelId} onPick={(modelId) => change({ modelId })}
            options={[["keep", t(cli === "keep" ? "bulk.keep" : "bulk.keepAuto")], ["auto", t("model.auto")], ...models.filter(({ id }) => id !== "auto").map(({ id, name }) => [id, name] as const)]} />
        )}
        <Select name="kind" label={t("field.output")} value={changes.outputKind} options={[["keep", t("bulk.keep")], ...KINDS.map((kind) => [kind, t(`output.${kind}`)] as const)]} onPick={(outputKind) => change({ outputKind })} />
        {TOOLS.map((tool) => <OnOff key={tool} name={tool} label={t(`tool.${tool}`)} value={changes.tools[tool]} onPick={(value) => change({ tools: { ...changes.tools, [tool]: value } })} />)}
        <Field name="minutes" type="number" min={1} max={240} label={t("field.timeout")} wrong={t("field.timeoutNeeded")} placeholder={t("bulk.keep")} value={changes.timeoutMinutes} onChange={(event) => change({ timeoutMinutes: event.target.value })} />
        <Field name="attempts" type="number" min={1} max={10} label={t("field.attempts")} wrong={t("field.attemptsNeeded")} placeholder={t("bulk.keep")} value={changes.maxAttempts} onChange={(event) => change({ maxAttempts: event.target.value })} />
        <Hint>{t("field.toolsHint")}</Hint>
      </Form>
    </Side>
  );
}
