/**
 * Editing several agents at once. Every field starts at "Keep as it is"; only the fields the user
 * changes are written, to every picked agent.
 */
import { Save, X } from "lucide-react";
import { useEffect, useId, useState } from "react";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { ModelInfo } from "../bindings/ModelInfo";
import type { OutputKind } from "../bindings/OutputKind";
import type { ProviderId } from "../bindings/ProviderId";
import { api } from "../api";
import { t } from "../i18n";
import { attempt } from "../state/store";
import { providerName } from "../ui/common";
import { applyChanges, KEEP, TOOLS, type Changes, type Toggle } from "./bulk";
import { Select } from "../ui/Select";

const PROVIDERS: ProviderId[] = ["claude_code", "codex_cli", "antigravity"];
const OUTPUTS: OutputKind[] = ["edit", "review", "report"];
function ToggleSelect({ id, value, onChange }: { id: string; value: Toggle; onChange: (value: Toggle) => void }) {
  return (
    <Select id={id} value={value} onChange={(event) => onChange(event.target.value as Toggle)}>
      <option value="keep">{t("bulk.keep")}</option>
      <option value="on">{t("bulk.on")}</option>
      <option value="off">{t("bulk.off")}</option>
    </Select>
  );
}

export function BulkEditor({ agents, onSaved, onClose }: { agents: AgentDefinition[]; onSaved: (list: AgentDefinition[], failed: number) => void; onClose: () => void }) {
  const [changes, setChanges] = useState<Changes>(KEEP);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [saving, setSaving] = useState(false);
  const ids = useId();
  const update = (patch: Partial<Changes>) => setChanges((current) => ({ ...current, ...patch }));
  const touched = JSON.stringify(changes) !== JSON.stringify(KEEP);

  useEffect(() => {
    let current = true;
    setModels([]);
    const provider = changes.providerId;
    if (provider === "keep" || provider === "orchestrator") return;
    void attempt(() => api.providerModels(provider)).then((found) => { if (current) setModels(found ?? []); });
    return () => { current = false; };
  }, [changes.providerId]);

  const save = async () => {
    setSaving(true);
    let list: AgentDefinition[] | undefined;
    let failed = 0;
    for (const agent of agents) {
      const next = applyChanges(agent, changes);
      if (JSON.stringify(next) === JSON.stringify(agent)) continue;
      const saved = await attempt(() => api.saveAgent(next, false));
      if (saved) list = saved;
      else failed += 1;
    }
    setSaving(false);
    onSaved(list ?? [], failed);
  };

  return (
    <aside className="editor bulk-editor" aria-labelledby="bulk-title">
      <header className="editor-head">
        <h2 id="bulk-title">{t("bulk.title", { count: agents.length })}</h2>
        <button type="button" className="icon-button" onClick={onClose} aria-label={t("common.close")}><X size={16} aria-hidden="true" /></button>
      </header>
      <form className="editor-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <p className="hint">{t("bulk.intro")}</p>
        <ul className="bulk-names">
          {agents.slice(0, 12).map((agent) => <li key={agent.id} className="tag">{agent.name}</li>)}
          {agents.length > 12 && <li className="tag">{t("bulk.more", { count: agents.length - 12 })}</li>}
        </ul>
        <div className="form-row">
          <label htmlFor={`${ids}-on`}>{t("field.enabled")}</label>
          <ToggleSelect id={`${ids}-on`} value={changes.enabled} onChange={(enabled) => update({ enabled })} />
        </div>
        <div className="form-row">
          <label htmlFor={`${ids}-cli`}>{t("field.cli")}</label>
          <Select id={`${ids}-cli`} value={changes.providerId} onChange={(event) => update({ providerId: event.target.value as Changes["providerId"], modelId: "keep" })}>
            <option value="keep">{t("bulk.keep")}</option>
            <option value="orchestrator">{t("agents.follow")}</option>
            {PROVIDERS.map((id) => <option key={id} value={id}>{providerName(id)}</option>)}
          </Select>
        </div>
        <div className="form-row">
          <label htmlFor={`${ids}-model`}>{t("field.model")}</label>
          <Select id={`${ids}-model`} value={changes.modelId} disabled={changes.providerId === "orchestrator"} onChange={(event) => update({ modelId: event.target.value })}>
            <option value="keep">{changes.providerId === "keep" ? t("bulk.keep") : changes.providerId === "orchestrator" ? t("agents.follow") : t("bulk.keepAuto")}</option>
            <option value="auto">{t("model.auto")}</option>
            {models.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
          </Select>
        </div>
        <div className="form-row">
          <label htmlFor={`${ids}-mode`}>{t("field.output")}</label>
          <Select id={`${ids}-mode`} value={changes.outputKind} onChange={(event) => update({ outputKind: event.target.value as Changes["outputKind"] })}>
            <option value="keep">{t("bulk.keep")}</option>
            {OUTPUTS.map((output) => <option key={output} value={output}>{t(`output.${output}`)}</option>)}
          </Select>
        </div>
        <fieldset className="form-row wide">
          <legend>{t("field.tools")}</legend>
          <div className="bulk-tools">
            {TOOLS.map((tool) => (
              <label key={tool} className="tool-field">
                <span>{t(`tool.${tool}`)}</span>
                <ToggleSelect id={`${ids}-${tool}`} value={changes.tools[tool]} onChange={(value) => update({ tools: { ...changes.tools, [tool]: value } })} />
              </label>
            ))}
          </div>
          <p className="hint">{t("field.toolsHint")}</p>
        </fieldset>
        <div className="form-row">
          <label htmlFor={`${ids}-time`}>{t("field.timeout")}</label>
          <input id={`${ids}-time`} type="number" min={1} max={240} placeholder={t("bulk.keep")} value={changes.timeoutMinutes} onChange={(event) => update({ timeoutMinutes: event.target.value })} />
        </div>
        <div className="form-row">
          <label htmlFor={`${ids}-tries`}>{t("field.attempts")}</label>
          <input id={`${ids}-tries`} type="number" min={1} max={10} placeholder={t("bulk.keep")} value={changes.maxAttempts} onChange={(event) => update({ maxAttempts: event.target.value })} />
        </div>
        <div className="editor-actions">
          <span className="spacer" />
          <button type="button" onClick={onClose}>{t("common.cancel")}</button>
          <button type="submit" className="button-primary" disabled={saving || !touched}><Save size={15} aria-hidden="true" />{saving ? t("common.saving") : t("bulk.save", { count: agents.length })}</button>
        </div>
      </form>
    </aside>
  );
}
