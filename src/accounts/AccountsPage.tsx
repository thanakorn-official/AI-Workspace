/** AI accounts: the CLIs the agents work through, the accounts they are signed in with, what is left of each, and who takes over. */
import { Badge, Bones, Button, Hint, IconButton, Menu, Page, Problem, Radio, Tile } from "@noah/ui";
import { Ellipsis, LogIn, Plus, RefreshCw, SquareArrowOutUpRight, Trash2 } from "@noah/ui/signs";
import { useEffect, useRef, useState } from "react";
import { api, errorText } from "../api";
import type { ModelInfo } from "../bindings/ModelInfo";
import type { ProviderId } from "../bindings/ProviderId";
import type { ProviderStatus } from "../bindings/ProviderStatus";
import type { Usage } from "../bindings/Usage";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { attempt, notify, openNoahProgram } from "../state/store";
import { Confirm, ProviderLogo, providerName } from "../ui/common";
import { BackupOrder } from "./BackupOrder";
import { Limits } from "./Limits";

/** As many as Rust keeps for one CLI. */
const MOST_ACCOUNTS = 8;

/** The CLI's accounts: pick the one that is used, or remove it. One that is alone needs no list. */
function Accounts({ status, busy, onPick }: { status: ProviderStatus; busy: boolean; onPick: (id: string) => void }) {
  const { accounts, activeId } = status.accounts;
  const [normal] = accounts;
  if (accounts.length < 2) return null;
  return (
    <fieldset className="accounts" disabled={busy}>
      <legend>{t("accounts.choose")}</legend>
      {accounts.map((account) => <Radio key={account.id} name={`account-${status.provider}`} checked={account.id === activeId} onChange={() => onPick(account.id)}>{account.name}{account === normal && <small>{t("accounts.normal")}</small>}</Radio>)}
    </fieldset>
  );
}

/** What the CLI is and where: asked for now and then. */
function Technical({ status }: { status: ProviderStatus }) {
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  const signedIn = status.signIn?.signedIn === true;
  if (!status.install) return null;
  const look = () => {
    if (models === null && signedIn) void attempt(() => api.providerModels(status.provider)).then((found) => setModels(found ?? []));
  };
  return (
    <details onToggle={(event) => event.currentTarget.open && look()}>
      <summary>{t("cli.more")}</summary>
      <dl className="facts">
        <div><dt>{t("cli.versionName")}</dt><dd>{status.install.version}</dd></div>
        <div><dt>{t("cli.path")}</dt><dd className="path">{status.install.path}</dd></div>
      </dl>
      {signedIn && (models === null ? <p className="nothing">{t("common.loading")}</p> : (
        <ul className="models" aria-label={t("cli.models")}>
          {models.map((model) => <li key={model.id}>{model.name}{model.name !== model.id && <small>{model.id}</small>}{model.isDefault && <Badge>{t("cli.defaultModel")}</Badge>}</li>)}
        </ul>
      ))}
    </details>
  );
}

function CliCard({ status, onChanged, onSignIn }: { status: ProviderStatus; onChanged: () => void; onSignIn: () => void }) {
  const [usage, setUsage] = useState<Usage | null>(null);
  const [problem, setProblem] = useState("");
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const { provider, install, signIn, accounts } = status;
  const name = providerName(provider);
  const signedIn = signIn?.signedIn === true;
  const active = accounts.accounts.find((account) => account.id === accounts.activeId);

  /** Runs a command; true when it worked (errors are shown by `attempt`). */
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    const done = await attempt(async () => {
      await work();
      return true;
    });
    setBusy(false);
    return done === true;
  };
  const change = async (work: () => Promise<unknown>) => {
    if (await run(work)) onChanged();
  };
  const goSignIn = async () => {
    if (await run(() => api.signInAccount(provider))) {
      onSignIn();
      notify("info", t("accounts.signInOpened"));
    }
  };
  const look = async () => {
    setReading(true);
    setProblem("");
    try {
      setUsage(await api.providerUsage(provider));
    } catch (cause) {
      setProblem(rustText(errorText(cause)));
    }
    setReading(false);
  };
  // The CLI's own status command answers this; no model is asked, so it uses no quota. A new
  // status ("Check again", another account) reads the usage again too.
  useEffect(() => {
    if (signedIn) void look();
  }, [status, signedIn]);

  return (
    <article className="cli" data-provider={provider} aria-labelledby={`cli-${provider}`}>
      <header>
        <Tile off={!install}><ProviderLogo provider={provider} size={26} /></Tile>
        <div>
          <h2 id={`cli-${provider}`}>{name}{usage?.plan && signedIn && <small>{usage.plan}</small>}</h2>
          <p>
            <Badge dot tone={!install ? "plain" : signedIn ? "good" : "warn"}>{t(!install ? "cli.notInstalled" : signedIn ? "cli.signedIn" : "cli.notSignedIn")}</Badge>
            {signedIn && <span>{signIn?.account ?? active?.name}</span>}
          </p>
        </div>
      </header>
      {!signedIn && <p className="nothing">{install ? rustText(signIn?.problem ?? status.problem ?? "") || t("cli.signInHint") : t("cli.missingHint")}</p>}
      {signedIn && (problem !== "" ? <Problem>{problem}</Problem> : usage ? <Limits usage={usage} /> : <p className="nothing" role="status">{t("cli.readingUsage")}</p>)}
      {install && <Accounts status={status} busy={busy} onPick={(id) => void change(() => api.selectAccount(provider, id))} />}
      {install && <Technical status={status} />}
      <footer className="ui-actions">
        {!install ? <Button icon={SquareArrowOutUpRight} onClick={() => void openNoahProgram("noah")}>{t("cli.installInNoah")}</Button> : <>
          {!signedIn && <Button kind="primary" icon={LogIn} disabled={busy} onClick={() => void goSignIn()}>{t("accounts.signIn")}</Button>}
          {signedIn && <Button icon={Plus} disabled={busy || accounts.accounts.length >= MOST_ACCOUNTS} onClick={() => void change(() => api.addAccount(provider))}>{t("accounts.add")}</Button>}
          {signedIn && <IconButton kind="quiet" icon={RefreshCw} turning={reading} disabled={reading} name={t("cli.checkUsage")} onClick={() => void look()} />}
          <Menu bare kind="quiet" side="end" icon={Ellipsis} name={t("accounts.more", { cli: name })} items={[
            ...(signedIn ? [{ key: "sign-in", name: t("accounts.signInOther"), hint: t("accounts.signInOtherHint", { account: active?.name ?? name }), icon: LogIn, run: () => void goSignIn() }]
              : [{ key: "add", name: t("accounts.add"), icon: Plus, disabled: accounts.accounts.length >= MOST_ACCOUNTS, run: () => void change(() => api.addAccount(provider)) }]),
            ...(accounts.activeId === "default" ? [] : [null, { key: "remove", name: t("accounts.removeNamed", { account: active?.name ?? "" }), icon: Trash2, tone: "danger" as const, run: () => setRemoving(true) }]),
          ]} />
        </>}
      </footer>
      {removing && (
        <Confirm danger title={t("accounts.removeTitle", { account: active?.name ?? "" })} does={t("accounts.remove")} onCancel={() => setRemoving(false)}
          onConfirm={() => { setRemoving(false); void change(() => api.removeAccount(provider, accounts.activeId)); }}>
          {t("accounts.removeBody", { cli: name })}
        </Confirm>
      )}
    </article>
  );
}

export function AccountsPage() {
  const [statuses, setStatuses] = useState<ProviderStatus[] | null>(null);
  const [checking, setChecking] = useState(false);
  const check = async () => {
    setChecking(true);
    const found = await attempt(() => api.providerStatus());
    if (found) setStatuses(found);
    setChecking(false);
  };
  /** A sign-in window was opened: coming back from it looks again, until that CLI is signed in. */
  const waiting = useRef<ProviderId | null>(null);
  useEffect(() => {
    void check();
    const back = () => {
      if (waiting.current) void check();
    };
    window.addEventListener("focus", back);
    return () => window.removeEventListener("focus", back);
  }, []);
  useEffect(() => {
    if (statuses?.find((status) => status.provider === waiting.current)?.signIn?.signedIn) waiting.current = null;
  }, [statuses]);
  return (
    <Page title={t("accounts.page")} lead={t("cli.intro")} actions={<Button id="check-clis" icon={RefreshCw} turning={checking} disabled={checking} onClick={() => void check()}>{checking ? t("cli.checking") : t("cli.checkAgain")}</Button>}>
      {statuses ? <div className="clis">{statuses.map((status) => <CliCard key={`${status.provider}:${status.accounts.activeId}`} status={status} onChanged={() => void check()} onSignIn={() => { waiting.current = status.provider; }} />)}</div> : <Bones label={t("cli.checking")} />}
      <Hint>{t("accounts.noah")} <button type="button" className="link" onClick={() => void openNoahProgram("noah")}>{t("cli.openNoah")}</button></Hint>
      <BackupOrder />
    </Page>
  );
}
