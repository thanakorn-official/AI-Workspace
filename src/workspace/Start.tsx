/** The three steps from a new window to the first run, each with its own state: an account, a folder, a task. */
import { Moai } from "@noah/ui";
import { Check, FolderPlus, KeyRound, Play } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { api } from "../api";
import type { AccountChoice } from "../bindings/AccountChoice";
import type { ProjectRow } from "../bindings/ProjectRow";
import { t } from "../i18n";
import { attempt, go, openProject, pickProject } from "../state/store";
import { ProviderIcon, providerName } from "../ui/common";
import { usable } from "./setup-model";
import { startSteps } from "./start-model";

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

interface StepProps {
  number: number;
  state: "done" | "now" | "later";
  title: string;
  children: ReactNode;
}

function Step({ number, state, title, children }: StepProps) {
  return (
    <li data-state={state} aria-current={state === "now" ? "step" : undefined}>
      <span className="start-number">
        {state === "done" ? <Check size={20} aria-label={t("start.done")} /> : number}
      </span>
      <h2>{title}</h2>
      {children}
    </li>
  );
}

export function Start({ projects, runs }: { projects: readonly ProjectRow[]; runs: number }) {
  const ready = useReadyAccounts();
  const [account, folder, task] = startSteps(ready && ready.length, projects.length, runs);
  const newest = [...projects].sort((a, b) => (b.lastOpenedAt ?? b.addedAt).localeCompare(a.lastOpenedAt ?? a.addedAt))[0];
  const button = (state: StepProps["state"]) => (state === "now" ? "button-primary" : undefined);
  return (
    <section className="start" aria-labelledby="start-title">
      <header>
        <Moai of="workspace" size={112} />
        <div>
          <h1 id="start-title">{t("start.title")}</h1>
          <p>{t("start.lead")}</p>
        </div>
      </header>
      <ol>
        <Step number={1} state={account} title={t("start.account")}>
          {ready === null ? <p role="status">{t("start.checking")}</p> : ready.length === 0 ? <p>{t("start.accountHint")}</p> : (
            <ul className="start-accounts">
              {ready.map((choice) => <li key={`${choice.providerId}/${choice.accountId}`}><ProviderIcon provider={choice.providerId} />{providerName(choice.providerId)} {choice.name}</li>)}
            </ul>
          )}
          <button type="button" id="start-account" className={button(account)} onClick={() => go("accounts")}>
            <KeyRound size={16} aria-hidden="true" />{t(account === "done" ? "start.accountMore" : "start.accountButton")}
          </button>
        </Step>
        <Step number={2} state={folder} title={t("start.folder")}>
          <p>{newest ? t("start.folderDone", { count: projects.length }) : t("start.folderHint")}</p>
          <button type="button" id="start-folder" className={button(folder)} onClick={() => void pickProject()}>
            <FolderPlus size={16} aria-hidden="true" />{t(newest ? "workspace.addFolder" : "workspace.chooseFolder")}
          </button>
        </Step>
        <Step number={3} state={task} title={t("start.task")}>
          <p>{t("start.taskHint")}</p>
          <button type="button" id="start-task" className={button(task)} disabled={!newest} onClick={() => newest && void openProject(newest.path)}>
            <Play size={16} aria-hidden="true" />{t("start.taskButton")}
          </button>
        </Step>
      </ol>
      <p className="start-safe">{t("start.safe")}</p>
    </section>
  );
}
