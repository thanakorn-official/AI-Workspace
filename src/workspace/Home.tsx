/** The projects AI Workspace knows. Opening one shows its work and the box for the next task. */
import { Button, Dialog, Empty, Field, Form, IconButton, Menu, Page, Pick, SearchField, Select, Several, Tile, useMarquee } from "@noah/ui";
import { Ellipsis, FolderOpen, FolderPlus, LayoutGrid, ListMinus, Pencil, Rows3, Trash2, X } from "@noah/ui/signs";
import { useMemo, useState } from "react";
import type { ProjectRow } from "../bindings/ProjectRow";
import { t } from "../i18n";
import { NONE, notify, openProject, pickProject, putBackProjects, removeProjects, renameProject, revealProject, trashProject, useStore } from "../state/store";
import { Confirm, formatTime } from "../ui/common";
import { NotReady } from "./Fixes";
import { folderName, projectName } from "./names";
import { Start } from "./Start";

const SORTS = ["recent", "name", "name-desc", "added"] as const;
type Sort = (typeof SORTS)[number];

/** The first letter that can stand alone: a Thai vowel written before its consonant cannot. */
const letterOf = (name: string) => [...name.matchAll(/[\p{L}\p{N}]/gu)].map(([letter]) => letter).find((letter) => !"เแโใไ".includes(letter))?.toUpperCase() ?? "#";

function sorted(projects: readonly ProjectRow[], query: string, sort: Sort): ProjectRow[] {
  const text = query.trim().toLowerCase();
  const name = (project: ProjectRow) => projectName(projects, project.path).toLowerCase();
  const by: Record<Sort, (a: ProjectRow, b: ProjectRow) => number> = {
    recent: (a, b) => (b.lastOpenedAt ?? b.addedAt).localeCompare(a.lastOpenedAt ?? a.addedAt),
    name: (a, b) => name(a).localeCompare(name(b), undefined, { numeric: true }),
    "name-desc": (a, b) => name(b).localeCompare(name(a), undefined, { numeric: true }),
    added: (a, b) => b.addedAt.localeCompare(a.addedAt),
  };
  return projects.filter((project) => text === "" || project.path.toLowerCase().includes(text) || (project.name ?? "").toLowerCase().includes(text)).sort(by[sort]);
}

function Rename({ project, onClose }: { project: ProjectRow; onClose: () => void }) {
  const folder = folderName(project.path);
  const send = (filled: FormData) => {
    const name = String(filled.get("name") ?? "").trim();
    onClose();
    // A name equal to the folder's goes back to showing the folder's name.
    void renameProject(project.path, name === folder ? "" : name);
  };
  return (
    <Dialog title={t("home.rename")} close={{ name: t("common.closeQuestion"), run: onClose }} actions={<Button type="submit" form="rename-project" kind="primary">{t("common.save")}</Button>}>
      <Form id="rename-project" onSend={send}>
        <Field name="name" label={t("home.renameField")} hint={t("home.renameHint")} defaultValue={project.name || folder} placeholder={folder} maxLength={80} autoFocus onFocus={(event) => event.target.select()} />
      </Form>
    </Dialog>
  );
}

export function Home() {
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const known = useStore((state) => state.overview !== null);
  // Anything that ever ran here means the user knows the way.
  const runs = useStore((state) => state.overview?.sessionCount ?? 0);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>("recent");
  const [view, setView] = useState<"grid" | "list">(() => (localStorage.getItem("noah.homeView") === "list" ? "list" : "grid"));
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [renaming, setRenaming] = useState<ProjectRow | null>(null);
  const [trashing, setTrashing] = useState<ProjectRow | null>(null);
  const list = useMemo(() => sorted(projects, query, sort), [projects, query, sort]);
  const { ground, box, shown, click, toggle } = useMarquee({ ids: list.map(({ path }) => path), chosen, choose: setChosen, onPick: (path) => openProject(path), onGround: () => undefined });

  const show = (next: "grid" | "list") => {
    setView(next);
    localStorage.setItem("noah.homeView", next);
  };
  const remove = async (gone: readonly ProjectRow[]) => {
    const [only] = gone;
    if (!only || !(await removeProjects(gone.map(({ path }) => path)))) return;
    setChosen(new Set());
    notify("info", gone.length === 1 ? t("home.removedOne", { name: projectName(projects, only.path) }) : t("home.removed", { count: gone.length }), { name: t("common.undo"), run: () => void putBackProjects(gone) });
  };
  const trash = async (project: ProjectRow) => {
    setTrashing(null);
    if (await trashProject(project.path)) notify("info", t("home.trashed", { name: projectName(projects, project.path) }));
  };

  if (!known) return null;
  const adding = <Button id="add-project" kind={runs > 0 ? "primary" : "plain"} icon={FolderPlus} onClick={() => void pickProject()}>{t("workspace.addFolder")}</Button>;
  if (projects.length === 0) return <Page title={t("nav.workspace")} lead={t("home.intro")}><NotReady /><Start projects={projects} runs={runs} /></Page>;
  return (
    <Page title={t("nav.workspace")} lead={t("home.intro")} actions={adding}>
      <div ref={ground} hidden />
      <NotReady />
      {runs === 0 && <Start projects={projects} runs={runs} />}
      <div className="home">
        {projects.length > 1 && (
          <div className="toolbar" role="search">
            <SearchField label={t("home.search")} value={query} onChange={setQuery} />
            <Select bare name="sort" label={t("agents.sortBy")} value={sort} options={SORTS.map((item) => [item, t(`home.sort.${item}`)] as const)} onPick={setSort} />
            <div className="ui-actions">
              <IconButton kind="quiet" icon={LayoutGrid} name={t("home.viewGrid")} aria-pressed={view === "grid"} onClick={() => show("grid")} />
              <IconButton kind="quiet" icon={Rows3} name={t("home.viewList")} aria-pressed={view === "list"} onClick={() => show("list")} />
            </div>
          </div>
        )}
        {list.length === 0 ? <Empty title={t("find.none", { query: query.trim() })}><Button onClick={() => setQuery("")}>{t("agents.clearSearch")}</Button></Empty> : (
          <ul className="projects" data-view={view}>
            {list.map((project) => {
              const { path } = project;
              const name = projectName(projects, path);
              const on = shown.has(path);
              return (
                <li key={path} data-id={path} data-chosen={on ? "" : undefined}>
                  <button type="button" className="project-open" aria-pressed={chosen.size > 0 ? on : undefined} title={path} onClick={(event) => click(path, event)}>
                    <Tile><b aria-hidden="true">{letterOf(name)}</b></Tile>
                    <span><b>{name}</b><span className="path">{path}</span>{project.lastOpenedAt && <time dateTime={project.lastOpenedAt}>{t("home.opened", { time: formatTime(project.lastOpenedAt) })}</time>}</span>
                  </button>
                  {projects.length > 1 && <Pick name={t("home.pick", { name })} on={on} onChange={() => toggle(path)} />}
                  <div data-own-click="">
                    <Menu bare small kind="quiet" side="end" icon={Ellipsis} name={t("home.more", { name })} items={[
                      { key: "reveal", name: t("home.reveal"), icon: FolderOpen, run: () => void revealProject(path) },
                      { key: "rename", name: t("home.rename"), icon: Pencil, run: () => setRenaming(project) },
                      { key: "remove", name: t("home.removeOne"), hint: t("home.removeHint"), icon: ListMinus, run: () => void remove([project]) },
                      null,
                      { key: "trash", name: t("home.trashOne"), icon: Trash2, tone: "danger", run: () => setTrashing(project) },
                    ]} />
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {box}
      {chosen.size > 0 && (
        <Several text={t("home.picked", { count: chosen.size })} close={{ name: t("agents.clearPicked"), run: () => setChosen(new Set()) }} closeIcon={X} hint={t("home.pickHint")}>
          <Button id="remove-picked" icon={ListMinus} onClick={() => void remove(projects.filter(({ path }) => chosen.has(path)))}>{t("home.removeOne")}</Button>
        </Several>
      )}
      {renaming && <Rename project={renaming} onClose={() => setRenaming(null)} />}
      {trashing && <Confirm danger title={t("home.trashTitle", { name: projectName(projects, trashing.path) })} does={t("home.trashOne")} onConfirm={() => void trash(trashing)} onCancel={() => setTrashing(null)}>{t("home.trashBody", { path: trashing.path })}</Confirm>}
    </Page>
  );
}
