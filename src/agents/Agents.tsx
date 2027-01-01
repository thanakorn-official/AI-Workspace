/** Every agent as a member of staff: who it is, what it works with, and whether it takes work. One is changed beside the
 *  list, several at once from the bar at its foot. */
import { Button, Choice, Empty, Menu, Note, Pick, Popover, SearchField, Section, Select, Several, Switch, Tile, useMarquee } from "@noah/ui";
import { Ellipsis, FileUp, Pencil, Plus, Power, PowerOff, RotateCcw, SlidersHorizontal, Terminal, Trash2, Users, X } from "@noah/ui/signs";
import { useMemo, useState, type MouseEvent } from "react";
import type { AgentDefinition } from "../bindings/AgentDefinition";
import { t, type MessageKey } from "../i18n";
import { CLIS, closeCommandsHelp, deleteAgents, getState, importAgents, leave, notify, openView, resetAgents, saveAgents, saveTeam, useStore } from "../state/store";
import { Confirm, LeadIcon, modelLabel, ProviderLogo, providerName } from "../ui/common";
import { NamedIcon } from "../ui/icons";
import { AgentEditor, blankAgent } from "./AgentEditor";
import { following } from "./bulk";
import { BulkEditor } from "./BulkEditor";
import { EVERYONE, grouped, GROUPS, KINDS, roster, SORTS, teamOf, type Filters, type Group, type Sort } from "./roster";
import { roleLabel } from "./roles";
import { TeamPage } from "./TeamPage";

const SORT_NAME: Record<Sort, MessageKey> = { name: "agents.sortName", "name-desc": "agents.sortNameDesc", role: "agents.sortRole", cli: "agents.sortCli", status: "agents.sortStatus" };
const GROUP_NAME: Record<Group, MessageKey> = { none: "agents.groupNone", team: "agents.filterTeam", cli: "agents.filterCli", mode: "field.output", status: "agents.filterStatus" };

/** What is open beside the list: one agent, the one that leads them, or all that are chosen. */
type Open = { agent: AgentDefinition; create: boolean } | "lead" | "several" | null;
type Asking = "import" | "reset" | "delete" | null;

/** The CLI it works through, and its model where one is set. */
function Works({ agent, follows }: { agent: AgentDefinition; follows: boolean }) {
  const cli = providerName(agent.providerId);
  const model = modelLabel(agent.modelId);
  return <span className="agent-cli with-logo" title={`${cli}, ${model}`}><ProviderLogo provider={agent.providerId} /><span>{follows ? t("agents.follow") : agent.modelId === "auto" ? cli : model}</span></span>;
}

function Row({ agent: own, team, on, open, choosing, onOpen, onPick }: {
  agent: AgentDefinition; team: string; on: boolean; open: boolean; choosing: boolean; onOpen: (event: MouseEvent) => void; onPick: () => void;
}) {
  const agent = following(own, useStore((state) => state.orchestrator));
  return (
    <li data-id={own.id} data-chosen={on ? "" : undefined} data-open={open ? "" : undefined} data-off={own.enabled ? undefined : ""}>
      <button type="button" className="agent" aria-pressed={choosing ? on : undefined} aria-current={open || undefined} onClick={onOpen}>
        <Tile><NamedIcon name={own.icon || "bot"} size={20} /></Tile>
        <span className="agent-who"><b>{own.name}</b><small>{roleLabel(own.specialty)}</small></span>
        <span className="agent-team">{team}</span>
        <Works agent={agent} follows={own.followOrchestrator} />
        <span className="agent-kind">{t(`output.${own.outputKind}`)}{own.tools.includes("shell") && <span title={t("agents.runsCommands")}><Terminal size={16} aria-hidden="true" /><span className="ui-hidden">{t("agents.runsCommands")}</span></span>}</span>
      </button>
      <Pick name={t("agents.pick", { name: own.name })} on={on} onChange={onPick} />
      {/* The open one has the same switch beside the list. */}
      <span data-own-click=""><Switch bare label={t("agents.enabledFor", { name: own.name })} on={own.enabled} disabled={open} onChange={(enabled) => void saveAgents([{ ...own, enabled }])} /></span>
    </li>
  );
}

/** The filters that are rarely needed, how the list is sorted, and under which headings. */
function More({ filters, sort, group, onFilters, onSort, onGroup }: {
  filters: Filters; sort: Sort; group: Group; onFilters: (patch: Partial<Filters>) => void; onSort: (sort: Sort) => void; onGroup: (group: Group) => void;
}) {
  const count = [filters.kind, filters.status].filter((one) => one !== "").length + (sort === "name" ? 0 : 1) + (group === "none" ? 0 : 1);
  return (
    <Popover id="agents-more" icon={SlidersHorizontal} side="end" name={t("agents.filters")} face={<>{t("agents.filters")}{count > 0 && <span className="ui-count">{count}</span>}</>}>
      <div className="run-options">
        <Choice label={t("agents.filterStatus")} value={filters.status} options={[["", t("agents.any")], ["on", t("agents.statusOn")], ["off", t("agents.statusOff")]]} onPick={(status) => onFilters({ status })} />
        <Choice label={t("field.output")} value={filters.kind} options={[["", t("agents.any")], ...KINDS.map((kind) => [kind, t(`output.${kind}`)] as const)]} onPick={(kind) => onFilters({ kind })} />
        <Select name="sort" label={t("agents.sortBy")} value={sort} options={SORTS.map((one) => [one, t(SORT_NAME[one])] as const)} onPick={onSort} />
        <Select name="group" label={t("agents.groupBy")} value={group} options={GROUPS.map((one) => [one, t(GROUP_NAME[one])] as const)} onPick={onGroup} />
        <Button disabled={count === 0} onClick={() => { onFilters({ kind: "", status: "" }); onSort("name"); onGroup("none"); }}>{t("agents.resetView")}</Button>
      </div>
    </Popover>
  );
}

/** Somebody came from a task that needs an agent that may run commands. */
function CommandsHelp({ agents }: { agents: readonly AgentDefinition[] }) {
  const editors = agents.filter((agent) => agent.enabled && agent.outputKind === "edit" && !agent.tools.includes("shell"));
  const allow = async () => {
    if ((await saveAgents(editors.map((agent) => ({ ...agent, tools: [...agent.tools, "shell"] })))) > 0) return;
    closeCommandsHelp();
    notify("info", t("agents.commandsAllowed", { count: editors.length }), { name: t("agents.backToTask"), run: () => openView("workflow") });
  };
  return (
    <Note tone="accent" icon={Terminal} title={t("agents.commandsTitle")} text={t("workspace.commandsHow")} close={{ name: t("common.close"), run: closeCommandsHelp }}>
      {editors.length > 0 && <Button id="allow-commands" kind="soft" onClick={() => void allow()}>{t("agents.commandsAllow", { count: editors.length })}</Button>}
    </Note>
  );
}

export function Agents() {
  const agents = useStore((state) => state.agents);
  const lead = useStore((state) => state.orchestrator);
  const teams = useStore((state) => state.teams);
  const commandsHelp = useStore((state) => state.commandsHelp);
  const [filters, setFilters] = useState(EVERYONE);
  const [sort, setSort] = useState<Sort>("name");
  const [group, setGroup] = useState<Group>("none");
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState<Open>(null);
  // An editor starts afresh each time one is opened.
  const [opened, setOpened] = useState(0);
  const [asking, setAsking] = useState<Asking>(null);
  const [working, setWorking] = useState(false);
  const narrow = (patch: Partial<Filters>) => setFilters((now) => ({ ...now, ...patch }));
  const show = (what: Open) => leave(() => { setOpen(what); setOpened((n) => n + 1); });

  const staff = useMemo(() => ({ agents, teams, lead }), [agents, teams, lead]);
  const shown = useMemo(() => roster(staff, filters, sort), [staff, filters, sort]);
  const groups = useMemo(() => grouped(shown, staff, group), [shown, staff, group]);
  // One that was deleted is not chosen any more.
  const several = agents.filter((agent) => chosen.has(agent.id));
  const { ground, box, shown: held, click, toggle } = useMarquee({
    ids: shown.map(({ id }) => id), chosen, choose: setChosen,
    onPick: (id) => { const agent = agents.find((one) => one.id === id); if (agent) show({ agent, create: false }); },
    onGround: () => { if (!getState().unsaved) setOpen(null); },
  });
  const close = () => setOpen(null);
  const openId = open !== null && typeof open === "object" && !open.create ? open.agent.id : null;

  const all = async (work: () => Promise<unknown>) => {
    setWorking(true);
    await work();
    setWorking(false);
  };
  const remove = () => all(async () => {
    setAsking(null);
    const failed = await deleteAgents(several.map(({ id }) => id));
    setChosen(new Set());
    setOpen(null);
    if (failed === 0) notify("info", t("agents.deletedMany", { count: several.length }));
  });
  const addTo = (teamId: string) => all(async () => {
    const team = teams.find((one) => one.id === teamId);
    if (!team) return;
    const fresh = several.map(({ id }) => id).filter((id) => !team.levels.some((level) => level.agentIds.includes(id)));
    const levels = team.levels.length > 0 ? team.levels : [{ name: t("team.defaultLevel", { number: 1 }), agentIds: [] }];
    const last = levels.length - 1;
    if (await saveTeam({ ...team, levels: levels.map((level, at) => (at === last ? { ...level, agentIds: [...level.agentIds, ...fresh] } : level)) })) notify("info", t("agents.addedToTeam", { count: fresh.length, name: team.name }));
  });
  const replace = async () => {
    setAsking(null);
    const found = await importAgents();
    if (!found) return;
    setChosen(new Set());
    setOpen(null);
    notify("info", t("agents.importDone", found));
  };
  const restore = async () => {
    setAsking(null);
    if (!(await resetAgents())) return;
    setOpen(null);
    notify("info", t("agents.resetDone"));
  };

  const everyone = filters.query === "" && filters.team === "" && filters.cli === "" && filters.kind === "" && filters.status === "";
  return (
    <TeamPage lead={t("agents.intro")}
      actions={<>
        <Menu id="agents-menu" bare kind="quiet" side="end" icon={Ellipsis} name={t("agents.more")} items={[
          { key: "import", name: t("agents.import"), icon: FileUp, run: () => leave(() => setAsking("import")) },
          { key: "reset", name: t("agents.reset"), icon: RotateCcw, run: () => leave(() => setAsking("reset")) },
        ]} />
        <Button id="new-agent" kind="primary" icon={Plus} onClick={() => show({ agent: blankAgent(), create: true })}>{t("agents.new")}</Button>
      </>}
      tools={<>
        <SearchField label={t("agents.search")} value={filters.query} onChange={(query) => narrow({ query })} />
        <Select bare name="team" label={t("agents.filterTeam")} value={filters.team} options={[["", t("agents.anyTeam")], ...teams.map((team) => [team.id, team.name] as const), ["none", t("agents.noTeam")]]} onPick={(team) => narrow({ team })} />
        <Select bare name="cli" label={t("agents.filterCli")} value={filters.cli} options={[["", t("agents.anyCli")], ...CLIS.map((cli) => [cli, providerName(cli)] as const), ["orchestrator", t("agents.follow")]]} onPick={(cli) => narrow({ cli })} />
        <More filters={filters} sort={sort} group={group} onFilters={narrow} onSort={setSort} onGroup={setGroup} />
      </>}>
      {commandsHelp && <CommandsHelp agents={agents} />}
      {lead && everyone && (
        <ul className="agents" aria-label={t("tree.orchestrator")}>
          <li data-lead="" data-open={open === "lead" ? "" : undefined}>
            <button id="open-lead" type="button" className="agent" aria-current={open === "lead" || undefined} onClick={() => show("lead")}>
              <Tile><LeadIcon /></Tile>
              <span className="agent-who"><b>{t("tree.orchestrator")}</b><small>{t("agents.orchestratorRole")}</small></span>
              <Works agent={lead} follows={false} />
            </button>
          </li>
        </ul>
      )}
      <div ref={ground} className="stack">
        {!everyone && shown.length > 0 && <p className="nothing" role="status">{t("agents.count", { shown: shown.length, total: agents.length })}</p>}
        {groups.map(({ key, name, agents: members }) => {
          const list = members.length > 0 && (
            <ul key={key} className="agents" aria-label={name || t("agents.title")}>
              {members.map((agent) => (
                <Row key={agent.id} agent={agent} team={teamOf(agent, teams)?.name ?? t("agents.noTeam")} on={held.has(agent.id)} open={openId === agent.id} choosing={chosen.size > 0}
                  onOpen={(event) => click(agent.id, event)} onPick={() => toggle(agent.id)} />
              ))}
            </ul>
          );
          return name ? <Section key={key} title={name} also={String(members.length)}>{list}</Section> : list;
        })}
        {shown.length === 0 && (everyone ? <Empty title={t("agents.none")} text={t("agents.noneHint")}><Button icon={RotateCcw} onClick={() => setAsking("reset")}>{t("agents.reset")}</Button></Empty>
          : <Empty title={t("agents.noMatch")}><Button onClick={() => setFilters(EVERYONE)}>{t("agents.clearSearch")}</Button></Empty>)}
      </div>
      {box}
      {several.length > 0 && open !== "several" && (
        <Several text={t("agents.picked", { count: several.length })} close={{ name: t("agents.clearPicked"), run: () => setChosen(new Set()) }} closeIcon={X} hint={t("home.pickHint")}>
          <Button id="edit-chosen" kind="soft" icon={Pencil} disabled={working} onClick={() => show("several")}>{t("bulk.open")}</Button>
          <Button icon={Power} disabled={working} onClick={() => void all(() => saveAgents(several.map((agent) => ({ ...agent, enabled: true }))))}>{t("agents.turnOn")}</Button>
          <Button icon={PowerOff} disabled={working} onClick={() => void all(() => saveAgents(several.map((agent) => ({ ...agent, enabled: false }))))}>{t("agents.turnOff")}</Button>
          <Menu id="add-to-team" icon={Users} name={t("agents.addToTeam")} disabled={working} items={teams.map((team) => ({ key: team.id, name: team.name, run: () => void addTo(team.id) }))} />
          <Button id="delete-chosen" kind="quiet" tone="danger" icon={Trash2} disabled={working} onClick={() => setAsking("delete")}>{t("common.delete")}</Button>
        </Several>
      )}

      {open === "several" && several.length > 0 && <BulkEditor key={opened} agents={several} onClose={close} />}
      {open === "lead" && lead && <AgentEditor key={opened} initial={lead} kind="lead" onClose={close} />}
      {open !== null && typeof open === "object" && <AgentEditor key={opened} initial={open.agent} kind={open.create ? "new" : "agent"} onClose={close} />}

      {asking === "delete" && <Confirm danger title={t("agents.deleteManyTitle", { count: several.length })} does={t("common.delete")} onConfirm={() => void remove()} onCancel={() => setAsking(null)}>{t("agents.deleteManyBody")}</Confirm>}
      {asking === "import" && <Confirm danger title={t("agents.importTitle")} does={t("agents.importConfirm")} onConfirm={() => void replace()} onCancel={() => setAsking(null)}>{t("agents.importBody")}</Confirm>}
      {asking === "reset" && <Confirm danger title={t("agents.resetTitle")} does={t("agents.resetConfirm")} onConfirm={() => void restore()} onCancel={() => setAsking(null)}>{t("agents.resetBody")}</Confirm>}
    </TeamPage>
  );
}
