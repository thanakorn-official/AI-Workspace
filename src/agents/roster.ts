/** Which agents the page shows, in what order and under which headings. Pure, so that it is tested without a window. */
import type { AgentDefinition } from "../bindings/AgentDefinition";
import type { OutputKind } from "../bindings/OutputKind";
import type { ProviderId } from "../bindings/ProviderId";
import type { Team } from "../bindings/Team";
import { t } from "../i18n";
import { following } from "./bulk";
import { roleLabel } from "./roles";

export const KINDS: readonly OutputKind[] = ["edit", "review", "report"];
export const SORTS = ["name", "name-desc", "role", "cli", "status"] as const;
export type Sort = (typeof SORTS)[number];
export const GROUPS = ["none", "team", "cli", "mode", "status"] as const;
export type Group = (typeof GROUPS)[number];

/** Each is empty when it narrows nothing. */
export interface Filters {
  query: string;
  /** A team's id, or "none" for the agents without one. */
  team: string;
  /** "orchestrator" is for those that use whatever the Orchestrator does. */
  cli: ProviderId | "orchestrator" | "";
  kind: OutputKind | "";
  status: "on" | "off" | "";
}
export const EVERYONE: Filters = { query: "", team: "", cli: "", kind: "", status: "" };

export interface Staff { agents: readonly AgentDefinition[]; teams: readonly Team[]; lead: AgentDefinition | null }
export interface Shown { key: string; name: string; agents: AgentDefinition[] }

const isIn = (team: Team, id: string) => team.levels.some((level) => level.agentIds.includes(id));

/** The team an agent is shown with: one the user made before the one that holds them all. */
export function teamOf(agent: AgentDefinition, teams: readonly Team[]): Team | null {
  return teams.find((team) => !team.builtIn && isIn(team, agent.id)) ?? teams.find((team) => isIn(team, agent.id)) ?? null;
}

const byName = (a: AgentDefinition, b: AgentDefinition) => a.name.localeCompare(b.name, undefined, { numeric: true });

export function roster({ agents, teams, lead }: Staff, { query, team, cli, kind, status }: Filters, sort: Sort): AgentDefinition[] {
  const text = query.trim().toLowerCase();
  const cliOf = (agent: AgentDefinition) => following(agent, lead).providerId;
  const fits = (agent: AgentDefinition) =>
    (text === "" || `${agent.name} ${roleLabel(agent.specialty)} ${agent.specialty} ${agent.description}`.toLowerCase().includes(text))
    && (cli === "" || (cli === "orchestrator" ? agent.followOrchestrator : cliOf(agent) === cli))
    && (kind === "" || agent.outputKind === kind)
    && (status === "" || agent.enabled === (status === "on"))
    && (team === "" || (team === "none" ? !teams.some((one) => isIn(one, agent.id)) : teams.some((one) => one.id === team && isIn(one, agent.id))));
  const orders: Record<Sort, (a: AgentDefinition, b: AgentDefinition) => number> = {
    name: byName,
    "name-desc": (a, b) => byName(b, a),
    role: (a, b) => roleLabel(a.specialty).localeCompare(roleLabel(b.specialty)) || byName(a, b),
    cli: (a, b) => t(`provider.${cliOf(a)}`).localeCompare(t(`provider.${cliOf(b)}`)) || byName(a, b),
    status: (a, b) => Number(b.enabled) - Number(a.enabled) || byName(a, b),
  };
  return agents.filter(fits).sort(orders[sort]);
}

/** The shown agents under headings; one group without a name when they are not to be grouped. */
export function grouped(shown: readonly AgentDefinition[], { teams, lead }: Staff, by: Group): Shown[] {
  if (by === "none") return [{ key: "all", name: "", agents: [...shown] }];
  const headings: Record<Exclude<Group, "none">, (agent: AgentDefinition) => [key: string, name: string]> = {
    team: (agent) => { const team = teamOf(agent, teams); return [team?.id ?? "none", team?.name ?? t("agents.noTeam")]; },
    cli: (agent) => { const { providerId } = following(agent, lead); return [providerId, t(`provider.${providerId}`)]; },
    mode: (agent) => [agent.outputKind, t(`output.${agent.outputKind}`)],
    status: (agent) => (agent.enabled ? ["on", t("agents.statusOn")] : ["off", t("agents.statusOff")]),
  };
  const order: Record<Exclude<Group, "none">, readonly string[]> = {
    team: [...teams.map((team) => team.id), "none"],
    cli: ["claude_code", "codex_cli", "antigravity"],
    mode: KINDS,
    status: ["on", "off"],
  };
  const found = new Map<string, Shown>();
  for (const agent of shown) {
    const [key, name] = headings[by](agent);
    const group = found.get(key) ?? { key, name, agents: [] };
    group.agents.push(agent);
    found.set(key, group);
  }
  return [...found.values()].sort((a, b) => order[by].indexOf(a.key) - order[by].indexOf(b.key));
}
