/** The pages of an open project: the same names and icons in the menu, the finder and the headings. */
import { BookOpen, ChartColumn, FileDiff, History, House, ListChecks, Network, type LucideIcon } from "lucide-react";
import { t } from "../i18n";
import type { ProjectView } from "../state/store";

export const VIEW_ICON: Record<ProjectView, LucideIcon> = {
  overview: House,
  workflow: Network,
  tasks: ListChecks,
  history: History,
  files: FileDiff,
  knowledge: BookOpen,
  usage: ChartColumn,
};

export const viewName = (view: ProjectView): string => t(`view.${view}`);
/** Where there is room for a word only. */
export const viewShort = (view: ProjectView): string => (view === "files" ? t("view.filesShort") : viewName(view));
export const viewAbout = (view: ProjectView): string => t(`view.${view}About`);
