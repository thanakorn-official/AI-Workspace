/** Ctrl+K: goes to any page, project, task, agent or run by a few letters of its name. */
import { Bot, CircleDot, Folder, History, Search, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { t } from "../i18n";
import { go, openAgentsTab, openProject, openView, openWorkspaceHome, PROJECT_VIEWS, selectRun, useStore, NONE } from "../state/store";
import { StatusChip, formatTime } from "../ui/common";
import { find, type FindKind, type Findable } from "./finder-model";
import { lookAt } from "./Fixes";
import { projectName } from "./Home";
import { runTitle } from "./run-title";
import { VIEW_ICON, viewAbout, viewName } from "./views";

interface Item extends Findable {
  icon: LucideIcon;
  status?: string;
  open: () => void;
}

const ICONS: Record<FindKind, LucideIcon> = { page: CircleDot, task: CircleDot, run: History, project: Folder, agent: Bot };

function useItems(): Item[] {
  const project = useStore((state) => state.project);
  const inProject = useStore((state) => state.inProject);
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const tasks = useStore((state) => state.detail?.tasks ?? NONE);
  const runs = useStore((state) => state.runs);
  const agents = useStore((state) => state.agents);
  return useMemo(() => {
    const names = new Map(agents.map((agent) => [agent.id, agent.name]));
    const item = (kind: FindKind, id: string, title: string, hint: string, open: () => void, more: Partial<Item> = {}): Item => ({ id: `${kind}:${id}`, kind, title, hint, open, icon: ICONS[kind], ...more });
    const inside = !inProject || !project ? [] : [
      ...PROJECT_VIEWS.map((view) => item("page", view, viewName(view), viewAbout(view), () => openView(view), { icon: VIEW_ICON[view] })),
    ];
    const pages = [
      item("page", "home", t("nav.workspace"), t("home.intro"), openWorkspaceHome),
      item("page", "chat", t("nav.chat"), "", () => go("chat")),
      item("page", "accounts", t("nav.accounts"), "", () => go("accounts")),
      item("page", "agents", t("nav.agents"), "", () => { go("agents"); openAgentsTab("agents"); }),
      item("page", "teams", t("nav.teams"), "", () => { go("agents"); openAgentsTab("teams"); }),
      item("page", "workflows", t("wf.tab"), "", () => { go("agents"); openAgentsTab("workflows"); }),
      item("page", "tokens", t("tokens.title"), t("tokens.about"), () => go("tokens")),
      item("page", "pcs", t("nav.pcs"), "", () => go("pcs")),
      item("page", "settings", t("nav.settings"), "", () => go("settings")),
    ];
    return [
      ...inside,
      ...(inProject ? tasks.map((task) => item("task", task.taskId, task.task.title, names.get(task.assignedAgentId ?? "") ?? "", () => lookAt(task.taskId), { status: task.status })) : []),
      ...(inProject ? runs.map((run) => item("run", run.id, runTitle(run.requirement).title, formatTime(run.createdAt), () => { void selectRun(run.id); openView("workflow"); }, { status: run.status })) : []),
      ...projects.map(({ path }) => item("project", path, projectName(projects, path), path, () => void openProject(path))),
      ...pages,
      ...agents.map((agent) => item("agent", agent.id, agent.name, agent.description.slice(0, 80), () => { go("agents"); openAgentsTab("agents"); })),
    ];
  }, [project, inProject, projects, tasks, runs, agents]);
}

function FinderDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const items = useItems();
  const found = useMemo(() => find(items, query), [items, query]);
  const current = Math.min(at, Math.max(0, found.length - 1));
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);
  useEffect(() => {
    list.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  }, [current, found]);
  const choose = (item: Item | undefined) => {
    if (!item) return;
    onClose();
    item.open();
  };
  const keys = (event: ReactKeyboardEvent) => {
    const by = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (by) {
      event.preventDefault();
      setAt(found.length === 0 ? 0 : (current + by + found.length) % found.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose(found[current]);
    }
  };
  return (
    <dialog ref={dialog} className="dialog finder" aria-label={t("find.title")} onCancel={(event) => { event.preventDefault(); onClose(); }} onClick={(event) => event.target === dialog.current && onClose()}>
      <label className="finder-box">
        <Search size={18} aria-hidden="true" />
        <input
          id="finder-input"
          type="text"
          role="combobox"
          aria-expanded
          aria-controls="finder-list"
          aria-activedescendant={found[current] ? `find-${current}` : undefined}
          aria-label={t("find.title")}
          placeholder={t("find.placeholder")}
          autoComplete="off"
          autoFocus
          value={query}
          onChange={(event) => { setQuery(event.target.value); setAt(0); }}
          onKeyDown={keys}
        />
      </label>
      <ul ref={list} id="finder-list" role="listbox" aria-label={t("find.title")}>
        {found.map((item, index) => {
          const Icon = item.icon;
          return (
            <li key={item.id} role="presentation">
              {item.kind !== found[index - 1]?.kind && <p className="finder-kind" aria-hidden="true">{t(`find.${item.kind}`)}</p>}
              <div id={`find-${index}`} role="option" aria-selected={index === current} onPointerMove={() => setAt(index)} onClick={() => choose(item)}>
                <Icon size={16} aria-hidden="true" />
                <span className="finder-title">{item.title}</span>
                <span className="hint finder-hint">{item.hint}</span>
                {item.status && <StatusChip status={item.status} />}
              </div>
            </li>
          );
        })}
      </ul>
      {found.length === 0 && <p className="hint finder-none" role="status">{t("find.none", { query: query.trim() })}</p>}
    </dialog>
  );
}

/** Mounted once; opens with Ctrl+K anywhere, or from the search button. */
export function Finder() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.code !== "KeyK") return;
      event.preventDefault();
      // A question that waits for an answer stays in front.
      if (!document.querySelector("dialog[open]:not(.finder)")) setOpen((value) => !value);
    };
    const asked = () => setOpen(true);
    window.addEventListener("keydown", keys);
    window.addEventListener(OPEN_FINDER, asked);
    return () => {
      window.removeEventListener("keydown", keys);
      window.removeEventListener(OPEN_FINDER, asked);
    };
  }, []);
  return open ? <FinderDialog onClose={() => setOpen(false)} /> : null;
}

const OPEN_FINDER = "noah:find";
export const openFinder = () => window.dispatchEvent(new Event(OPEN_FINDER));
