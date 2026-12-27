/** What the pull button shows and says; kept apart from the screen so it can be tested. */
import type { Pcs } from "../bindings/Pcs";
import type { PcStanding } from "../bindings/PcStanding";
import type { ProjectSharing } from "../bindings/ProjectSharing";
import type { PullResult } from "../bindings/PullResult";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";

/**
 * off: this PC is not connected to others. private: this project is not shared. alone: no other PC that has
 * it is there. news: another PC has something new. same / ours: nothing to pull. problem: no PC could be compared.
 */
export type SyncState = "off" | "private" | "alone" | "news" | "same" | "ours" | "problem";

export function syncState(pcs: Pcs | null, sharing: ProjectSharing | null): SyncState | null {
  if (!pcs) return null;
  if (pcs.cast !== "on") return "off";
  if (!sharing) return null;
  if (!sharing.shared) return "private";
  if (sharing.pcs.length === 0) return "alone";
  const has = (standing: PcStanding["standing"]) => sharing.pcs.some((pc) => pc.standing === standing);
  if (has("theirs")) return "news";
  if (has("ours")) return "ours";
  return has("same") ? "same" : "problem";
}

/** The PCs a state is about, by name. */
export function namesOf(sharing: ProjectSharing | null, standing: PcStanding["standing"]): string {
  return (sharing?.pcs ?? []).filter((pc) => pc.standing === standing).map((pc) => pc.pc.name).join(", ");
}

/** One pull in words: what came, then what the user should know about it. */
export function pullSummary(result: PullResult): { kind: "info" | "error"; text: string } {
  const said: string[] = [];
  for (const pull of result.pulled) {
    const files = pull.parts.reduce((sum, part) => sum + part.files, 0);
    const commits = pull.parts.reduce((sum, part) => sum + part.commits, 0);
    said.push(t(commits > 0 ? "sync.pulledCommits" : "sync.pulled", { pc: pull.pc, files, commits }));
    const named = (parts: typeof pull.parts) => parts.map((part) => part.path || t("git.folderItself")).join(", ");
    const apart = pull.parts.filter((part) => part.apart);
    if (apart.length > 0) said.push(t("sync.apart", { projects: named(apart) }));
    const skipped = pull.parts.filter((part) => part.skipped);
    if (skipped.length > 0) said.push(t("sync.skipped", { projects: named(skipped) }));
  }
  // "PC: why" from Rust, with the reason in the window's language.
  for (const problem of result.problems) {
    const [, pc = "", why = problem] = /^([^:]+): (.+)$/s.exec(problem) ?? [];
    said.push(pc ? `${pc}: ${rustText(why)}` : rustText(why));
  }
  if (said.length === 0) said.push(t("sync.nothingNew"));
  return { kind: result.pulled.length === 0 && result.problems.length > 0 ? "error" : "info", text: said.join(" ") };
}
