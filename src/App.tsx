/** The window: where one can go, the open page, what is picked or asked beside it, and what is said over it. */
import { Empty, Finder, IconButton, Moai, Shell, Side, Toasts, type Place } from "@noah/ui";
import { Maximize2, OctagonAlert, Search } from "@noah/ui/signs";
import { workspace as statue } from "@noah/ui/statues/workspace";
import { useCallback, useEffect, useState } from "react";
import { AccountsPage } from "./accounts/AccountsPage";
import { AgentsPage } from "./agents/AgentsPage";
import { useFound } from "./found";
import { t } from "./i18n";
import { MENU } from "./menu";
import { PcsPage } from "./pcs/PcsPage";
import { ClashDialog } from "./pcs/Sync";
import { SettingsPage } from "./settings/SettingsPage";
import { dropToast, go, openView, PROJECT_VIEWS, setChatOpen, useStore, type Page, type ProjectView } from "./state/store";
import { TokensPage } from "./tokens/TokensPage";
import { LeaveDialog } from "./ui/useUnsaved";
import { ChatPage } from "./workspace/ChatPage";
import { ChatPanel, NewChat } from "./workspace/ChatPanel";
import { Details } from "./workspace/Details";
import { useFixes } from "./workspace/Fixes";
import { Home } from "./workspace/Home";
import { phaseOf } from "./workspace/progress-model";
import { BackToProject, ProjectHead } from "./workspace/ProjectHead";
import type { SetupRequest } from "./workspace/SetupDialog";
import { VIEW_ICON, viewName, viewShort } from "./workspace/views";
import { askSetup, WorkspacePage } from "./workspace/Workspace";

/** A page of the program, or one of the open project. */
type Spot = Page | ProjectView;
const isView = (spot: Spot): spot is ProjectView => (PROJECT_VIEWS as readonly string[]).includes(spot);

const place = (id: Page): Place<Spot> => {
  const page = MENU.find((item) => item.id === id)!;
  return { id, name: t(page.name), short: t(page.short), icon: page.icon };
};

/** The pages of the open project, with what waits on them. */
function useProjectPlaces(): Place<Spot>[] {
  const fixes = useFixes().length;
  const tasks = useStore((state) => state.detail?.tasks.length ?? 0);
  const done = useStore((state) => state.detail?.tasks.filter((task) => ["passed", "skipped"].includes(phaseOf(task.status))).length ?? 0);
  const opened = useStore((state) => state.opened.filter((one) => one.project === state.project).length);
  return PROJECT_VIEWS.map((view) => ({
    id: view, name: viewName(view), short: viewShort(view), icon: VIEW_ICON[view],
    ...(view === "overview" && { count: fixes, counted: t("fix.count", { count: fixes }), tone: "warn" as const }),
    ...(view === "programs" && { count: opened, counted: t("programs.count", { count: opened }) }),
    ...(view === "tasks" && tasks > 0 && { note: `${done}/${tasks}` }),
  }));
}

/** Ctrl+K, from anywhere in the window. */
function Find({ onSetup }: { onSetup: (project: string) => void }) {
  const [open, setOpen] = useState(false);
  const found = useFound(onSetup);
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.code !== "KeyK") return;
      event.preventDefault();
      // A question that waits for an answer stays in front.
      if (!document.querySelector("dialog[open]")) setOpen(true);
    };
    const asked = () => setOpen(true);
    window.addEventListener("keydown", keys);
    window.addEventListener(FIND, asked);
    return () => {
      window.removeEventListener("keydown", keys);
      window.removeEventListener(FIND, asked);
    };
  }, []);
  return open ? <Finder items={found} label={t("find.placeholder")} nothing={t("find.nothing")} onClose={() => setOpen(false)} /> : null;
}
const FIND = "noah:find";

export function App() {
  const page = useStore((state) => state.page);
  const loadError = useStore((state) => state.loadError);
  const open = useStore((state) => (state.inProject ? state.project : null));
  const view = useStore((state) => state.view);
  const picked = useStore((state) => state.picked);
  const chatOpen = useStore((state) => state.chatOpen);
  const toasts = useStore((state) => state.toasts);
  // Every page is drawn again in the new language.
  const language = useStore((state) => state.language);
  const [asking, setAsking] = useState<SetupRequest | null>(null);
  const setup = useCallback((project: string) => void askSetup(project, (request) => { openView("overview"); setAsking(request); }), []);
  const views = useProjectPlaces();
  const inside = page === "workspace" ? open : null;
  const main = MENU.filter(({ id }) => id !== "settings").map(({ id }) => place(id));

  return (
    <div className="app" key={language}>
      <Shell<Spot> brand={<><Moai of={statue} size={38} /><span>AI Workspace</span></>} label={t("nav.label")} skip={t("nav.skip")} more={t("nav.more")}
        search={{ name: t("find.title"), keys: "Ctrl K", icon: Search, run: () => window.dispatchEvent(new Event(FIND)) }}
        head={inside ? <ProjectHead project={inside} /> : open && <BackToProject project={open} />}
        places={inside ? views : main} foot={inside ? [place("agents"), place("accounts"), place("settings")] : [place("settings")]}
        at={inside ? view : page} onGo={(to) => (isView(to) ? openView(to) : MENU.find(({ id }) => id === to)?.open())}>
        {loadError ? <Empty picture={<OctagonAlert size={28} aria-hidden="true" />} title={t("error.title")} text={t("error.load", { message: loadError })} />
          : page === "workspace" ? (inside ? <WorkspacePage key={inside} project={inside} asking={asking} onAsk={setAsking} /> : <Home />)
          : page === "pcs" ? <PcsPage />
          : page === "chat" ? <ChatPage />
          : page === "agents" ? <AgentsPage />
          : page === "accounts" ? <AccountsPage />
          : page === "tokens" ? <TokensPage />
          : <SettingsPage />}
        {inside && picked !== null && <Details picked={picked} />}
        {inside && chatOpen && (
          <Side room of="chat" title={t("chatpage.ask")} close={{ name: t("chatpage.close"), run: () => setChatOpen(false) }} actions={<><NewChat bare /><IconButton small kind="quiet" icon={Maximize2} name={t("chatpage.expand")} onClick={() => go("chat")} /></>}>
            <ChatPanel />
          </Side>
        )}
      </Shell>
      <Find onSetup={setup} />
      <ClashDialog />
      <LeaveDialog />
      <Toasts toasts={toasts} closeName={t("common.close")} onDrop={dropToast} />
    </div>
  );
}
