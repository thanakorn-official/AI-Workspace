/** Edits one agent. NOAH checks every field again when it saves. */
import { IconPicker, Switch } from "../ui/pickers";
import { ROLES, roleLabel } from "./roles";
import { RefreshCw, Save, Trash2, X } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { ModelInfo } from "../bindings/ModelInfo";
import type { OutputKind } from "../bindings/OutputKind";
import type { ProviderId } from "../bindings/ProviderId";
import { api } from "../api";
import { t } from "../i18n";
import { attempt, useStore } from "../state/store";
import { Confirm, modelLabel, providerName } from "../ui/common";
import { Select } from "../ui/Select";
import { Suggest } from "../ui/Suggest";

const PROVIDERS: ProviderId[] = ["claude_code", "codex_cli", "antigravity"];
const OUTPUTS: OutputKind[] = ["edit", "review", "report"];
const TOOLS = ["read", "edit", "shell"] as const;

export function blankAgent(): AgentDefinition {
  return {
    id: "", name: "", group: "easy", specialty: "", description: "", goal: "", systemPrompt: "", icon: "bot",
    followOrchestrator: false, providerId: "claude_code", modelId: "auto", effort: null, tools: ["read", "edit"], pathPermissions: ["**"],
    useProjectMemory: true, outputKind: "edit", timeoutMs: 30 * 60_000, maxAttempts: 2, enabled: true, builtIn: false,
  };
}

/** An id from a name: lower case, a-z, 0-9 and dashes. Thai and other letters drop out. */
export function slug(name: string): string {
  return name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

function Row({ label, hint, children, wide = false }: { label: string; hint?: string; children: (id: string) => ReactNode; wide?: boolean }) {
  const id = useId();
  return (
    <div className={wide ? "form-row wide" : "form-row"}>
      <label htmlFor={id}>{label}</label>
      {children(id)}
      {hint && <p className="hint">{hint}</p>}
    </div>
  );
}

interface Props {
  initial: AgentDefinition;
  create: boolean;
  /** The Orchestrator: only its icon, CLI, model, time limit and instructions can change, and it cannot be deleted. */
  orchestrator?: boolean;
  onSave: (agent: AgentDefinition) => Promise<boolean>;
  onDelete: ((agent: AgentDefinition) => Promise<void>) | undefined;
  onClose: () => void;
}

export function AgentEditor({ initial, create, orchestrator = false, onSave, onDelete, onClose }: Props) {
  const [draft, setDraft] = useState<AgentDefinition>(initial);
  const [paths, setPaths] = useState(initial.pathPermissions.join("\n"));
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const [saving, setSaving] = useState(false);
  const [askDelete, setAskDelete] = useState(false);
  const [idEdited, setIdEdited] = useState(false);
  const nameId = useId();
  const lead = useStore((state) => state.orchestrator);
  const follows = !orchestrator && draft.followOrchestrator;
  const update = (patch: Partial<AgentDefinition>) => setDraft((current) => ({ ...current, ...patch }));

  const loadModels = async () => {
    setLoadingModels(true);
    const found = await attempt(() => api.providerModels(draft.providerId));
    setLoadingModels(false);
    if (found) setModels(found);
  };

  // The list of models follows the CLI: it loads when the editor opens and when the CLI changes.
  useEffect(() => {
    let current = true;
    setLoadingModels(true);
    void attempt(() => api.providerModels(draft.providerId)).then((found) => {
      if (!current) return;
      setLoadingModels(false);
      setModels(found ?? []);
    });
    return () => { current = false; };
  }, [draft.providerId]);

  const submit = async () => {
    setSaving(true);
    const pathPermissions = paths.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    await onSave({ ...draft, pathPermissions });
    setSaving(false);
  };

  const toggleTool = (tool: string, on: boolean) =>
    update({ tools: on ? [...draft.tools.filter((item) => item !== tool), tool] : draft.tools.filter((item) => item !== tool) });

  const title = orchestrator ? t("tree.orchestrator") : create ? t("agents.newTitle") : draft.name || initial.name;

  return (
    <aside className="editor" aria-labelledby="editor-title">
      <header className="editor-head">
        <h2 id="editor-title">{title}</h2>
        <button type="button" className="icon-button" onClick={onClose} aria-label={t("common.close")}><X size={16} aria-hidden="true" /></button>
      </header>
      <form className="editor-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <div className="form-row wide">
          <label htmlFor={nameId}>{t("field.name")}</label>
          <div className="identity-row">
            <IconPicker value={draft.icon || "bot"} label={t("agents.pickIcon")} onChange={(icon) => update({ icon })} />
            <input id={nameId} required maxLength={80} readOnly={orchestrator} value={draft.name} onChange={(event) => update(create && !idEdited ? { name: event.target.value, id: slug(event.target.value), specialty: draft.specialty === slug(draft.name) || draft.specialty === "" ? slug(event.target.value) : draft.specialty } : { name: event.target.value })} />
          </div>
        </div>
        {create && (
          <Row label={t("field.id")} hint={t("field.idHint")} wide>
            {(id) => <input id={id} required pattern="[a-z0-9-]{1,64}" value={draft.id} onChange={(event) => { setIdEdited(true); update({ id: event.target.value }); }} />}
          </Row>
        )}
        {!orchestrator && (
          <div className="form-row wide enabled-row">
            <div className="enabled-text">
              <strong>{t("field.enabled")}</strong>
              <p className="hint">{t("field.enabledHint")}</p>
            </div>
            <Switch checked={draft.enabled} label={t("field.enabled")} onChange={(enabled) => update({ enabled })} />
          </div>
        )}
        <Row label={t("field.cli")} wide={follows} {...(follows && lead ? { hint: t("agents.followHint", { cli: providerName(lead.providerId), model: modelLabel(lead.modelId) }) } : {})}>
          {(id) => (
            <Select
              id={id}
              value={follows ? "orchestrator" : draft.providerId}
              onChange={(event) => {
                if (event.target.value === "orchestrator") return update({ followOrchestrator: true });
                const providerId = event.target.value as ProviderId;
                if (providerId === draft.providerId) return update({ followOrchestrator: false });
                setModels(null);
                update({ followOrchestrator: false, providerId, modelId: "auto" });
              }}
            >
              {!orchestrator && <option value="orchestrator">{t("agents.follow")}</option>}
              {PROVIDERS.map((provider) => <option key={provider} value={provider}>{providerName(provider)}</option>)}
            </Select>
          )}
        </Row>
        {!follows && <Row label={t("field.model")}>
          {(id) => (
            <div className="input-with-button">
              <Select id={id} value={draft.modelId} onChange={(event) => update({ modelId: event.target.value })}>
                <option value="auto">{t("model.auto")}</option>
                {models?.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
                {draft.modelId !== "auto" && !models?.some((model) => model.id === draft.modelId) && <option value={draft.modelId}>{draft.modelId}</option>}
              </Select>
              <button type="button" className="icon-button" onClick={() => void loadModels()} disabled={loadingModels} title={t("field.loadModels")} aria-label={t("field.loadModels")}>
                <RefreshCw size={15} aria-hidden="true" data-spin={loadingModels || undefined} />
              </button>
            </div>
          )}
        </Row>}
        {!orchestrator && (
          <>
        <Row label={t("field.specialty")} hint={t("field.specialtyHint")} wide>
          {(id) => (
            <Suggest id={id} title={t("field.specialty")} required maxLength={64} value={draft.specialty} suggestions={ROLES.map((key) => ({ value: key, label: roleLabel(key) }))} onChange={(specialty) => update({ specialty })} />
          )}
        </Row>
        <Row label={t("field.skill")} hint={t("field.skillHint")} wide>
          {(id) => <textarea id={id} required rows={3} maxLength={500} value={draft.description || draft.goal} onChange={(event) => update({ description: event.target.value, goal: event.target.value })} />}
        </Row>
        <Row label={t("field.output")} hint={t(`output.${draft.outputKind}.about`)} wide>
          {(id) => (
            <Select id={id} value={draft.outputKind} onChange={(event) => update({ outputKind: event.target.value as OutputKind })}>
              {OUTPUTS.map((output) => <option key={output} value={output}>{t(`output.${output}`)}</option>)}
            </Select>
          )}
        </Row>
        <fieldset className="form-row wide">
          <legend>{t("field.tools")}</legend>
          <div className="check-row">
            {TOOLS.map((tool) => (
              <label key={tool} className="check">
                <input type="checkbox" checked={draft.tools.includes(tool)} onChange={(event) => toggleTool(tool, event.target.checked)} />
                {t(`tool.${tool}`)}
              </label>
            ))}
          </div>
          <p className="hint">{t("field.toolsHint")}</p>
        </fieldset>
        <Row label={t("field.paths")} hint={t("field.pathsHint")} wide>
          {(id) => <textarea id={id} className="mono" rows={3} value={paths} onChange={(event) => setPaths(event.target.value)} />}
        </Row>
          </>
        )}
        <Row label={t("field.timeout")}>
          {(id) => (
            <input id={id} type="number" min={1} max={240} required value={Math.round(draft.timeoutMs / 60_000)} onChange={(event) => update({ timeoutMs: Math.max(1, Number(event.target.value)) * 60_000 })} />
          )}
        </Row>
        {!orchestrator && (
          <Row label={t("field.attempts")}>
            {(id) => <input id={id} type="number" min={1} max={10} required value={draft.maxAttempts} onChange={(event) => update({ maxAttempts: Number(event.target.value) })} />}
          </Row>
        )}
        <Row label={t("field.prompt")} hint={t("field.promptHint")} wide>
          {(id) => <textarea id={id} rows={5} maxLength={20_000} value={draft.systemPrompt} onChange={(event) => update({ systemPrompt: event.target.value })} />}
        </Row>
        <div className="editor-actions">
          {onDelete && (
            <button type="button" className="button-danger-quiet" onClick={() => setAskDelete(true)}><Trash2 size={15} aria-hidden="true" />{t("agents.delete")}</button>
          )}
          <span className="spacer" />
          <button type="button" onClick={onClose}>{t("common.cancel")}</button>
          <button type="submit" className="button-primary" disabled={saving}><Save size={15} aria-hidden="true" />{saving ? t("common.saving") : t("common.save")}</button>
        </div>
      </form>
      {onDelete && (
        <Confirm
          open={askDelete}
          title={t("agents.deleteTitle", { name: initial.name })}
          confirmLabel={t("agents.delete")}
          danger
          onConfirm={() => { setAskDelete(false); void onDelete(initial); }}
          onCancel={() => setAskDelete(false)}
        >
          <p>{initial.builtIn ? t("agents.deleteBuiltInBody") : t("agents.deleteBody")}</p>
        </Confirm>
      )}
    </aside>
  );
}
