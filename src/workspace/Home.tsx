/** Workspace Home: the projects NOAH knows. Opening one shows its tree, runs and command bar. */
import { Folder, FolderOpen, FolderPlus, LayoutGrid, List, Pencil, Search, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import type { ProjectRow } from "../bindings/ProjectRow";
import { t } from "../i18n";
import { notify, openProject, pickProject, removeProjects, renameProject, revealProject, trashProject, useStore, NONE } from "../state/store";
import { Confirm, formatTime } from "../ui/common";
import { useDragPick } from "../ui/useDragPick";
import { Select } from "../ui/Select";
import { Start } from "./Start";

export function folderName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** The name Home shows: the one the user gave, else the folder's. */
export function projectName(projects: readonly ProjectRow[], path: string): string {
  return projects.find((project) => project.path === path)?.name || folderName(path);
}

type Sort = "recent" | "name" | "name-desc" | "added";

export function Home() {
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const current = useStore((state) => state.project);
  const engineProblem = useStore((state) => state.overview?.engineProblem ?? null);
  // Anything that ever ran here means the user knows the way.
  const runs = useStore((state) => state.overview?.sessionCount ?? 0);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>("recent");
  const [askRemove, setAskRemove] = useState(false);
  const [working, setWorking] = useState(false);
  const [view, setView] = useState<"grid" | "list">(() => (localStorage.getItem("noah.homeView") === "list" ? "list" : "grid"));
  const [renaming, setRenaming] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  // The project whose name field is open. Enter and Esc close the field, and the blur that follows must not save again.
  const openRename = useRef<string | null>(null);
  // While Shift is held the X on a project becomes a trash can.
  const [shift, setShift] = useState(false);
  useEffect(() => {
    const track = (event: KeyboardEvent) => setShift(event.shiftKey);
    const release = () => setShift(false);
    window.addEventListener("keydown", track);
    window.addEventListener("keyup", track);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", track);
      window.removeEventListener("keyup", track);
      window.removeEventListener("blur", release);
    };
  }, []);
  const chooseView = (next: "grid" | "list") => {
    setView(next);
    localStorage.setItem("noah.homeView", next);
  };
  const paths = useMemo(() => projects.map((project) => project.path), [projects]);
  const { zone, picked, setPicked, box, startDrag, keepTextUnselected, handledClick } = useDragPick(paths, "data-project");

  const shown = useMemo(() => {
    const text = query.trim().toLowerCase();
    const list = projects.filter((project) => text === "" || project.path.toLowerCase().includes(text) || (project.name ?? "").toLowerCase().includes(text));
    const name = (path: string) => projectName(projects, path).toLowerCase();
    const by: Record<Sort, (a: (typeof list)[number], b: (typeof list)[number]) => number> = {
      recent: (a, b) => (b.lastOpenedAt ?? b.addedAt).localeCompare(a.lastOpenedAt ?? a.addedAt),
      name: (a, b) => name(a.path).localeCompare(name(b.path), undefined, { numeric: true }),
      "name-desc": (a, b) => name(b.path).localeCompare(name(a.path), undefined, { numeric: true }),
      added: (a, b) => b.addedAt.localeCompare(a.addedAt),
    };
    return [...list].sort(by[sort]);
  }, [projects, query, sort]);

  const chosen = paths.filter((path) => picked.has(path));

  const remove = async () => {
    setAskRemove(false);
    setWorking(true);
    const done = await removeProjects(chosen);
    setWorking(false);
    if (done) {
      notify("info", t("home.removed", { count: chosen.length }));
      setPicked(new Set());
    }
  };

  const startRename = (project: ProjectRow) => {
    setNameDraft(project.name || folderName(project.path));
    openRename.current = project.path;
    setRenaming(project.path);
  };
  const finishRename = async (save: boolean) => {
    const path = openRename.current;
    openRename.current = null;
    setRenaming(null);
    if (!save || path === null) return;
    // A name equal to the folder's goes back to showing the folder's name.
    const name = nameDraft.trim() === folderName(path) ? "" : nameDraft;
    await renameProject(path, name);
  };
  const dropOne = async (project: ProjectRow, event: ReactMouseEvent) => {
    event.stopPropagation();
    const name = projectName(projects, project.path);
    if (event.shiftKey) {
      if (await trashProject(project.path)) notify("info", t("home.trashed", { name }));
    } else if (await removeProjects([project.path])) {
      notify("info", t("home.removedOne", { name }));
    }
  };

  const open = (path: string) => (event: ReactMouseEvent) => {
    if (handledClick(path, event)) return;
    void openProject(path);
  };

  if (projects.length === 0) {
    return (
      <div className="workspace-empty">
        <Start projects={projects} runs={runs} />
      </div>
    );
  }
  return (
    <div className="home" data-dragging={box !== null || undefined}>
      {runs === 0 && <Start projects={projects} runs={runs} />}
      <header className="page-head">
        <div>
          <h1>{t("home.title")}</h1>
          <p className="hint">{t("home.intro")}</p>
        </div>
        <div className="page-actions">
          {runs > 0 && <button type="button" className="button-primary" onClick={() => void pickProject()}><FolderPlus size={15} aria-hidden="true" />{t("workspace.addFolder")}</button>}
        </div>
      </header>
      {engineProblem && <p className="inline-alert" data-tone="danger">{engineProblem}</p>}
      {projects.length > 1 && <div className="agent-toolbar" role="search">
        <div className="toolbar-row">
          <label className="search-box">
            <Search size={15} aria-hidden="true" />
            <input type="search" aria-label={t("home.search")} placeholder={t("home.search")} value={query} onChange={(event) => setQuery(event.target.value)} />
          </label>
          <span className="spacer" />
          <span className="toolbar-count">{t("home.count", { shown: shown.length, total: projects.length })}</span>
          <div className="segmented view-toggle" role="group" aria-label={t("home.view")}>
            <button type="button" aria-pressed={view === "grid"} title={t("home.viewGrid")} onClick={() => chooseView("grid")}><LayoutGrid size={15} aria-hidden="true" /><span className="visually-hidden">{t("home.viewGrid")}</span></button>
            <button type="button" aria-pressed={view === "list"} title={t("home.viewList")} onClick={() => chooseView("list")}><List size={15} aria-hidden="true" /><span className="visually-hidden">{t("home.viewList")}</span></button>
          </div>
          <label className="pill-select">
            <span>{t("agents.sortBy")}</span>
            <Select resettable value={sort} onChange={(event) => setSort(event.target.value as Sort)}>
              <option value="recent">{t("home.sortRecent")}</option>
              <option value="name">{t("home.sortName")}</option>
              <option value="name-desc">{t("home.sortNameDesc")}</option>
              <option value="added">{t("home.sortAdded")}</option>
            </Select>
          </label>
        </div>
      </div>}
      {projects.length > 1 && <p className="hint">{t("home.pickHint")}</p>}
      <div className="agent-zone" ref={zone} onPointerDown={startDrag} onMouseDown={keepTextUnselected}>
        <ul className="project-cards" data-view={view}>
          {shown.map((project) => {
            const name = projectName(projects, project.path);
            return (
              <li key={project.path} data-project={project.path} data-picked={picked.has(project.path) || undefined}>
                {renaming === project.path ? (
                  <div className="project-card project-card-editing">
                    <Folder size={20} aria-hidden="true" className="project-card-icon" />
                    <span className="project-card-text">
                      <input
                        className="project-rename"
                        autoFocus
                        aria-label={t("home.renameField")}
                        value={nameDraft}
                        maxLength={80}
                        onChange={(event) => setNameDraft(event.target.value)}
                        onFocus={(event) => event.target.select()}
                        onBlur={() => void finishRename(true)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") void finishRename(true);
                          if (event.key === "Escape") void finishRename(false);
                        }}
                      />
                      <span className="hint">{t("home.renameHint")}</span>
                    </span>
                  </div>
                ) : (
                  <button type="button" className="project-card" aria-pressed={picked.has(project.path)} onClick={open(project.path)}>
                    <Folder size={20} aria-hidden="true" className="project-card-icon" />
                    <span className="project-card-text">
                      <span className="project-card-name" title={name}>
                        <span className="project-card-title">{name}</span>
                        {project.path === current && <span className="tag">{t("home.last")}</span>}
                      </span>
                      <span className="project-card-path mono" title={project.path}>{project.path}</span>
                      {project.lastOpenedAt && <span className="hint">{t("home.opened", { time: formatTime(project.lastOpenedAt) })}</span>}
                    </span>
                  </button>
                )}
                {renaming !== project.path && (
                  <div className="project-actions">
                    <button type="button" title={t("home.reveal")} aria-label={t("home.reveal")} onClick={(event) => { event.stopPropagation(); void revealProject(project.path); }}><FolderOpen size={15} aria-hidden="true" /></button>
                    <button type="button" title={t("home.rename")} aria-label={t("home.rename")} onClick={(event) => { event.stopPropagation(); startRename(project); }}><Pencil size={15} aria-hidden="true" /></button>
                    <button type="button" className="project-drop" data-trash={shift || undefined} title={shift ? t("home.trashOne") : t("home.removeOne")} aria-label={shift ? t("home.trashOne") : t("home.removeOne")} onClick={(event) => void dropOne(project, event)}>
                      {shift ? <Trash2 size={15} aria-hidden="true" /> : <X size={15} aria-hidden="true" />}
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
      {chosen.length > 0 && (
        <div className="bulk-bar" role="toolbar" aria-label={t("agents.bulk")}>
          <strong>{t("agents.picked", { count: chosen.length })}</strong>
          <button type="button" className="button-danger" disabled={working} onClick={() => setAskRemove(true)}><Trash2 size={15} aria-hidden="true" />{t("home.remove")}</button>
          <button type="button" onClick={() => setPicked(new Set())}><X size={15} aria-hidden="true" />{t("agents.clearPicked")}</button>
        </div>
      )}
      {box && <div className="marquee" style={box} aria-hidden="true" />}
      <Confirm open={askRemove} title={t("home.removeTitle", { count: chosen.length })} confirmLabel={t("home.remove")} danger onConfirm={() => void remove()} onCancel={() => setAskRemove(false)}>
        <p>{t("home.removeBody")}</p>
      </Confirm>
    </div>
  );
}
