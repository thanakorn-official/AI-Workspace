/** The Workflows tab: the current project's workflows, and the editor for one of them. */
import { FolderOpen, Plus } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { ProviderId } from "../bindings/ProviderId";
import type { WorkflowDefinition } from "../bindings/WorkflowDefinition";
import { t } from "../i18n";
import { go, useStore } from "../state/store";
import { EmptyState, ProviderIcon, providerName } from "../ui/common";
import { folderName } from "../workspace/Home";
import { WorkflowEditor, stepNames } from "./WorkflowEditor";
import { starterWorkflow } from "./workflow-model";

function providersOf(workflow: WorkflowDefinition): ProviderId[] {
  const found = new Set<ProviderId>();
  for (const node of workflow.nodes) if (node.type === "agent") found.add(node.providerId);
  return [...found];
}

/** The page's head: title and tabs, with the intro and New workflow when the list shows. */
function Head({ intro, actions }: { intro?: string; actions?: ReactNode }) {
  return (
    <header className="page-head page-pad">
      <div>
        <h1>{t("wf.tab")}</h1>
        {intro && <p className="hint">{intro}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}

export function WorkflowsView() {
  const project = useStore((state) => state.project);
  const workflows = useStore((state) => state.workflows);
  const [open, setOpen] = useState<{ workflow: WorkflowDefinition; isNew: boolean } | null>(null);

  if (!project) {
    return (
      <>
      <Head />
      <div className="workflows-empty">
        <EmptyState
          title={t("wf.noProjectTitle")}
          body={t("wf.noProject")}
          action={<button type="button" className="button-primary" onClick={() => go("workspace")}><FolderOpen size={16} aria-hidden="true" />{t("wf.toWorkspace")}</button>}
        />
      </div>
      </>
    );
  }
  if (open) {
    return (
      <>
        <Head />
        <WorkflowEditor key={open.workflow.id} initial={open.workflow} isNew={open.isNew} onClose={() => setOpen(null)} />
      </>
    );
  }

  const create = () => {
    const workflow = starterWorkflow(t("wf.newName"), stepNames(), {
      build: t("wf.starter.build"),
      review: t("wf.starter.review"),
      fix: t("wf.starter.fix"),
    });
    setOpen({ workflow, isNew: true });
  };

  return (
    <>
    <Head
      intro={t("wf.intro", { project: folderName(project) })}
      actions={<button type="button" className="button-primary" onClick={create}><Plus size={15} aria-hidden="true" />{t("wf.new")}</button>}
    />
    <div className="workflows-list page-pad">
      {workflows.length === 0 ? (
        <p className="hint">{t("wf.empty")}</p>
      ) : (
        <ul className="workflow-cards">
          {workflows.map((workflow) => {
            const steps = workflow.nodes.filter((node) => node.type === "agent").length;
            return (
              <li key={workflow.id}>
                <button type="button" className="workflow-card" onClick={() => setOpen({ workflow, isNew: false })}>
                  <span className="workflow-card-name">{workflow.name}</span>
                  <span className="workflow-card-meta">
                    <span>{t("wf.steps", { count: steps })}</span>
                    <span className="workflow-card-clis">
                      {providersOf(workflow).map((provider) => (
                        <span key={provider} className="inline-icon"><ProviderIcon provider={provider} />{providerName(provider)}</span>
                      ))}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
    </>
  );
}
