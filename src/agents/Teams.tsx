/** The teams: the Orchestrator gives each task to one, and that hands it to one of its agents. */
import { Badge, Button, Empty, Switch, Tile } from "@noah/ui";
import { Plus, Users } from "@noah/ui/signs";
import { useState } from "react";
import type { Team } from "../bindings/Team";
import { t } from "../i18n";
import { leave, saveTeam, useStore } from "../state/store";
import { NamedIcon } from "../ui/icons";
import { teamAgentIds } from "../workspace/tree-model";
import { blankTeam, TeamEditor } from "./TeamEditor";
import { TeamPage } from "./TeamPage";

/** As many of its agents as are drawn on a team. */
const FACES = 5;

export function Teams() {
  const agents = useStore((state) => state.agents);
  const teams = useStore((state) => state.teams);
  const [open, setOpen] = useState<Team | null>(null);
  // An editor starts afresh each time one is opened.
  const [opened, setOpened] = useState(0);
  const show = (team: Team) => leave(() => { setOpen(team); setOpened((n) => n + 1); });
  const creating = <Button id="new-team" kind="primary" icon={Plus} onClick={() => show(blankTeam())}>{t("team.new")}</Button>;
  return (
    <TeamPage lead={t("team.intro")} actions={creating}>
      {teams.length === 0 ? <Empty picture={<Users size={28} aria-hidden="true" />} title={t("team.none")} /> : (
        <ul className="agents teams" aria-label={t("team.title")}>
          {teams.map((team) => {
            const members = teamAgentIds(team).flatMap((id) => agents.find((agent) => agent.id === id) ?? []);
            const isOpen = open?.id === team.id;
            return (
              <li key={team.id} data-team={team.id} data-open={isOpen ? "" : undefined} data-off={team.enabled ? undefined : ""}>
                <button type="button" className="agent" aria-current={isOpen || undefined} onClick={() => show(team)}>
                  <Tile><NamedIcon name={team.icon} size={20} /></Tile>
                  <span className="agent-who"><b>{team.name}{team.builtIn && <Badge>{t("team.builtIn")}</Badge>}</b><small>{team.description}</small></span>
                  <span className="faces" aria-hidden="true">{members.slice(0, FACES).map((agent) => <span key={agent.id} title={agent.name}><NamedIcon name={agent.icon || "bot"} size={15} /></span>)}</span>
                  <span className="agent-count">{t("team.count", { count: members.length })}</span>
                </button>
                {!team.builtIn && <span><Switch bare label={t("team.enabled", { name: team.name })} on={team.enabled} disabled={isOpen} onChange={(enabled) => void saveTeam({ ...team, enabled })} /></span>}
              </li>
            );
          })}
        </ul>
      )}
      {open && <TeamEditor key={opened} initial={open} onClose={() => setOpen(null)} />}
    </TeamPage>
  );
}
