import { describe, expect, it } from "vitest";
import type { AccountChoice } from "../bindings/AccountChoice";
import type { ProjectInfo } from "../bindings/ProjectInfo";
import type { ProjectSetup } from "../bindings/ProjectSetup";
import { pathsOf, projectsToSave, startingSetup, tickedProjects } from "./setup-model";

const account = (providerId: AccountChoice["providerId"], accountId: string, change: Partial<AccountChoice> = {}): AccountChoice => ({ providerId, accountId, name: accountId, active: true, installed: true, signedIn: true, ...change });
const project = (path: string): ProjectInfo => ({ path, name: path, repo: true, heldBy: null, state: null, problem: null });
const saved: ProjectSetup = { about: "A shop", doneWhen: "", projects: ["api"], keepOut: [], manager: { providerId: "claude_code", accountId: "gone" }, modelId: "big", helpers: [{ providerId: "codex_cli", accountId: "gone" }], untilDone: false, askEveryTime: true };

describe("project setup", () => {
  it("starts from the accounts in use that can work", () => {
    const choices = [account("claude_code", "default", { signedIn: false }), account("claude_code", "a2", { active: false }), account("codex_cli", "default"), account("antigravity", "default", { installed: false })];
    const first = startingSetup({ setup: null, suggested: null, projects: [] }, choices, "claude_code");
    expect(first.manager).toEqual({ providerId: "codex_cli", accountId: "default" });
    expect(first.helpers).toEqual([{ providerId: "codex_cli", accountId: "default" }]);
    expect(first).toMatchObject({ untilDone: true, askEveryTime: false, projects: [], modelId: "auto" });
  });

  it("keeps a saved setup, but not accounts that were removed", () => {
    const choices = [account("claude_code", "default")];
    const again = startingSetup({ setup: saved, suggested: null, projects: [] }, choices, "claude_code");
    expect(again).toMatchObject({ about: "A shop", untilDone: false, askEveryTime: true, projects: ["api"], modelId: "auto", helpers: [] });
    expect(again.manager.accountId).toBe("default");
  });

  it("takes what another PC wrote, with this PC's accounts", () => {
    const here = startingSetup({ setup: null, suggested: saved, projects: [] }, [account("codex_cli", "mine")], "claude_code");
    expect(here).toMatchObject({ about: "A shop", projects: ["api"], modelId: "auto", manager: { accountId: "mine" }, helpers: [{ accountId: "mine" }] });
  });

  it("saves the whole folder as no list, so that new projects count too", () => {
    const found = [project(""), project("api"), project("web")];
    expect([...tickedProjects({ ...saved, projects: [] }, found)]).toEqual(["", "api", "web"]);
    expect([...tickedProjects(saved, found)]).toEqual(["api"]);
    expect(projectsToSave(new Set(["", "api", "web"]), found)).toEqual([]);
    expect(projectsToSave(new Set(["web", "api"]), found)).toEqual(["api", "web"]);
    expect(pathsOf("vendor\\old\n docs/** , .env\n\n.env")).toEqual(["vendor/old", "docs/**", ".env"]);
  });
});
