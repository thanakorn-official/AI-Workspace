/** The program's own pages, outside any project: the same names and icons in the menu and in the finder. */
import { Bot, ChartColumn, FolderKanban, KeyRound, Laptop, MessageCircleQuestionMark, Settings, type LucideIcon } from "lucide-react";
import type { MessageKey } from "./i18n";
import { go, goHome, openAgents, type Page } from "./state/store";

export interface MenuPage { id: Page; name: MessageKey; short: MessageKey; about?: MessageKey; icon: LucideIcon; open: () => void }

export const MENU: readonly MenuPage[] = [
  { id: "workspace", name: "nav.workspace", short: "nav.workspace", about: "home.intro", icon: FolderKanban, open: goHome },
  { id: "chat", name: "nav.chat", short: "nav.chatShort", icon: MessageCircleQuestionMark, open: () => go("chat") },
  { id: "agents", name: "nav.team", short: "nav.teamShort", about: "nav.teamAbout", icon: Bot, open: () => openAgents() },
  { id: "accounts", name: "nav.accounts", short: "nav.accountsShort", icon: KeyRound, open: () => go("accounts") },
  { id: "tokens", name: "tokens.title", short: "tokens.short", about: "tokens.about", icon: ChartColumn, open: () => go("tokens") },
  { id: "pcs", name: "nav.pcs", short: "nav.pcsShort", icon: Laptop, open: () => go("pcs") },
  { id: "settings", name: "nav.settings", short: "nav.settings", icon: Settings, open: () => go("settings") },
];
