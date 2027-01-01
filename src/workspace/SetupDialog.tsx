/**
 * Project setup: what the agents have to know before they plan and divide the work themselves. Asked
 * before the first run, or before every run, one step at a time; everything is filled in, so it can be
 * started as it is.
 */
import { Button, Check, Dialog, Hint, Note, Select, Switch, TextArea } from "@noah/ui";
import { Check as Tick, KeyRound, TriangleAlert } from "@noah/ui/signs";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { AccountChoice } from "../bindings/AccountChoice";
import type { ModelInfo } from "../bindings/ModelInfo";
import type { ProjectSetup } from "../bindings/ProjectSetup";
import type { SetupInfo } from "../bindings/SetupInfo";
import { t, type MessageKey } from "../i18n";
import { attempt, getState, notify } from "../state/store";
import { ProviderLogo, modelOptions, providerName } from "../ui/common";
import { accountKey, pathsOf, projectsToSave, refOf, startingSetup, tickedProjects, usable } from "./setup-model";

export interface SetupRequest {
  project: string;
  info: SetupInfo;
  /** Starts the run that waits for the answers; without it the window only saves. */
  start?: () => Promise<unknown>;
  /** Leaves for the AI accounts page, when none can work. */
  toAccounts: () => void;
}

const STEPS: ReadonlyArray<readonly [id: "goal" | "who" | "scope", title: MessageKey]> = [["goal", "setup.goal"], ["who", "setup.who"], ["scope", "setup.scope"]];

const choiceLabel = (choice: AccountChoice) => `${providerName(choice.providerId)} ${choice.name}`;

function accountNote(choice: AccountChoice, checking: boolean): string {
  if (!choice.installed) return t("cli.notInstalled");
  if (choice.signedIn === false) return t("setup.signedOut");
  return checking && choice.signedIn === null ? t("setup.checking") : "";
}

export function SetupDialog({ request, onClose }: { request: SetupRequest; onClose: () => void }) {
  const { project, info, start, toAccounts } = request;
  const [step, setStep] = useState(0);
  const [choices, setChoices] = useState<AccountChoice[] | null>(null);
  const [checking, setChecking] = useState(true);
  const [setup, setSetup] = useState<ProjectSetup | null>(null);
  /** What the user picked stays; until then the defaults follow what the check finds. */
  const picked = useRef(info.setup !== null);
  const [keepOut, setKeepOut] = useState((info.setup ?? info.suggested)?.keepOut.join("\n") ?? "");
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [saving, setSaving] = useState(false);

  // The list comes at once; whether each account is signed in follows a moment later.
  useEffect(() => {
    let current = true;
    const load = async (check: boolean) => {
      const found = await attempt(() => api.accountChoices(check));
      if (!current || !found) return;
      setChoices(found);
      const fresh = startingSetup(info, found, getState().orchestrator?.providerId ?? "claude_code");
      const follow = !picked.current;
      setSetup((before) => (!before ? fresh : follow ? { ...before, manager: fresh.manager, helpers: fresh.helpers } : before));
    };
    void load(false).then(() => load(true)).then(() => current && setChecking(false));
    return () => {
      current = false;
    };
  }, [info]);

  const provider = setup?.manager.providerId;
  useEffect(() => {
    if (!provider) return;
    let current = true;
    setModels([]);
    // Without the list the model can still be left on auto.
    void api.providerModels(provider).then((found) => current && setModels(found), () => undefined);
    return () => {
      current = false;
    };
  }, [provider]);

  const update = (patch: Partial<ProjectSetup>) => setSetup((before) => before && { ...before, ...patch });
  const ticked = setup ? tickedProjects(setup, info.projects) : new Set<string>();
  const toggleProject = (path: string) => {
    const next = new Set(ticked);
    if (!next.delete(path)) next.add(path);
    // Nothing ticked would mean everything, so the last one stays.
    if (next.size > 0) update({ projects: projectsToSave(next, info.projects) });
  };
  const toggleHelper = (choice: AccountChoice) => {
    if (!setup) return;
    picked.current = true;
    const key = accountKey(choice);
    const without = setup.helpers.filter((helper) => accountKey(helper) !== key);
    update({ helpers: without.length < setup.helpers.length ? without : [...setup.helpers, refOf(choice)] });
  };
  const pickManager = (key: string) => {
    const choice = choices?.find((one) => accountKey(one) === key);
    if (!setup || !choice) return;
    picked.current = true;
    update({ manager: refOf(choice), modelId: choice.providerId === setup.manager.providerId ? setup.modelId : "auto" });
  };
  const save = async () => {
    if (!setup || saving) return;
    setSaving(true);
    const saved = await attempt(() => api.saveProjectSetup(project, { ...setup, keepOut: pathsOf(keepOut) }));
    if (saved) {
      if (start) await start();
      else notify("info", t("setup.saved"));
      onClose();
    }
    setSaving(false);
  };
  const nobody = choices !== null && !checking && !choices.some(usable);
  const last = step === STEPS.length - 1;

  return (
    <Dialog title={t(start ? "setup.titleFirst" : "setup.title")} text={t(info.suggested ? "setup.introSuggested" : "setup.intro")} close={{ name: t("common.closeQuestion"), run: onClose }}
      actions={<>
        {step > 0 && <Button id="setup-back" kind="quiet" onClick={() => setStep(step - 1)}>{t("setup.back")}</Button>}
        {/* Everything is filled in, so nobody has to go through all of it. */}
        <Button id="setup-save" kind={last ? "primary" : "plain"} disabled={!setup || saving || (start !== undefined && nobody)} onClick={() => void save()}>
          {saving ? t("common.saving") : !start ? t("common.save") : t(last ? "setup.start" : "setup.startNow")}
        </Button>
        {!last && <Button id="setup-next" kind="primary" onClick={() => setStep(step + 1)}>{t("setup.next")}</Button>}
      </>}>
      <ol className="setup-steps" aria-label={t("setup.steps")}>
        {STEPS.map(([id, title], index) => (
          <li key={id}>
            <button type="button" id={`setup-step-${id}`} aria-current={index === step ? "step" : undefined} data-done={index < step ? "" : undefined} onClick={() => setStep(index)}>
              <b aria-hidden="true">{index < step ? <Tick size={14} /> : index + 1}</b>{t(title)}
            </button>
          </li>
        ))}
      </ol>
      {!setup || !choices ? <p className="nothing" role="status">{t("common.loading")}</p> : (
        <div className="setup" id="setup-form">
          {step === 0 && <>
            <TextArea name="about" label={t("setup.about")} rows={2} maxLength={4000} value={setup.about} placeholder={t("setup.aboutExample")} onChange={(event) => update({ about: event.target.value })} />
            <TextArea name="done-when" label={t("setup.doneWhen")} rows={2} maxLength={4000} value={setup.doneWhen} placeholder={t("setup.doneWhenExample")} onChange={(event) => update({ doneWhen: event.target.value })} />
            <Switch label={t("setup.untilDone")} hint={t("setup.untilDoneHint")} on={setup.untilDone} onChange={(untilDone) => update({ untilDone })} />
          </>}
          {step === 1 && <>
            {nobody && <Note tone="warn" icon={TriangleAlert} title={t("setup.nobody")}><Button small icon={KeyRound} onClick={() => { onClose(); toAccounts(); }}>{t("setup.toAccounts")}</Button></Note>}
            <Select name="manager" label={t("setup.manager")} value={accountKey(setup.manager)} onPick={pickManager}
              options={choices.map((choice) => {
                const note = accountNote(choice, checking);
                return [accountKey(choice), note ? `${choiceLabel(choice)} (${note})` : choiceLabel(choice), usable(choice)] as const;
              })} />
            <Select name="model" label={t("setup.model")} value={setup.modelId} options={modelOptions(models, setup.modelId)} onPick={(modelId) => update({ modelId })} />
            <fieldset id="setup-helpers" className="picks">
              <legend>{t("setup.helpers")}</legend>
              {choices.map((choice) => {
                const on = setup.helpers.some((helper) => accountKey(helper) === accountKey(choice));
                const note = accountNote(choice, checking);
                return <Check key={accountKey(choice)} name={accountKey(choice)} checked={on} disabled={!usable(choice) && !on} onChange={() => toggleHelper(choice)}><span className="with-logo"><ProviderLogo provider={choice.providerId} />{choiceLabel(choice)}{note && <small>{note}</small>}</span></Check>;
              })}
              <Hint>{t(setup.helpers.length === 0 ? "setup.helpersNone" : "setup.helpersHint")}</Hint>
            </fieldset>
          </>}
          {step === 2 && <>
            {info.projects.length > 1 && (
              <fieldset id="setup-projects" className="picks">
                <legend>{t("setup.projects")}</legend>
                {info.projects.map((found) => <Check key={found.path} name={found.path} checked={ticked.has(found.path)} disabled={ticked.size === 1 && ticked.has(found.path)} onChange={() => toggleProject(found.path)}>{found.path === "" ? t("setup.ownFiles") : found.path}</Check>)}
              </fieldset>
            )}
            <TextArea name="keep-out" label={t("setup.keepOut")} rows={3} value={keepOut} placeholder={"vendor/**\n.env"} onChange={(event) => setKeepOut(event.target.value)} />
            <Switch label={t("setup.once")} hint={t("setup.onceHint")} on={!setup.askEveryTime} onChange={(once) => update({ askEveryTime: !once })} />
          </>}
        </div>
      )}
    </Dialog>
  );
}
