/** Instant Chat as a page of its own: pick a project and ask about it. In an open project the same chat opens beside it. */
import { Button, Page, Select } from "@noah/ui";
import { SquareArrowOutUpRight } from "@noah/ui/signs";
import { t } from "../i18n";
import { NONE, openNoahProgram, selectProject, useStore } from "../state/store";
import { ChatPanel, NewChat } from "./ChatPanel";
import { projectName } from "./names";

export function ChatPage() {
  const project = useStore((state) => state.project);
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  return (
    <Page fill title={t("chatpage.title")} lead={t("chatpage.intro")} actions={project && <>
      <Select bare name="project" label={t("workspace.project")} value={project} options={projects.map(({ path }) => [path, projectName(projects, path)] as const)} onPick={(path) => void selectProject(path)} />
      <NewChat />
      <Button short icon={SquareArrowOutUpRight} title={t("chat.openChatHint")} onClick={() => void openNoahProgram("chat")}>{t("chat.openChat")}</Button>
    </>}>
      <ChatPanel />
    </Page>
  );
}
