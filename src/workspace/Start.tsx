/** The three steps from a new window to the first run, each with its own state: an account, a folder, a task. */
import { Button, Moai } from "@noah/ui";
import { Check, FolderPlus, KeyRound, Play } from "@noah/ui/signs";
import { workspace as statue } from "@noah/ui/statues/workspace";
import { useEffect, useState, type ReactNode } from "react";
import { api } from "../api";
import type { AccountChoice } from "../bindings/AccountChoice";
import type { ProjectRow } from "../bindings/ProjectRow";
import { t } from "../i18n";
import { attempt, go, openProject, pickProject } from "../state/store";
import { ProviderLogo, providerName } from "../ui/common";
import { usable } from "./setup-model";
import { startSteps, type StepState } from "./start-model";

/** The accounts that can work. Null until it is known; looked up again when the user comes back from signing in. */
function useReadyAccounts(): AccountChoice[] | null {
  const [ready, setReady] = useState<AccountChoice[] | null>(null);
  useEffect(() => {
    let current = true;
    const look = async () => {
      const found = await attempt(() => api.accountChoices(true));
      if (current && found) setReady(found.filter(usable));
    };
    const again = () => void look();
    void look();
    window.addEventListener("focus", again);
    return () => {
      current = false;
      window.removeEventListener("focus", again);
    };
  }, []);
  return ready;
}

function Step({ number, state, title, children, button }: { number: number; state: StepState; title: string; children: ReactNode; button: ReactNode }) {
  return (
    <li data-state={state} aria-current={state === "now" ? "step" : undefined}>
      <b>{state === "done" ? <Check size={18} aria-label={t("start.done")} /> : number}</b>
      <div><h3>{title}</h3>{children}</div>
      {button}
    </li>
  );
}

export function Start({ projects, runs }: { projects: readonly ProjectRow[]; runs: number }) {
  const ready = useReadyAccounts();
  const [account, folder, task] = startSteps(ready && ready.length, projects.length, runs);
  const newest = [...projects].sort((a, b) => (b.lastOpenedAt ?? b.addedAt).localeCompare(a.lastOpenedAt ?? a.addedAt))[0];
  const kind = (state: StepState) => (state === "now" ? "primary" : "plain");
  return (
    <section className="start" aria-labelledby="start-title">
      <header>
        <div><h2 id="start-title">{t("start.title")}</h2><p>{t("start.lead")}</p></div>
        <Moai of={statue} unit="clamp(36px, 8cqi, 62px)" />
      </header>
      <ol>
        <Step number={1} state={account} title={t("start.account")} button={<Button id="start-account" kind={kind(account)} icon={KeyRound} onClick={() => go("accounts")}>{t(account === "done" ? "start.accountMore" : "start.accountButton")}</Button>}>
          {ready === null ? <p role="status">{t("start.checking")}</p> : ready.length === 0 ? <p>{t("start.accountHint")}</p> : (
            <ul>{ready.map((choice) => <li key={`${choice.providerId}/${choice.accountId}`} className="with-logo"><ProviderLogo provider={choice.providerId} />{providerName(choice.providerId)} {choice.name}</li>)}</ul>
          )}
        </Step>
        <Step number={2} state={folder} title={t("start.folder")} button={<Button id="start-folder" kind={kind(folder)} icon={FolderPlus} onClick={() => void pickProject()}>{t(newest ? "workspace.addFolder" : "workspace.chooseFolder")}</Button>}>
          <p>{newest ? t("start.folderDone", { count: projects.length }) : t("start.folderHint")}</p>
        </Step>
        <Step number={3} state={task} title={t("start.task")} button={<Button id="start-task" kind={kind(task)} icon={Play} disabled={!newest} onClick={() => newest && openProject(newest.path)}>{t("start.taskButton")}</Button>}>
          <p>{t("start.taskHint")}</p>
        </Step>
      </ol>
      <p className="start-safe">{t("start.safe")}</p>
    </section>
  );
}
