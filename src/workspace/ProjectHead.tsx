/** Over the places in the menu: the way out of the open project, and to another one. */
import { Button, Menu } from "@noah/ui";
import { ArrowLeft, ChevronsUpDown, Folder } from "@noah/ui/signs";
import { t } from "../i18n";
import { goHome, NONE, openProject, openView, useStore } from "../state/store";
import { projectName } from "./names";

export function ProjectHead({ project }: { project: string }) {
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const name = projectName(projects, project);
  return (
    <>
      <Button id="all-projects" kind="quiet" title={t("rail.back")} onClick={goHome}><ArrowLeft size={18} aria-hidden="true" /><span>{t("rail.back")}</span></Button>
      <Menu id="project-switch" name={t("rail.switch", { name })} title={t("rail.switch", { name })} face={<><Folder size={18} aria-hidden="true" /><span>{name}</span><ChevronsUpDown size={15} aria-hidden="true" /></>}
        items={projects.map(({ path }) => ({ key: path, name: projectName(projects, path), hint: path, icon: Folder, current: path === project, run: () => { if (path !== project) openProject(path); } }))} />
    </>
  );
}

/** On the pages outside the project that is still open: the way back into it. */
export function BackToProject({ project }: { project: string }) {
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const view = useStore((state) => state.view);
  const back = t("rail.return", { name: projectName(projects, project) });
  return <Button id="back-to-project" title={back} onClick={() => openView(view)}><ArrowLeft size={18} aria-hidden="true" /><span>{back}</span></Button>;
}
