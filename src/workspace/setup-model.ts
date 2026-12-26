/** What the setup window starts from, and what it saves; kept apart from the screen so it can be tested. */
import type { AccountChoice } from "../bindings/AccountChoice";
import type { AccountRef } from "../bindings/AccountRef";
import type { ProjectInfo } from "../bindings/ProjectInfo";
import type { ProjectSetup } from "../bindings/ProjectSetup";
import type { ProviderId } from "../bindings/ProviderId";
import type { SetupInfo } from "../bindings/SetupInfo";

export const accountKey = (account: AccountRef): string => `${account.providerId}/${account.accountId}`;
export const refOf = ({ providerId, accountId }: AccountRef): AccountRef => ({ providerId, accountId });

/** Installed, and not known to be signed out. */
export const usable = (choice: AccountChoice): boolean => choice.installed && choice.signedIn !== false;

/** The account that manages by default: the one in use for the Orchestrator's CLI, else the first that can work. */
export function defaultManager(choices: readonly AccountChoice[], orchestrator: ProviderId): AccountRef {
  const ready = choices.filter(usable);
  const best = ready.find((choice) => choice.active && choice.providerId === orchestrator) ?? ready.find((choice) => choice.active) ?? ready[0];
  return best ? refOf(best) : { providerId: orchestrator, accountId: "default" };
}

/** The accounts that help by default: the one in use of each CLI that can work. */
export function defaultHelpers(choices: readonly AccountChoice[]): AccountRef[] {
  return choices.filter((choice) => choice.active && usable(choice)).map(refOf);
}

/** A saved setup as it is; one from another PC without its accounts, which are that PC's own. */
export function startingSetup(info: SetupInfo, choices: readonly AccountChoice[], orchestrator: ProviderId): ProjectSetup {
  const known = new Set(choices.map(accountKey));
  const own = { manager: defaultManager(choices, orchestrator), helpers: defaultHelpers(choices), modelId: "auto" };
  if (info.setup) {
    const manager = known.has(accountKey(info.setup.manager)) ? { manager: info.setup.manager, modelId: info.setup.modelId } : { manager: own.manager, modelId: "auto" };
    return { ...info.setup, ...manager, helpers: info.setup.helpers.filter((helper) => known.has(accountKey(helper))) };
  }
  if (info.suggested) return { ...info.suggested, ...own };
  return { about: "", doneWhen: "", projects: [], keepOut: [], untilDone: true, askEveryTime: false, ...own };
}

/** Which projects are ticked. An empty list means the whole folder, also what is added to it later. */
export function tickedProjects(setup: ProjectSetup, found: readonly ProjectInfo[]): Set<string> {
  const paths = found.map((project) => project.path);
  return new Set(setup.projects.length === 0 ? paths : paths.filter((path) => setup.projects.includes(path)));
}

export function projectsToSave(ticked: ReadonlySet<string>, found: readonly ProjectInfo[]): string[] {
  const chosen = found.map((project) => project.path).filter((path) => ticked.has(path));
  return chosen.length === found.length ? [] : chosen;
}

/** One path on each line, or with commas between. */
export function pathsOf(text: string): string[] {
  const paths = text.split(/[\n,]/).map((path) => path.trim().replaceAll("\\", "/")).filter((path) => path !== "");
  return [...new Set(paths)];
}
