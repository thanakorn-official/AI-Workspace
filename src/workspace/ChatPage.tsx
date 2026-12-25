/** Instant Chat as a page of its own: pick a project and ask about it. The same chat opens floating from the logo. */
import { MessageCircle } from "lucide-react";
import { t } from "../i18n";
import { openNoahProgram, selectProject, useStore, NONE } from "../state/store";
import { ChatPanel, useChatShare } from "./ChatPanel";
import { projectName } from "./Home";
import { Select } from "../ui/Select";

export function ChatPage() {
  const project = useStore((state) => state.project);
  const [share, setShare] = useChatShare();
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  return (
    <div className="page chat-page">
      <header className="chat-page-head">
        <div className="chat-title-row">
          <h1>{t("chatpage.title")}</h1>
          {project && (
            <label className="chat-project">
              <span className="visually-hidden">{t("workspace.project")}</span>
              <Select value={project} onChange={(event) => void selectProject(event.target.value)}>
                {projects.map((item) => <option key={item.path} value={item.path}>{projectName(projects, item.path)}</option>)}
              </Select>
            </label>
          )}
          <span className="spacer" />
          <button type="button" className="chat-elsewhere" onClick={() => void openNoahProgram("chat")}><MessageCircle size={15} aria-hidden="true" />{t("chat.openChat")}</button>
        </div>
        <p className="hint">{t("chatpage.intro")}</p>
      </header>
      <div className="chat-page-body">
        <ChatPanel share={share} onShare={setShare} picker />
      </div>
    </div>
  );
}
