/** One team, beside the list: what it is for, and its levels with the agents on each. */
import { Badge, Button, Check, Field, Form, Hint, IconButton, Popover, SearchField, Side, Switch, TextArea } from "@noah/ui";
import { ArrowDown, ArrowUp, Plus, Trash2, UserPlus, X } from "@noah/ui/signs";
import { useId, useState } from "react";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { Team } from "../bindings/Team";
import type { TeamLevel } from "../bindings/TeamLevel";
import { t } from "../i18n";
import { deleteTeam, leave, notify, saveTeam, setUnsaved, useStore } from "../state/store";
import { Confirm } from "../ui/common";
import { IconPicker } from "../ui/IconPicker";
import { NamedIcon } from "../ui/icons";
import { useUnsaved } from "../ui/useUnsaved";
import { teamAgentIds } from "../workspace/tree-model";
import { freeId } from "./ids";
import { roleLabel } from "./roles";

const freshLevel = (number: number): TeamLevel => ({ name: t("team.defaultLevel", { number }), agentIds: [] });

export function blankTeam(): Team {
  return { id: "", name: "", description: "", icon: "users", enabled: true, levels: [freshLevel(1)], builtIn: false };
}

/** Ticks agents onto a level. An agent is on one level only, so those on the others are not offered. */
function AddAgents({ agents, level, onChange }: { agents: readonly AgentDefinition[]; level: TeamLevel; onChange: (ids: string[]) => void }) {
  const [query, setQuery] = useState("");
  const text = query.trim().toLowerCase();
  const found = agents.filter((agent) => text === "" || `${agent.name} ${roleLabel(agent.specialty)} ${agent.specialty}`.toLowerCase().includes(text));
  return (
    <Popover small icon={UserPlus} name={t("team.addAgent")} disabled={agents.length === 0} title={agents.length === 0 ? t("team.allUsed") : undefined}>
      <div className="add-agents">
        <SearchField label={t("agents.search")} value={query} onChange={setQuery} />
        <div className="picks">
          {found.map((agent) => {
            const on = level.agentIds.includes(agent.id);
            return <Check key={agent.id} name={agent.id} checked={on} onChange={() => onChange(on ? level.agentIds.filter((id) => id !== agent.id) : [...level.agentIds, agent.id])}>{agent.name}<small>{roleLabel(agent.specialty)}</small></Check>;
          })}
          {found.length === 0 && <Hint>{t("agents.noMatch")}</Hint>}
        </div>
      </div>
    </Popover>
  );
}

/** The user names the levels, puts them in order, and puts agents on them. */
function Levels({ levels, onChange }: { levels: readonly TeamLevel[]; onChange: (levels: TeamLevel[]) => void }) {
  const agents = useStore((state) => state.agents);
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const change = (at: number, patch: Partial<TeamLevel>) => onChange(levels.map((level, index) => (index === at ? { ...level, ...patch } : level)));
  const move = (from: number, by: number) => {
    const next = [...levels];
    next.splice(from + by, 0, ...next.splice(from, 1));
    onChange(next);
  };
  return (
    <div className="levels">
      {levels.map((level, at) => {
        const elsewhere = new Set(levels.flatMap((other) => (other === level ? [] : other.agentIds)));
        return (
          <fieldset key={at} className="level">
            <legend className="ui-hidden">{level.name}</legend>
            <Field name={`level-${at}`} label={t("team.levelName")} needed={t("team.levelNeeded")} maxLength={60} value={level.name} onChange={(event) => change(at, { name: event.target.value })}
              end={levels.length > 1 && <span className="ui-actions">
                <IconButton small kind="quiet" icon={ArrowUp} name={t("team.levelUp")} disabled={at === 0} onClick={() => move(at, -1)} />
                <IconButton small kind="quiet" icon={ArrowDown} name={t("team.levelDown")} disabled={at === levels.length - 1} onClick={() => move(at, 1)} />
                <IconButton small kind="quiet" tone="danger" icon={Trash2} name={t("team.removeLevel")} onClick={() => onChange(levels.filter((_, index) => index !== at))} />
              </span>} />
            <ul className="members">
              {level.agentIds.map((id) => {
                const agent = byId.get(id);
                return (
                  <li key={id}>
                    <NamedIcon name={agent?.icon || "bot"} size={17} />
                    <span>{agent?.name ?? id}<small>{agent ? roleLabel(agent.specialty) : t("team.agentGone")}</small></span>
                    <IconButton small kind="quiet" icon={X} name={t("team.removeAgent", { name: agent?.name ?? id })} onClick={() => change(at, { agentIds: level.agentIds.filter((one) => one !== id) })} />
                  </li>
                );
              })}
            </ul>
            <AddAgents agents={agents.filter(({ id }) => !elsewhere.has(id))} level={level} onChange={(agentIds) => change(at, { agentIds })} />
          </fieldset>
        );
      })}
      <Button icon={Plus} onClick={() => onChange([...levels, freshLevel(levels.length + 1)])}>{t("team.addLevel")}</Button>
    </div>
  );
}

export function TeamEditor({ initial, onClose }: { initial: Team; onClose: () => void }) {
  const teams = useStore((state) => state.teams);
  const agents = useStore((state) => state.agents);
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const form = useId();
  const isNew = initial.id === "";
  const change = (patch: Partial<Team>) => setDraft((now) => ({ ...now, ...patch }));
  useUnsaved(!saving && JSON.stringify(draft) !== JSON.stringify(initial));
  const count = teamAgentIds(draft).filter((id) => agents.some((agent) => agent.id === id)).length;

  const save = async () => {
    setSaving(true);
    const saved = await saveTeam(isNew ? { ...draft, id: freeId(draft.name, "team", teams.map(({ id }) => id)) } : draft);
    setSaving(false);
    if (!saved) return;
    setUnsaved(false);
    onClose();
    notify("info", t("team.saved", { name: draft.name }));
  };
  const remove = async () => {
    setDeleting(false);
    if (!(await deleteTeam(initial.id))) return;
    setUnsaved(false);
    onClose();
    notify("info", t("team.deleted", { name: initial.name }));
  };

  return (
    <Side room of={initial.id || "new"} title={isNew ? t("team.new") : initial.name} close={{ name: t("common.close"), run: () => leave(onClose) }}
      foot={<>
        {!isNew && !initial.builtIn && <Button id="delete-team" kind="quiet" tone="danger" icon={Trash2} onClick={() => setDeleting(true)}>{t("team.delete")}</Button>}
        <Button id="save-team" type="submit" form={form} kind="primary" disabled={saving}>{saving ? t("common.saving") : t("common.save")}</Button>
      </>}>
      <Form id={form} onSend={() => void save()}>
        <div className="named">
          <IconPicker value={draft.icon} label={t("team.pickIcon")} onChange={(icon) => change({ icon })} />
          <Field name="name" label={t("team.name")} needed={t("team.nameNeeded")} maxLength={80} readOnly={draft.builtIn} autoFocus={isNew} value={draft.name} onChange={(event) => change({ name: event.target.value })} />
        </div>
        {draft.builtIn ? <Hint><Badge>{t("team.builtIn")}</Badge> {t("team.builtInAbout")}</Hint> : <Switch label={t("team.inUse")} hint={t("team.inUseHint")} on={draft.enabled} onChange={(enabled) => change({ enabled })} />}
        <TextArea name="description" label={t("team.description")} hint={t("team.descriptionAbout")} placeholder={t("team.descriptionHint")} rows={3} maxLength={500} value={draft.description} onChange={(event) => change({ description: event.target.value })} />
        <h3>{t("team.members", { count })}</h3>
        <Levels levels={draft.levels} onChange={(levels) => change({ levels })} />
      </Form>
      {deleting && <Confirm danger title={t("team.deleteTitle", { name: initial.name })} does={t("team.delete")} onConfirm={() => void remove()} onCancel={() => setDeleting(false)}>{t("team.deleteBody")}</Confirm>}
    </Side>
  );
}
