/** The menu of an open project. It takes the place of the main one, whose pages stay a click away below. */
import { Mark } from "@noah/ui";
import { ArrowLeft, Bot, Check, ChevronsUpDown, Folder, KeyRound, MessageCircle, Settings } from "lucide-react";
import { useMemo } from "react";
import { t } from "../i18n";
import { go, openAgentsTab, openProject, openView, openWorkspaceHome, PROJECT_VIEWS, setChatOpen, useStore, NONE } from "../state/store";
import { Popover } from "../ui/Popover";
import { fixesOf } from "./fix-model";
import { projectName } from "./Home";
import { phaseOf } from "./progress-model";
import { VIEW_ICON, viewAbout, viewName } from "./views";

function Switcher({ project }: { project: string }) {
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const name = projectName(projects, project);
  return (
    <Popover
      id="project-switch"
      className="project-switch"
      label={t("rail.switch", { name })}
      side="left"
      face={<><Folder size={17} aria-hidden="true" /><span>{name}</span><ChevronsUpDown size={14} aria-hidden="true" /></>}
    >
      {(close) => (
        <ul className="menu" aria-label={t("home.title")}>
          {projects.map(({ path }) => (
            <li key={path}>
              <button type="button" aria-current={path === project || undefined} title={path} onClick={() => { close(); if (path !== project) void openProject(path); }}>
                {path === project ? <Check size={15} aria-hidden="true" /> : <Folder size={15} aria-hidden="true" />}
                <span>{projectName(projects, path)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Popover>
  );
}

export function ProjectRail({ project }: { project: string }) {
  const view = useStore((state) => state.view);
  const chatOpen = useStore((state) => state.chatOpen);
  const detail = useStore((state) => state.detail);
  const engineProblem = useStore((state) => state.overview?.engineProblem ?? null);
  const fixes = useMemo(() => fixesOf(detail, engineProblem).length, [detail, engineProblem]);
  const tasks = detail?.tasks ?? NONE;
  const done = tasks.filter((task) => ["passed", "skipped"].includes(phaseOf(task.status))).length;
  const others = [
    { item: "chat", icon: MessageCircle, name: t("nav.chat"), open: () => go("chat") },
    { item: "agents", icon: Bot, name: t("rail.team"), open: () => { go("agents"); openAgentsTab("agents"); } },
    { item: "accounts", icon: KeyRound, name: t("nav.accounts"), open: () => go("accounts") },
    { item: "settings", icon: Settings, name: t("nav.settings"), open: () => go("settings") },
  ];
  return (
    <nav className="rail" data-of="project" aria-label={t("workspace.tabsLabel")}>
      <button type="button" className="logo-button" aria-expanded={chatOpen} aria-controls="floating-chat" aria-label={t("chatpage.toggle")} title={t("chatpage.toggle")} onClick={() => setChatOpen(!chatOpen)}>
        <Mark of="workspace" size={32} />
        <span className="wordmark">AI Workspace</span>
      </button>
      <ul>
        <li>
          <button type="button" data-page="workspace" title={t("rail.back")} onClick={openWorkspaceHome}><ArrowLeft size={17} aria-hidden="true" /><span>{t("rail.back")}</span></button>
        </li>
        <li><Switcher project={project} /></li>
      </ul>
      <ul className="rail-views">
        {PROJECT_VIEWS.map((item) => {
          const Icon = VIEW_ICON[item];
          return (
            <li key={item}>
              <button type="button" id={`view-${item}`} title={`${viewName(item)}: ${viewAbout(item)}`} aria-current={view === item ? "page" : undefined} onClick={() => openView(item)}>
                <Icon size={17} aria-hidden="true" />
                <span>{viewName(item)}</span>
                {item === "tasks" && tasks.length > 0 && <small className="rail-count">{done}/{tasks.length}</small>}
                {item === "overview" && fixes > 0 && <small className="rail-count" data-tone="danger" aria-label={t("fix.count", { count: fixes })}>{fixes}</small>}
              </button>
            </li>
          );
        })}
      </ul>
      <ul className="rail-end" aria-label={t("rail.others")}>
        {others.map(({ item, icon: Icon, name, open }) => (
          <li key={item}><button type="button" data-page={item} title={name} onClick={open}><Icon size={17} aria-hidden="true" /><span>{name}</span></button></li>
        ))}
      </ul>
    </nav>
  );
}
