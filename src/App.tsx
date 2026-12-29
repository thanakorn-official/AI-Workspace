/** The window: a rail with the pages, the open page, the floating Instant Chat and a notice line for results and errors. */
import { Mark } from "@noah/ui";
import { ArrowLeft, Bot, ChartColumn, FolderKanban, KeyRound, Laptop, Maximize2, MessageCircle, Settings, Users, Workflow, X } from "lucide-react";
import { useEffect } from "react";
import { AccountsPage } from "./accounts/AccountsPage";
import { AgentsPage } from "./agents/AgentsPage";
import { t } from "./i18n";
import { PcsPage } from "./pcs/PcsPage";
import { ClashDialog } from "./pcs/SyncBar";
import { SettingsPage } from "./settings/SettingsPage";
import { dismissNotice, go, NONE, openAgentsTab, openView, openWorkspaceHome, setChatOpen, useStore } from "./state/store";
import { TokensPage } from "./tokens/TokensPage";
import { ChatPage } from "./workspace/ChatPage";
import { Finder } from "./workspace/Finder";
import { projectName } from "./workspace/Home";
import { ChatPanel, useChatShare } from "./workspace/ChatPanel";
import { ProjectRail } from "./workspace/ProjectRail";
import { WorkspacePage } from "./workspace/Workspace";

type NavItem = "workspace" | "pcs" | "chat" | "agents" | "teams" | "workflows" | "accounts" | "tokens" | "settings";

/** Where the work is, then who does it. */
const GROUPS: Array<{ name: "work" | "team"; items: Array<{ item: NavItem; icon: typeof Bot }> }> = [
  {
    name: "work",
    items: [
      { item: "workspace", icon: FolderKanban },
      { item: "pcs", icon: Laptop },
      { item: "chat", icon: MessageCircle },
    ],
  },
  {
    name: "team",
    items: [
      { item: "accounts", icon: KeyRound },
      { item: "agents", icon: Bot },
      { item: "teams", icon: Users },
      { item: "workflows", icon: Workflow },
      { item: "tokens", icon: ChartColumn },
    ],
  },
];

function open(item: NavItem) {
  if (item === "agents" || item === "teams" || item === "workflows") {
    go("agents");
    openAgentsTab(item);
  } else if (item === "workspace") {
    openWorkspaceHome();
  } else {
    go(item);
  }
}

const LABEL: Record<NavItem, () => string> = {
  workspace: () => t("nav.workspace"),
  pcs: () => t("nav.pcs"),
  chat: () => t("nav.chat"),
  agents: () => t("nav.agents"),
  teams: () => t("nav.teams"),
  workflows: () => t("wf.tab"),
  accounts: () => t("nav.accounts"),
  tokens: () => t("tokens.title"),
  settings: () => t("nav.settings"),
};

function Notice() {
  const notice = useStore((state) => state.notice);
  useEffect(() => {
    if (notice?.kind !== "info") return;
    const timer = window.setTimeout(dismissNotice, 5_000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  if (!notice) return null;
  return (
    <div className="notice" data-tone={notice.kind} role={notice.kind === "error" ? "alert" : "status"}>
      <p>{notice.text}</p>
      <button type="button" className="icon-button" onClick={dismissNotice} aria-label={t("common.close")}><X size={15} aria-hidden="true" /></button>
    </div>
  );
}

/** Instant Chat in a window above the page, opened from the logo; the same chat as the Chat page. */
function FloatingChat() {
  const open = useStore((state) => state.chatOpen);
  const page = useStore((state) => state.page);
  useEffect(() => {
    if (!open) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") setChatOpen(false);
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [open]);
  const [share] = useChatShare();
  const about = useStore((state) => state.project);
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  if (!open || page === "chat") return null;
  return (
    <aside className="floating-chat" id="floating-chat" role="dialog" aria-label={t("chatpage.title")}>
      <header>
        <h2>{t("chatpage.title")}</h2>
        <span className="hint floating-chat-about">{about ? projectName(projects, about) : ""}</span>
        <button type="button" className="icon-button" onClick={() => go("chat")} title={t("chatpage.expand")} aria-label={t("chatpage.expand")}><Maximize2 size={15} aria-hidden="true" /></button>
        <button type="button" className="icon-button" onClick={() => setChatOpen(false)} aria-label={t("common.close")}><X size={15} aria-hidden="true" /></button>
      </header>
      <ChatPanel share={share} />
    </aside>
  );
}

/** The program's own pages. An open project has a menu of its own (`ProjectRail`), and a way back to it here. */
function MainRail() {
  const page = useStore((state) => state.page);
  const chatOpen = useStore((state) => state.chatOpen);
  const agentsTab = useStore((state) => state.agentsTab);
  const project = useStore((state) => (state.inProject ? state.project : null));
  const view = useStore((state) => state.view);
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const current: NavItem = page === "agents" ? agentsTab : page;
  return (
    <nav className="rail" aria-label={t("nav.label")}>
      <button
        type="button"
        className="logo-button"
        aria-expanded={chatOpen && page !== "chat"}
        aria-controls="floating-chat"
        aria-label={t("chatpage.toggle")}
        title={t("chatpage.toggle")}
        onClick={() => (page === "chat" ? undefined : setChatOpen(!chatOpen))}
      >
        <Mark of="workspace" size={32} />
        <span className="wordmark">AI Workspace</span>
      </button>
      {project && (
        <button type="button" id="back-to-project" className="rail-return" title={t("rail.return", { name: projectName(projects, project) })} onClick={() => openView(view)}>
          <ArrowLeft size={17} aria-hidden="true" />
          <span>{t("rail.return", { name: projectName(projects, project) })}</span>
        </button>
      )}
      {GROUPS.map(({ name, items }) => (
        <ul key={name} aria-label={t(`nav.${name}`)}>
          <li className="rail-heading" aria-hidden="true">{t(`nav.${name}`)}</li>
          {items.map(({ item, icon: Icon }) => (
            <li key={item}>
              <button type="button" data-page={item} title={LABEL[item]()} aria-current={current === item ? "page" : undefined} onClick={() => open(item)}>
                <Icon size={17} aria-hidden="true" />
                <span>{LABEL[item]()}</span>
              </button>
            </li>
          ))}
        </ul>
      ))}
      <ul className="rail-end">
        <li>
          <button type="button" data-page="settings" title={LABEL.settings()} aria-current={current === "settings" ? "page" : undefined} onClick={() => open("settings")}>
            <Settings size={17} aria-hidden="true" />
            <span>{LABEL.settings()}</span>
          </button>
        </li>
      </ul>
    </nav>
  );
}

export function App() {
  const page = useStore((state) => state.page);
  const loadError = useStore((state) => state.loadError);
  const project = useStore((state) => (state.inProject && state.page === "workspace" ? state.project : null));
  // Re-render every page in the new language.
  const language = useStore((state) => state.language);

  return (
    <div className="app" key={language}>
      {project ? <ProjectRail project={project} /> : <MainRail />}
      <main className="page-host">
        {loadError ? (
          <div className="fatal" role="alert">
            <h1>{t("error.title")}</h1>
            <p>{t("error.load", { message: loadError })}</p>
          </div>
        ) : page === "workspace" ? (
          <WorkspacePage />
        ) : page === "pcs" ? (
          <PcsPage />
        ) : page === "chat" ? (
          <ChatPage />
        ) : page === "agents" ? (
          <AgentsPage />
        ) : page === "accounts" ? (
          <AccountsPage />
        ) : page === "tokens" ? (
          <TokensPage />
        ) : (
          <SettingsPage />
        )}
      </main>
      <FloatingChat />
      <Finder />
      <ClashDialog />
      <Notice />
    </div>
  );
}
