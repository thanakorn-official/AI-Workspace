/** The window: a rail with the pages, the open page, the floating Instant Chat and a notice line for results and errors. */
import { Moai } from "@noah/ui";
import { Bot, ChartColumn, LayoutDashboard, Maximize2, MessageCircle, Settings, Users, Workflow, X } from "lucide-react";
import { useEffect } from "react";
import { AgentsPage } from "./agents/AgentsPage";
import { t } from "./i18n";
import { SettingsPage } from "./settings/SettingsPage";
import { dismissNotice, go, NONE, openAgentsTab, openWorkspaceHome, setChatOpen, useStore } from "./state/store";
import { TokensPage } from "./tokens/TokensPage";
import { ChatPage } from "./workspace/ChatPage";
import { projectName } from "./workspace/Home";
import { ChatPanel, useChatShare } from "./workspace/ChatPanel";
import { WorkspacePage } from "./workspace/Workspace";

type NavItem = "workspace" | "chat" | "agents" | "teams" | "workflows" | "tokens" | "settings";

const MAIN: Array<{ item: NavItem; icon: typeof Bot }> = [
  { item: "workspace", icon: LayoutDashboard },
  { item: "chat", icon: MessageCircle },
  { item: "tokens", icon: ChartColumn },
];
const SETUP: Array<{ item: NavItem; icon: typeof Bot }> = [
  { item: "agents", icon: Bot },
  { item: "teams", icon: Users },
  { item: "workflows", icon: Workflow },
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
  chat: () => t("nav.chat"),
  agents: () => t("nav.agents"),
  teams: () => t("nav.teams"),
  workflows: () => t("wf.tab"),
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

export function App() {
  const page = useStore((state) => state.page);
  const loadError = useStore((state) => state.loadError);
  const chatOpen = useStore((state) => state.chatOpen);
  const agentsTab = useStore((state) => state.agentsTab);
  const current: NavItem = page === "agents" ? agentsTab : page;
  // Re-render every page in the new language.
  const language = useStore((state) => state.language);

  return (
    <div className="app" key={language}>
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
          <Moai of="workspace" size={34} />
          <span className="wordmark">AI Workspace</span>
        </button>
        {[MAIN, SETUP].map((items, index) => (
          <ul key={index}>
            {index === 1 && <li className="rail-heading" aria-hidden="true">{t("nav.setup")}</li>}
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
      <main className="page-host">
        {loadError ? (
          <div className="fatal" role="alert">
            <h1>{t("error.title")}</h1>
            <p>{t("error.load", { message: loadError })}</p>
          </div>
        ) : page === "workspace" ? (
          <WorkspacePage />
        ) : page === "chat" ? (
          <ChatPage />
        ) : page === "agents" ? (
          <AgentsPage />
        ) : page === "tokens" ? (
          <TokensPage />
        ) : (
          <SettingsPage />
        )}
      </main>
      <FloatingChat />
      <Notice />
    </div>
  );
}
