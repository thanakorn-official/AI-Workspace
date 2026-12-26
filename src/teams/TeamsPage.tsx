/**
 * The Teams page: agents grouped into teams. The Orchestrator gives each task to a team, and the
 * team hands it to one of its agents.
 */
import { ArrowDown, ArrowUp, Plus, Save, Trash2, X } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { Team } from "../bindings/Team";
import type { TeamLevel } from "../bindings/TeamLevel";
import { api } from "../api";
import { t } from "../i18n";
import { attempt, notify, setTeams, useStore } from "../state/store";
import { Confirm, ProviderIcon, modelLabel, providerName } from "../ui/common";
import { NamedIcon } from "../ui/icons";
import { IconPicker, Switch } from "../ui/pickers";
import { slug } from "../agents/AgentEditor";
import { following } from "../agents/bulk";
import { teamAgentIds } from "../workspace/tree-model";
import { Select } from "../ui/Select";

function blankTeam(): Team {
  return { id: `team-${Math.random().toString(36).slice(2, 8)}`, name: t("team.defaultName"), description: "", icon: "users", enabled: true, levels: [{ name: t("team.defaultLevel", { number: 1 }), agentIds: [] }], builtIn: false };
}

/** The levels of a team: the user names them, adds and removes them, and puts agents on them. */
function LevelsEditor({ agents, levels, onChange }: { agents: readonly AgentDefinition[]; levels: readonly TeamLevel[]; onChange: (levels: TeamLevel[]) => void }) {
  const orchestrator = useStore((state) => state.orchestrator);
  const byId = new Map(agents.map((agent) => [agent.id, following(agent, orchestrator)]));
  const used = new Set(levels.flatMap((level) => level.agentIds));
  const free = agents.filter((agent) => !used.has(agent.id));
  const change = (index: number, level: TeamLevel) => onChange(levels.map((item, at) => (at === index ? level : item)));
  const move = (index: number, by: number) => {
    const list = [...levels];
    const [item] = list.splice(index, 1);
    if (item) list.splice(index + by, 0, item);
    onChange(list);
  };
  return (
    <div className="team-levels">
      {levels.map((level, index) => (
        <fieldset key={index} className="team-level">
          <legend className="visually-hidden">{level.name}</legend>
          <div className="team-level-head">
            <input className="level-name" aria-label={t("team.levelName")} maxLength={60} value={level.name} onChange={(event) => change(index, { ...level, name: event.target.value })} />
            <button type="button" className="icon-button" title={t("team.levelUp")} aria-label={t("team.levelUp")} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={15} aria-hidden="true" /></button>
            <button type="button" className="icon-button" title={t("team.levelDown")} aria-label={t("team.levelDown")} disabled={index === levels.length - 1} onClick={() => move(index, 1)}><ArrowDown size={15} aria-hidden="true" /></button>
            <button type="button" className="icon-button" title={t("team.removeLevel")} aria-label={t("team.removeLevel")} onClick={() => onChange(levels.filter((_, at) => at !== index))}><Trash2 size={15} aria-hidden="true" /></button>
          </div>
          <ul className="member-cards">
            {level.agentIds.map((id) => {
              const agent = byId.get(id);
              return (
                <li key={id} className="member-card" data-missing={!agent || undefined}>
                  {agent && <ProviderIcon provider={agent.providerId} size={16} />}
                  <span className="member-text">
                    <span className="agent-name">{agent?.name ?? id}</span>
                    <span className="agent-sub">{agent ? `${agent.specialty} · ${providerName(agent.providerId)} · ${modelLabel(agent.modelId)}` : t("team.agentGone")}</span>
                  </span>
                  <button type="button" className="icon-button" title={t("team.removeAgent")} aria-label={t("team.removeAgent")} onClick={() => change(index, { ...level, agentIds: level.agentIds.filter((item) => item !== id) })}><X size={14} aria-hidden="true" /></button>
                </li>
              );
            })}
          </ul>
          {level.agentIds.length === 0 && <p className="hint">{t("team.levelEmpty")}</p>}
          <Select className="add-agent" aria-label={t("team.addAgent")} value="" disabled={free.length === 0} onChange={(event) => event.target.value && change(index, { ...level, agentIds: [...level.agentIds, event.target.value] })}>
            <option value="">{free.length === 0 ? t("team.allUsed") : t("team.addAgent")}</option>
            {free.map((agent) => <option key={agent.id} value={agent.id}>{`${agent.name} · ${agent.specialty}`}</option>)}
          </Select>
        </fieldset>
      ))}
      <button type="button" className="add-level" onClick={() => onChange([...levels, { name: t("team.defaultLevel", { number: levels.length + 1 }), agentIds: [] }])}><Plus size={15} aria-hidden="true" />{t("team.addLevel")}</button>
    </div>
  );
}

function TeamEditor({ saved, draft, agents, onDraft, onSave, onDelete }: { saved: Team | undefined; draft: Team; agents: readonly AgentDefinition[]; onDraft: (team: Team) => void; onSave: () => void; onDelete: () => void }) {
  const dirty = useMemo(() => JSON.stringify(saved) !== JSON.stringify(draft), [saved, draft]);
  const descriptionId = useId();
  const known = new Set(agents.map((agent) => agent.id));
  const count = teamAgentIds(draft).filter((id) => known.has(id)).length;
  return (
    <div className="team-editor">
      <header className="team-editor-head">
        <IconPicker value={draft.icon} onChange={(icon) => onDraft({ ...draft, icon })} />
        <input className="team-name" aria-label={t("team.name")} maxLength={80} readOnly={draft.builtIn} value={draft.name} onChange={(event) => onDraft({ ...draft, name: event.target.value })} />
        {draft.builtIn ? <span className="tag">{t("team.builtIn")}</span> : <Switch checked={draft.enabled} label={t("team.enabled", { name: draft.name })} onChange={(enabled) => onDraft({ ...draft, enabled })} />}
        <button type="button" className="button-primary" disabled={!dirty || draft.name.trim() === ""} onClick={onSave}><Save size={15} aria-hidden="true" />{t("team.save")}</button>
        {saved && !draft.builtIn && <button type="button" className="button-danger-quiet" onClick={onDelete}><Trash2 size={15} aria-hidden="true" />{t("team.delete")}</button>}
      </header>
      {dirty && <p className="hint" role="status">{t("team.unsaved")}</p>}
      <div className="team-field">
        <label htmlFor={descriptionId}>{t("team.description")}</label>
        <textarea id={descriptionId} rows={2} maxLength={500} placeholder={t("team.descriptionHint")} value={draft.description} onChange={(event) => onDraft({ ...draft, description: event.target.value })} />
        <p className="hint">{t("team.descriptionAbout")}</p>
      </div>
      <h2 className="team-members-title">{t("team.members", { count })}</h2>
      <LevelsEditor agents={agents} levels={draft.levels} onChange={(levels) => onDraft({ ...draft, levels })} />
    </div>
  );
}

export function TeamsView() {
  const agents = useStore((state) => state.agents);
  const teams = useStore((state) => state.teams);
  const [selected, setSelected] = useState<string | null>(null);
  const [draft, setDraft] = useState<Team | null>(null);
  // Changes when another team is opened, not when this one is saved.
  const [opened, setOpened] = useState(0);
  const [askDelete, setAskDelete] = useState(false);

  useEffect(() => {
    // The first team shows when the page opens.
    const first = teams[0];
    if (first && draft === null) { setSelected(first.id); setDraft(first); }
  }, [teams, draft]);

  const saved = teams.find((team) => team.id === selected);
  const open = (team: Team) => { setSelected(team.id); setDraft(team); setOpened((n) => n + 1); };
  const create = () => { const team = blankTeam(); setSelected(team.id); setDraft(team); setOpened((n) => n + 1); };

  const save = async () => {
    if (!draft) return;
    const exists = teams.some((team) => team.id === draft.id);
    // A new team gets an id from its name, kept unique.
    const base = slug(draft.name);
    const toSave = exists || base === "" || teams.some((team) => team.id === base) ? draft : { ...draft, id: base };
    const list = await attempt(() => api.saveTeam(toSave));
    if (!list) return;
    setTeams(list);
    setSelected(toSave.id);
    setDraft(list.find((team) => team.id === toSave.id) ?? toSave);
    notify("info", t("team.saved", { name: toSave.name }));
  };

  const remove = async () => {
    setAskDelete(false);
    if (!draft) return;
    const list = await attempt(() => api.deleteTeam(draft.id));
    if (!list) return;
    setTeams(list);
    setSelected(list[0]?.id ?? null);
    setDraft(list[0] ?? null);
    setOpened((n) => n + 1);
    notify("info", t("team.deleted", { name: draft.name }));
  };

  const listed = draft && !saved ? [...teams, draft] : teams;
  const countOf = (team: Team) => teamAgentIds(team).filter((id) => agents.some((agent) => agent.id === id)).length;

  return (
    <div className="page agents-page">
      <div className="page-main">
        <header className="page-head">
          <div>
            <h1>{t("nav.teams")}</h1>
            <p className="hint">{t("team.intro")}</p>
          </div>
          <div className="page-actions">
            <button type="button" className="button-primary" onClick={create}><Plus size={15} aria-hidden="true" />{t("team.new")}</button>
          </div>
        </header>
        <div className="custom-layout">
          <ul className="group-list" aria-label={t("team.listLabel")}>
            {listed.map((team) => (
              <li key={team.id} data-selected={team.id === selected || undefined} data-off={!team.enabled || undefined}>
                <button type="button" aria-pressed={team.id === selected} onClick={() => open(team)}>
                  <NamedIcon name={team.icon} size={18} />
                  <span className="group-item-text">
                    <span className="agent-name">{team.name}</span>
                    <span className="agent-sub">{t("team.count", { count: countOf(team) })}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {draft ? (
            <TeamEditor key={opened} saved={saved} draft={draft} agents={agents} onDraft={setDraft} onSave={() => void save()} onDelete={() => setAskDelete(true)} />
          ) : (
            <p className="hint">{t("team.pick")}</p>
          )}
        </div>
      </div>
      <Confirm open={askDelete} title={t("team.deleteTitle")} confirmLabel={t("team.delete")} danger onConfirm={() => void remove()} onCancel={() => setAskDelete(false)}>
        <p>{t("team.deleteBody", { name: draft?.name ?? "" })}</p>
      </Confirm>
    </div>
  );
}
