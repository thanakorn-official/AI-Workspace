/** What the agents, the teams and the workflows have in common: they are three sides of one page. */
import { Choice, Page } from "@noah/ui";
import type { ReactNode } from "react";
import { t, type MessageKey } from "../i18n";
import { openAgents, useStore, type AgentsTab } from "../state/store";

const SIDES: ReadonlyArray<readonly [AgentsTab, MessageKey]> = [["agents", "agents.title"], ["teams", "team.title"], ["workflows", "wf.tab"]];

/** `tools` stand beside the switch between the three. */
export function TeamPage({ lead, actions, tools, children }: { lead: string; actions?: ReactNode; tools?: ReactNode; children: ReactNode }) {
  const side = useStore((state) => state.agentsTab);
  return (
    <Page title={t("nav.team")} lead={lead} actions={actions}>
      <div className="toolbar" role={tools ? "search" : undefined}>
        <Choice bare label={t("nav.team")} value={side} options={SIDES.map(([id, name]) => [id, t(name)] as const)} onPick={openAgents} />
        {tools}
      </div>
      {children}
    </Page>
  );
}
