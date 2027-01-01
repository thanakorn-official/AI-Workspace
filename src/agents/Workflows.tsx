/** The workflows of the open project: a task can follow one of them step by step in place of a plan of the Orchestrator's. */
import { Button, Empty, Tile } from "@noah/ui";
import { FolderKanban, Plus, Workflow as Sign } from "@noah/ui/signs";
import { useState } from "react";
import type { ProviderId } from "../bindings/ProviderId";
import type { WorkflowDefinition } from "../bindings/WorkflowDefinition";
import { t } from "../i18n";
import { goHome, NONE, useStore } from "../state/store";
import { ProviderLogo, providerName } from "../ui/common";
import { projectName } from "../workspace/names";
import { TeamPage } from "./TeamPage";
import { stepNames, WorkflowEditor } from "./WorkflowEditor";
import { starterWorkflow } from "./workflow-model";

const agentSteps = (workflow: WorkflowDefinition) => workflow.nodes.flatMap((node) => (node.type === "agent" ? [node] : []));
const clisOf = (workflow: WorkflowDefinition): ProviderId[] => [...new Set(agentSteps(workflow).map((step) => step.providerId))];

export function Workflows() {
  const project = useStore((state) => state.project);
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const workflows = useStore((state) => state.workflows);
  const [open, setOpen] = useState<{ workflow: WorkflowDefinition; isNew: boolean } | null>(null);

  if (!project) {
    return (
      <TeamPage lead={t("wf.about")}>
        <Empty picture={<FolderKanban size={28} aria-hidden="true" />} title={t("wf.noProjectTitle")} text={t("wf.noProject")}><Button kind="primary" onClick={goHome}>{t("wf.toWorkspace")}</Button></Empty>
      </TeamPage>
    );
  }
  if (open) return <WorkflowEditor key={open.workflow.id} initial={open.workflow} isNew={open.isNew} onClose={() => setOpen(null)} />;

  const create = () => setOpen({ workflow: starterWorkflow(t("wf.newName"), stepNames(), { build: t("wf.starter.build"), review: t("wf.starter.review"), fix: t("wf.starter.fix") }), isNew: true });
  const creating = <Button id="new-workflow" kind="primary" icon={Plus} onClick={create}>{t("wf.new")}</Button>;
  return (
    <TeamPage lead={t("wf.intro", { project: projectName(projects, project) })} actions={workflows.length > 0 && creating}>
      {workflows.length === 0 ? <Empty picture={<Sign size={28} aria-hidden="true" />} title={t("wf.empty")} text={t("wf.about")}>{creating}</Empty> : (
        <ul className="agents workflows" aria-label={t("wf.tab")}>
          {workflows.map((workflow) => (
            <li key={workflow.id} data-workflow={workflow.id}>
              <button type="button" className="agent" onClick={() => setOpen({ workflow, isNew: false })}>
                <Tile icon={Sign} />
                <span className="agent-who"><b>{workflow.name}</b><small>{t("wf.steps", { count: agentSteps(workflow).length })}</small></span>
                <span className="clis-used">{clisOf(workflow).map((cli) => <span key={cli} className="with-logo"><ProviderLogo provider={cli} /><span>{providerName(cli)}</span></span>)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </TeamPage>
  );
}
