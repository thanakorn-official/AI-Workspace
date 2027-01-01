/** What Ctrl+K finds: any page, project, task, run or agent by a few letters of its name. */
import type { Found } from "@noah/ui";
import { Bot, Folder, History, SlidersHorizontal, type Icon } from "@noah/ui/signs";
import { useMemo, type ReactNode } from "react";
import { t } from "./i18n";
import { MENU } from "./menu";
import { NONE, openAgents, openProject, openTool, openView, PROJECT_VIEWS, selectRun, useStore } from "./state/store";
import { Status, formatTime } from "./ui/common";
import { lookAt } from "./workspace/Fixes";
import { projectName } from "./workspace/names";
import { ToolPicture } from "./workspace/Programs";
import { runTitle } from "./workspace/run-title";
import { VIEW_ICON, viewAbout, viewName } from "./workspace/views";

const sign = (Sign: Icon): ReactNode => <Sign size={19} />;

export function useFound(onSetup: (project: string) => void): Found[] {
  const project = useStore((state) => (state.inProject ? state.project : null));
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const tasks = useStore((state) => state.detail?.tasks ?? NONE);
  const runs = useStore((state) => state.runs);
  const agents = useStore((state) => state.agents);
  const tools = useStore((state) => state.tools ?? NONE);
  return useMemo(() => {
    const names = new Map(agents.map((agent) => [agent.id, agent.name]));
    return [
      ...(project ? [
        ...PROJECT_VIEWS.map((view): Found => ({ id: view, kind: t("find.here"), title: viewName(view), hint: viewAbout(view), picture: sign(VIEW_ICON[view]), run: () => openView(view) })),
        { id: "setup", kind: t("find.here"), title: t("setup.title"), hint: t("overview.setupHint"), picture: sign(SlidersHorizontal), run: () => onSetup(project) },
        ...tools.map((tool): Found => ({ id: `tool ${tool.id}`, kind: t("find.program"), title: tool.name, hint: t(tool.own ? "programs.openOwn" : "programs.openHere"), picture: <ToolPicture tool={tool} size={24} />, run: () => void openTool(tool.id) })),
        ...tasks.map((task): Found => ({ id: `task ${task.taskId}`, kind: t("find.task"), title: task.task.title, hint: names.get(task.assignedAgentId ?? "") ?? "", picture: <Status bare status={task.status} />, run: () => lookAt(task.taskId) })),
        ...runs.map((run): Found => ({ id: `run ${run.id}`, kind: t("find.run"), title: runTitle(run.requirement).title, hint: formatTime(run.createdAt), picture: sign(History), run: () => { void selectRun(run.id); openView("workflow"); } })),
      ] : []),
      ...projects.map(({ path }): Found => ({ id: `project ${path}`, kind: t("find.project"), title: projectName(projects, path), hint: path, picture: sign(Folder), run: () => openProject(path) })),
      ...MENU.map(({ id, name, about, icon, open }): Found => ({ id, kind: t("find.page"), title: t(name), hint: about ? t(about) : "", picture: sign(icon), run: open })),
      ...agents.map((agent): Found => ({ id: `agent ${agent.id}`, kind: t("find.agent"), title: agent.name, hint: agent.description, picture: sign(Bot), run: () => openAgents() })),
    ];
  }, [project, projects, tasks, runs, agents, tools, onSetup]);
}
