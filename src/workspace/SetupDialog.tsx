/**
 * Project setup: what the agents have to know before they plan and divide the work themselves. Asked
 * before the first run, or before every run, one step at a time; everything is filled in, so it can be
 * started as it is.
 */
import { Check, KeyRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { AccountChoice } from "../bindings/AccountChoice";
import type { ModelInfo } from "../bindings/ModelInfo";
import type { ProjectSetup } from "../bindings/ProjectSetup";
import type { SetupInfo } from "../bindings/SetupInfo";
import { t, type MessageKey } from "../i18n";
import { attempt, getState, notify } from "../state/store";
import { Dialog, ProviderIcon, providerName } from "../ui/common";
import { Select } from "../ui/Select";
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
    <Dialog
      open
      wide
      title={t(start ? "setup.titleFirst" : "setup.title")}
      onClose={onClose}
      actions={
        <>
          {setup && (
            <label className="check setup-once" title={t("setup.onceHint")}>
              <input id="setup-once" type="checkbox" checked={!setup.askEveryTime} onChange={(event) => update({ askEveryTime: !event.target.checked })} />
              {t("setup.once")}
            </label>
          )}
          {step > 0 && start && <button type="button" onClick={() => setStep(step - 1)}>{t("setup.back")}</button>}
          <button type="button" id="setup-save" className={last || !start ? "button-primary" : undefined} disabled={!setup || saving || (start !== undefined && nobody)} title={start && nobody ? t("setup.nobody") : undefined} onClick={() => void save()}>
            {saving ? t("common.saving") : !start ? t("common.save") : t(last ? "setup.start" : "setup.startNow")}
          </button>
          {start && !last && <button type="button" id="setup-next" className={nobody && step === 1 ? undefined : "button-primary"} onClick={() => setStep(step + 1)}>{t("setup.next")}</button>}
        </>
      }
    >
      <p>{t(info.suggested ? "setup.introSuggested" : "setup.intro")}</p>
      <div className="setup-steps" role="tablist" aria-label={t("setup.steps")}>
        {STEPS.map(([id, title], index) => (
          <button key={id} type="button" role="tab" id={`setup-step-${id}`} aria-controls={`setup-pane-${id}`} aria-selected={index === step} data-done={index < step || undefined} onClick={() => setStep(index)}>
            <b aria-hidden="true">{index < step ? <Check size={14} /> : index + 1}</b>{t(title)}
          </button>
        ))}
      </div>
      {!setup || !choices ? <p className="hint">{t("common.loading")}</p> : (
        <div className="setup-form">
          <section role="tabpanel" id="setup-pane-goal" aria-labelledby="setup-step-goal" hidden={step !== 0}>
            <label className="setup-field">
              <span>{t("setup.about")}</span>
              <textarea id="setup-about" rows={2} maxLength={4000} value={setup.about} placeholder={t("setup.aboutExample")} onChange={(event) => update({ about: event.target.value })} />
            </label>
            <label className="setup-field">
              <span>{t("setup.doneWhen")}</span>
              <textarea id="setup-done" rows={2} maxLength={4000} value={setup.doneWhen} placeholder={t("setup.doneWhenExample")} onChange={(event) => update({ doneWhen: event.target.value })} />
            </label>
            <label className="check">
              <input id="setup-until-done" type="checkbox" checked={setup.untilDone} onChange={(event) => update({ untilDone: event.target.checked })} />
              <span>{t("setup.untilDone")} <span className="hint">{t("setup.untilDoneHint")}</span></span>
            </label>
          </section>

          <section role="tabpanel" id="setup-pane-who" aria-labelledby="setup-step-who" hidden={step !== 1}>
            {nobody && (
              <div className="setup-nobody" role="alert">
                <p>{t("setup.nobody")}</p>
                <button type="button" className="button-primary" onClick={() => { onClose(); toAccounts(); }}><KeyRound size={15} aria-hidden="true" />{t("setup.toAccounts")}</button>
              </div>
            )}
            <div className="setup-manager">
              <label className="setup-field">
                <span>{t("setup.manager")}</span>
                <Select
                  id="setup-manager"
                  value={accountKey(setup.manager)}
                  onChange={(event) => {
                    const choice = choices.find((one) => accountKey(one) === event.target.value);
                    if (!choice) return;
                    picked.current = true;
                    update({ manager: refOf(choice), modelId: choice.providerId === setup.manager.providerId ? setup.modelId : "auto" });
                  }}
                >
                  {choices.map((choice) => {
                    const note = accountNote(choice, checking);
                    return <option key={accountKey(choice)} value={accountKey(choice)} disabled={!usable(choice)}>{note ? `${choiceLabel(choice)} (${note})` : choiceLabel(choice)}</option>;
                  })}
                </Select>
              </label>
              <label className="setup-field">
                <span>{t("setup.model")}</span>
                <Select id="setup-model" value={setup.modelId} onChange={(event) => update({ modelId: event.target.value })}>
                  <option value="auto">{t("model.auto")}</option>
                  {setup.modelId !== "auto" && !models.some((model) => model.id === setup.modelId) && <option value={setup.modelId}>{setup.modelId}</option>}
                  {models.filter((model) => model.id !== "auto").map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
                </Select>
              </label>
            </div>
            <fieldset className="setup-helpers">
              <legend>{t("setup.helpers")}</legend>
              {choices.map((choice) => {
                const on = setup.helpers.some((helper) => accountKey(helper) === accountKey(choice));
                const note = accountNote(choice, checking);
                return (
                  <label key={accountKey(choice)} className="check">
                    <input type="checkbox" checked={on} disabled={!usable(choice) && !on} onChange={() => toggleHelper(choice)} />
                    <ProviderIcon provider={choice.providerId} />
                    <span>{choiceLabel(choice)}</span>
                    {note && <span className="hint">{note}</span>}
                  </label>
                );
              })}
            </fieldset>
            <p className="hint">{t(setup.helpers.length === 0 ? "setup.helpersNone" : "setup.helpersHint")}</p>
          </section>

          <section role="tabpanel" id="setup-pane-scope" aria-labelledby="setup-step-scope" hidden={step !== 2}>
            {info.projects.length > 1 && (
              <fieldset className="setup-projects">
                <legend>{t("setup.projects")}</legend>
                {info.projects.map((found) => (
                  <label key={found.path} className="check" title={found.path || undefined}>
                    <input type="checkbox" checked={ticked.has(found.path)} disabled={ticked.size === 1 && ticked.has(found.path)} onChange={() => toggleProject(found.path)} />
                    <span>{found.path === "" ? t("setup.ownFiles") : found.path}</span>
                  </label>
                ))}
              </fieldset>
            )}
            <label className="setup-field">
              <span>{t("setup.keepOut")}</span>
              <textarea id="setup-keep-out" className="mono" rows={2} value={keepOut} placeholder={"vendor/**\n.env"} spellCheck={false} onChange={(event) => setKeepOut(event.target.value)} />
            </label>
          </section>
        </div>
      )}
    </Dialog>
  );
}
