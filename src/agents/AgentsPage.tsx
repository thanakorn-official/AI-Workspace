/** The Agents page: every agent as a card, like a member of staff, and an editor for each. */
import { FileUp, Pencil, Plus, Power, PowerOff, RotateCcw, Search, Trash2, UserPlus, X } from "lucide-react";
import { useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { Team } from "../bindings/Team";
import type { OutputKind } from "../bindings/OutputKind";
import type { ProviderId } from "../bindings/ProviderId";
import { api } from "../api";
import { t } from "../i18n";
import { attempt, notify, setAgents, setOrchestrator, setTeams, useStore } from "../state/store";
import { Confirm, ProviderIcon, modelLabel, providerName } from "../ui/common";
import { NamedIcon } from "../ui/icons";
import { roleLabel } from "./roles";
import { AgentEditor, blankAgent } from "./AgentEditor";
import { useDragPick } from "../ui/useDragPick";
import { BulkEditor } from "./BulkEditor";
import { following } from "./bulk";
import { TeamsView } from "../teams/TeamsPage";
import { WorkflowsView } from "./WorkflowsView";
import { Select } from "../ui/Select";

type Editing = { agent: AgentDefinition; create: boolean; orchestrator: boolean } | null;
type Sort = "name" | "name-desc" | "role" | "cli" | "status";
type Group = "none" | "team" | "cli" | "mode" | "status";
const PROVIDERS: ProviderId[] = ["claude_code", "codex_cli", "antigravity"];
const MODES: OutputKind[] = ["edit", "review", "report"];

function AgentCard({ agent: own, team, selected, picked, orchestrator = false, onOpen }: { agent: AgentDefinition; team: string; selected: boolean; picked: boolean; orchestrator?: boolean; onOpen: (event: ReactMouseEvent) => void }) {
  const agent = following(own, useStore((state) => state.orchestrator));
  return (
    <li className="agent-card" data-agent={orchestrator ? undefined : agent.id} data-orchestrator={orchestrator || undefined} data-picked={picked || undefined} data-selected={selected || undefined} data-disabled={!agent.enabled || undefined}>
      <button type="button" className="agent-card-main" aria-pressed={picked || selected} onClick={onOpen}>
        <span className="agent-avatar">{agent.icon ? <NamedIcon name={agent.icon} size={16} /> : <ProviderIcon provider={agent.providerId} size={16} />}</span>
        <span className="agent-card-text">
          <span className="agent-name">{agent.name}</span>
          <span className="agent-role">{orchestrator ? t("agents.orchestratorRole") : roleLabel(agent.specialty)}</span>
        </span>
        <span className="agent-col agent-col-team">{team}</span>
        <span className="agent-col agent-col-cli inline-icon"><ProviderIcon provider={agent.providerId} /><span className="agent-model" title={`${providerName(agent.providerId)} · ${modelLabel(agent.modelId)}`}>{own.followOrchestrator && !orchestrator ? t("agents.follow") : agent.modelId === "auto" ? `${providerName(agent.providerId)} · ${modelLabel(agent.modelId)}` : modelLabel(agent.modelId)}</span></span>
        <span className="agent-col agent-col-mode">{orchestrator ? "—" : t(`output.${agent.outputKind}`)}</span>
      </button>
    </li>
  );
}

function ListHead() {
  return (
    <div className="agent-list-head" aria-hidden="true">
      <span>{t("agents.colName")}</span>
      <span>{t("agents.filterTeam")}</span>
      <span className="agent-col-cli">{t("agents.filterCli")}</span>
      <span className="agent-col-mode">{t("field.output")}</span>
    </div>
  );
}

export function AgentsPage() {
  const tab = useStore((state) => state.agentsTab);
  if (tab === "workflows") {
    return (
      <div className="page workflows-page">
        <WorkflowsView />
      </div>
    );
  }
  if (tab === "teams") return <TeamsView />;
  return <StaffView />;
}

function StaffView() {
  const agents = useStore((state) => state.agents);
  const orchestrator = useStore((state) => state.orchestrator);
  const [query, setQuery] = useState("");
  const [fTeam, setFTeam] = useState("all");
  const [fCli, setFCli] = useState("all");
  const [fStatus, setFStatus] = useState("all");
  const [fMode, setFMode] = useState("all");
  const [sort, setSort] = useState<Sort>("name");
  const [group, setGroup] = useState<Group>("none");
  const [editing, setEditing] = useState<Editing>(null);
  const [askReset, setAskReset] = useState(false);
  const [askImport, setAskImport] = useState(false);
  const teams = useStore((state) => state.teams);
  // The agents picked for a bulk action: by dragging a box over the cards, or Ctrl/Shift + click.
  const ids = useMemo(() => agents.map((agent) => agent.id), [agents]);
  const { zone, picked, setPicked, box, dragged, startDrag, keepTextUnselected, handledClick } = useDragPick(ids, "data-agent");
  const [askDeleteMany, setAskDeleteMany] = useState(false);
  const [bulk, setBulk] = useState(false);
  const [working, setWorking] = useState(false);
  const chosen = agents.filter((agent) => picked.has(agent.id));

  // Picking several while an editor is open turns the panel into the one for many; letting go of all closes it.
  useEffect(() => {
    if (chosen.length >= 2 && editing && !editing.create) {
      setEditing(null);
      setBulk(true);
    } else if (chosen.length === 0 && bulk) {
      setBulk(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chosen.length]);

  const cliOf = (agent: AgentDefinition) => following(agent, orchestrator).providerId;
  // The team an agent shows under: one the user made before the built-in one.
  const teamOf = (agent: AgentDefinition) => {
    const holds = (team: Team) => team.levels.some((level) => level.agentIds.includes(agent.id));
    return teams.find((team) => !team.builtIn && holds(team)) ?? teams.find(holds) ?? null;
  };
  const shown = useMemo(() => {
    const text = query.trim().toLowerCase();
    const list = agents.filter((agent) => {
      if (text && !`${agent.name} ${roleLabel(agent.specialty)} ${agent.specialty} ${agent.description}`.toLowerCase().includes(text)) return false;
      if (fCli === "orchestrator" && !agent.followOrchestrator) return false;
      if (fCli !== "all" && fCli !== "orchestrator" && cliOf(agent) !== fCli) return false;
      if (fMode !== "all" && agent.outputKind !== fMode) return false;
      if (fStatus !== "all" && agent.enabled !== (fStatus === "on")) return false;
      if (fTeam === "none") return !teams.some((team) => team.levels.some((level) => level.agentIds.includes(agent.id)));
      if (fTeam !== "all") return teams.find((team) => team.id === fTeam)?.levels.some((level) => level.agentIds.includes(agent.id)) ?? false;
      return true;
    });
    const by: Record<Sort, (a: AgentDefinition, b: AgentDefinition) => number> = {
      name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }),
      "name-desc": (a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }),
      role: (a, b) => roleLabel(a.specialty).localeCompare(roleLabel(b.specialty)) || a.name.localeCompare(b.name, undefined, { numeric: true }),
      cli: (a, b) => providerName(cliOf(a)).localeCompare(providerName(cliOf(b))) || a.name.localeCompare(b.name, undefined, { numeric: true }),
      status: (a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name, undefined, { numeric: true }),
    };
    return list.sort(by[sort]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agents, orchestrator, teams, query, fCli, fMode, fStatus, fTeam, sort]);
  const sections = useMemo(() => {
    if (group === "none") return [{ key: "all", label: "", agents: shown }];
    const key = (agent: AgentDefinition): { key: string; label: string; order: number } => {
      if (group === "cli") return { key: cliOf(agent), label: providerName(cliOf(agent)), order: PROVIDERS.indexOf(cliOf(agent)) };
      if (group === "mode") return { key: agent.outputKind, label: t(`output.${agent.outputKind}`), order: MODES.indexOf(agent.outputKind) };
      if (group === "status") return { key: agent.enabled ? "on" : "off", label: agent.enabled ? t("agents.statusOn") : t("agents.statusOff"), order: agent.enabled ? 0 : 1 };
      const team = teamOf(agent);
      return { key: team?.id ?? "none", label: team?.name ?? t("agents.noTeam"), order: team ? teams.indexOf(team) : 999 };
    };
    const found = new Map<string, { key: string; label: string; order: number; agents: AgentDefinition[] }>();
    for (const agent of shown) {
      const at = key(agent);
      const entry = found.get(at.key) ?? { ...at, agents: [] };
      entry.agents.push(agent);
      found.set(at.key, entry);
    }
    return [...found.values()].sort((a, b) => a.order - b.order);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, group, teams]);
  const showOrchestrator = orchestrator !== null && (query.trim() === "" || "orchestrator".includes(query.trim().toLowerCase()));

  const openCard = (agent: AgentDefinition) => (event: ReactMouseEvent) => {
    if (handledClick(agent.id, event)) return;
    setBulk(false);
    setEditing({ agent, create: false, orchestrator: false });
  };

  const setEnabledMany = async (enabled: boolean) => {
    setWorking(true);
    let list: AgentDefinition[] | undefined;
    for (const agent of chosen) {
      list = await attempt(() => api.saveAgent({ ...agent, enabled }, false));
      if (!list) break;
    }
    setWorking(false);
    if (list) setAgents(list);
  };

  const deleteMany = async () => {
    setAskDeleteMany(false);
    setWorking(true);
    let list: AgentDefinition[] | undefined;
    for (const agent of chosen) {
      list = await attempt(() => api.deleteAgent(agent.id));
      if (!list) break;
    }
    setWorking(false);
    if (list) {
      setAgents(list);
      notify("info", t("agents.deletedMany", { count: chosen.length }));
    }
    setPicked(new Set());
    setEditing(null);
  };

  const addToTeam = async (teamId: string) => {
    const team = teams.find((item) => item.id === teamId);
    if (!team) return;
    const fresh = chosen.map((agent) => agent.id).filter((id) => !team.levels.some((level) => level.agentIds.includes(id)));
    const levels = team.levels.length > 0 ? team.levels.map((level) => ({ ...level })) : [{ name: t("team.defaultLevel", { number: 1 }), agentIds: [] }];
    levels[levels.length - 1]!.agentIds = [...levels[levels.length - 1]!.agentIds, ...fresh];
    const list = await attempt(() => api.saveTeam({ ...team, levels }));
    if (!list) return;
    setTeams(list);
    notify("info", t("agents.addedToTeam", { count: fresh.length, name: team.name }));
  };

  const save = async (agent: AgentDefinition) => {
    if (!editing) return false;
    if (editing.orchestrator) {
      const saved = await attempt(() => api.saveOrchestrator(agent));
      if (!saved) return false;
      setOrchestrator(saved);
      setEditing({ agent: saved, create: false, orchestrator: true });
      notify("info", t("agents.saved", { name: saved.name }));
      return true;
    }
    const saved = await attempt(() => api.saveAgent(agent, editing.create));
    if (!saved) return false;
    setAgents(saved);
    setEditing({ agent, create: false, orchestrator: false });
    notify("info", t("agents.saved", { name: agent.name }));
    return true;
  };

  const remove = async (agent: AgentDefinition) => {
    const saved = await attempt(() => api.deleteAgent(agent.id));
    if (!saved) return;
    setAgents(saved);
    setEditing(null);
    notify("info", t("agents.deleted", { name: agent.name }));
  };

  const importCsv = async () => {
    setAskImport(false);
    const pack = await attempt(() => api.importAgents());
    if (!pack) return;
    setAgents(pack.agents);
    setTeams(pack.teams);
    setEditing(null);
    notify("info", t("agents.importDone", { agents: pack.agents.length, teams: pack.teams.filter((team) => !team.builtIn).length }));
  };

  const reset = async () => {
    setAskReset(false);
    const saved = await attempt(() => api.resetAgents());
    if (saved) {
      setAgents(saved);
      setEditing(null);
      notify("info", t("agents.resetDone"));
    }
  };

  return (
    <div className="page agents-page" data-editing={editing !== null || (bulk && chosen.length > 0) || undefined}>
      <div className="page-main" data-dragging={box !== null || undefined}>
        <header className="page-head">
          <div>
            <h1>{t("agents.title")}</h1>
            <p className="hint">{t("agents.intro")}</p>
          </div>
          <div className="page-actions">
            <button type="button" onClick={() => setAskImport(true)}><FileUp size={15} aria-hidden="true" />{t("agents.import")}</button>
            <button type="button" onClick={() => setAskReset(true)}><RotateCcw size={15} aria-hidden="true" />{t("agents.reset")}</button>
            <button type="button" className="button-primary" onClick={() => setEditing({ agent: blankAgent(), create: true, orchestrator: false })}>
              <Plus size={15} aria-hidden="true" />{t("agents.new")}
            </button>
          </div>
        </header>

        {chosen.length > 0 && (
          <div className="bulk-bar" role="toolbar" aria-label={t("agents.bulk")}>
            <strong>{t("agents.picked", { count: chosen.length })}</strong>
            <button type="button" className="button-primary" disabled={working} onClick={() => { setEditing(null); setBulk(true); }}><Pencil size={15} aria-hidden="true" />{t("bulk.open", { count: chosen.length })}</button>
            <button type="button" disabled={working} onClick={() => void setEnabledMany(true)}><Power size={15} aria-hidden="true" />{t("agents.turnOn")}</button>
            <button type="button" disabled={working} onClick={() => void setEnabledMany(false)}><PowerOff size={15} aria-hidden="true" />{t("agents.turnOff")}</button>
            <label className="bulk-team">
              <UserPlus size={15} aria-hidden="true" />
              <Select aria-label={t("agents.addToTeam")} value="" disabled={working} onChange={(event) => event.target.value && void addToTeam(event.target.value)}>
                <option value="">{t("agents.addToTeam")}</option>
                {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
              </Select>
            </label>
            <button type="button" className="button-danger" disabled={working} onClick={() => setAskDeleteMany(true)}><Trash2 size={15} aria-hidden="true" />{t("agents.delete")}</button>
            <span className="spacer" />
            <button type="button" onClick={() => setPicked(new Set())}><X size={15} aria-hidden="true" />{t("agents.clearPicked")}</button>
          </div>
        )}
        <div className="agent-toolbar" role="search">
          <div className="toolbar-row">
            <label className="search-box">
              <Search size={15} aria-hidden="true" />
              <input type="search" aria-label={t("agents.search")} placeholder={t("agents.search")} value={query} onChange={(event) => setQuery(event.target.value)} />
            </label>
            <div className="segmented" role="group" aria-label={t("agents.filterStatus")}>
              {([["all", t("agents.any")], ["on", t("agents.statusOn")], ["off", t("agents.statusOff")]] as const).map(([value, label]) => (
                <button key={value} type="button" data-status={value} aria-pressed={fStatus === value} onClick={() => setFStatus(fStatus === value ? "all" : value)}>{label}</button>
              ))}
            </div>
            <span className="spacer" />
            <label className="pill-select">
              <span>{t("agents.sortBy")}</span>
              <Select resettable value={sort} onChange={(event) => setSort(event.target.value as Sort)}>
                <option value="name">{t("agents.sortName")}</option>
                <option value="name-desc">{t("agents.sortNameDesc")}</option>
                <option value="role">{t("agents.sortRole")}</option>
                <option value="cli">{t("agents.sortCli")}</option>
                <option value="status">{t("agents.sortStatus")}</option>
              </Select>
            </label>
            <label className="pill-select">
              <span>{t("agents.groupBy")}</span>
              <Select resettable value={group} onChange={(event) => setGroup(event.target.value as Group)}>
                <option value="none">{t("agents.groupNone")}</option>
                <option value="team">{t("agents.filterTeam")}</option>
                <option value="cli">{t("agents.filterCli")}</option>
                <option value="mode">{t("field.output")}</option>
                <option value="status">{t("agents.filterStatus")}</option>
              </Select>
            </label>
          </div>
          <div className="toolbar-row">
            <label className="pill-select" data-active={fTeam !== "all" || undefined}>
              <span>{t("agents.filterTeam")}</span>
              <Select resettable value={fTeam} onChange={(event) => setFTeam(event.target.value)}>
                <option value="all">{t("agents.any")}</option>
                {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
                <option value="none">{t("agents.noTeam")}</option>
              </Select>
            </label>
            <label className="pill-select" data-active={fCli !== "all" || undefined}>
              <span>{t("agents.filterCli")}</span>
              <Select resettable value={fCli} onChange={(event) => setFCli(event.target.value)}>
                <option value="all">{t("agents.any")}</option>
                {PROVIDERS.map((id) => <option key={id} value={id}>{providerName(id)}</option>)}
                <option value="orchestrator">{t("agents.follow")}</option>
              </Select>
            </label>
            <label className="pill-select" data-active={fMode !== "all" || undefined}>
              <span>{t("field.output")}</span>
              <Select resettable value={fMode} onChange={(event) => setFMode(event.target.value)}>
                <option value="all">{t("agents.any")}</option>
                {MODES.map((mode) => <option key={mode} value={mode}>{t(`output.${mode}`)}</option>)}
              </Select>
            </label>
            <span className="spacer" />
            <span className="toolbar-count">{t("agents.count", { shown: shown.length, total: agents.length })}</span>
          </div>
        </div>
        <p className="hint">{t("agents.dragHint")}</p>
        <div className="agent-zone" ref={zone} onPointerDown={startDrag} onMouseDown={keepTextUnselected}>
          <ListHead />
          {showOrchestrator && orchestrator && (
            <ul className="agent-cards agent-cards-top">
              <AgentCard
                agent={orchestrator}
                team="—"
                orchestrator
                selected={editing?.orchestrator === true}
                picked={false}
                onOpen={() => { if (!dragged.current) setEditing({ agent: orchestrator, create: false, orchestrator: true }); }}
              />
            </ul>
          )}
          {sections.map((section) => (
            <section key={section.key} className="agent-group" aria-label={section.label || undefined}>
              {section.label && <h2 className="agent-group-title">{section.label}<span className="count">{section.agents.length}</span></h2>}
              <ul className="agent-cards">
                {section.agents.map((agent) => (
                  <AgentCard
                    key={agent.id}
                    agent={agent}
                    team={teamOf(agent)?.name ?? t("agents.noTeam")}
                    selected={editing?.agent.id === agent.id && !editing.create && !editing.orchestrator}
                    picked={picked.has(agent.id)}
                    onOpen={openCard(agent)}
                  />
                ))}
              </ul>
            </section>
          ))}
          {shown.length === 0 && <p className="hint">{t("agents.noMatch")}</p>}
        </div>
        {box && <div className="marquee" style={box} aria-hidden="true" />}
      </div>

      {bulk && chosen.length > 0 && !editing && (
        <BulkEditor
          agents={chosen}
          onClose={() => setBulk(false)}
          onSaved={(list, failed) => {
            if (list.length > 0) setAgents(list);
            setBulk(false);
            notify(failed > 0 ? "error" : "info", failed > 0 ? t("bulk.someFailed", { count: failed }) : t("bulk.saved", { count: chosen.length }));
          }}
        />
      )}
      {editing && (
        <AgentEditor
          key={`${editing.orchestrator ? "orchestrator" : editing.agent.id}:${editing.create}`}
          initial={editing.agent}
          create={editing.create}
          orchestrator={editing.orchestrator}
          onSave={save}
          onDelete={editing.create || editing.orchestrator ? undefined : remove}
          onClose={() => setEditing(null)}
        />
      )}

      <Confirm open={askDeleteMany} title={t("agents.deleteManyTitle", { count: chosen.length })} confirmLabel={t("agents.delete")} danger onConfirm={() => void deleteMany()} onCancel={() => setAskDeleteMany(false)}>
        <p>{t("agents.deleteManyBody")}</p>
      </Confirm>
      <Confirm open={askImport} title={t("agents.importTitle")} confirmLabel={t("agents.importConfirm")} danger onConfirm={() => void importCsv()} onCancel={() => setAskImport(false)}>
        <p>{t("agents.importBody")}</p>
      </Confirm>
      <Confirm open={askReset} title={t("agents.resetTitle")} confirmLabel={t("agents.resetConfirm")} danger onConfirm={() => void reset()} onCancel={() => setAskReset(false)}>
        <p>{t("agents.resetBody")}</p>
      </Confirm>
    </div>
  );
}
