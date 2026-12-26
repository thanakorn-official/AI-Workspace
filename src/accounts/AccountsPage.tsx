/** AI accounts: the CLIs the agents work through, the accounts they are signed in with, what is left of each, and who takes over. */
import { ArrowDown, ArrowUp, ExternalLink, LogIn, Plus, RefreshCw, Save, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, errorText } from "../api";
import type { ModelInfo } from "../bindings/ModelInfo";
import type { PriorityEntry } from "../bindings/PriorityEntry";
import type { ProviderId } from "../bindings/ProviderId";
import type { ProviderStatus } from "../bindings/ProviderStatus";
import type { Usage } from "../bindings/Usage";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { attempt, notify, openNoahProgram } from "../state/store";
import { Confirm, ProviderIcon, formatTime, providerName } from "../ui/common";

/** One limit: how much of it is used, as a percentage and a bar. */
function MeterRow({ label, percent, resets, children }: { label: string; percent: number; resets?: string | null; children?: ReactNode }) {
  const used = Math.round(percent);
  return (
    <div className="meter-row">
      <span className="meter-label">{label}</span>
      <span className="meter-value" title={t("cli.used", { percent: used })}>{used}%</span>
      <meter min={0} max={100} low={70} high={90} optimum={0} value={used} aria-label={label}>{used}%</meter>
      {resets && <span className="hint">{t("cli.resets", { time: resets })}</span>}
      {children}
    </div>
  );
}

const when = (seconds: number) => formatTime(new Date(seconds * 1000).toISOString());

function UsageView({ usage }: { usage: Usage }) {
  return (
    <div className="usage">
      {usage.plan && <p className="hint">{t("cli.plan", { plan: usage.plan })}</p>}
      {usage.limitReached && <p className="inline-alert" data-tone="danger">{t("cli.limitReached")}</p>}
      {usage.windows.map((window) => (
        <MeterRow key={window.id} label={rustText(window.label)} percent={window.usedPercent} resets={window.resetsAt ? when(window.resetsAt) : window.resetsLabel} />
      ))}
      {usage.windows.length === 0 && <p className="hint">{t("cli.noUsage")}</p>}
    </div>
  );
}

/** The CLI's accounts: pick the one NOAH uses, add one, sign in to it, or remove it. */
function Accounts({ status, onChanged, onSignIn }: { status: ProviderStatus; onChanged: () => void; onSignIn: () => void }) {
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const list = status.accounts;
  const active = list.accounts.find((account) => account.id === list.activeId);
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
  const signIn = async () => {
    if (await run(() => api.signInAccount(status.provider))) {
      onSignIn();
      notify("info", t("accounts.signInOpened"));
    }
  };
  const name = providerName(status.provider);
  return (
    <fieldset className="accounts" disabled={busy}>
      <legend>{t("accounts.title")}</legend>
      <div className="account-list" role="radiogroup" aria-label={t("accounts.choose", { cli: name })}>
        {list.accounts.map((account, index) => (
          <label key={account.id} className="account">
            <input
              type="radio"
              name={`account-${status.provider}`}
              checked={account.id === list.activeId}
              onChange={() => void change(() => api.selectAccount(status.provider, account.id))}
            />
            <span>{account.name}</span>
            {index === 0 && <span className="tag">{t("accounts.normal")}</span>}
          </label>
        ))}
      </div>
      <div className="cli-actions">
        <button type="button" className={status.signIn?.signedIn === true ? undefined : "button-primary"} onClick={() => void signIn()}><LogIn size={15} aria-hidden="true" />{t("accounts.signIn")}</button>
        <button type="button" onClick={() => void change(() => api.addAccount(status.provider))} disabled={list.accounts.length >= 8}><Plus size={15} aria-hidden="true" />{t("accounts.add")}</button>
        {list.activeId !== "default" && (
          <button type="button" className="button-danger-quiet" onClick={() => setRemoving(true)}><Trash2 size={15} aria-hidden="true" />{t("accounts.remove")}</button>
        )}
      </div>
      <p className="hint">{t("accounts.hint")}</p>
      <Confirm
        open={removing}
        title={t("accounts.removeTitle", { account: active?.name ?? "" })}
        confirmLabel={t("accounts.remove")}
        danger
        onConfirm={() => {
          setRemoving(false);
          void change(() => api.removeAccount(status.provider, list.activeId));
        }}
        onCancel={() => setRemoving(false)}
      >
        <p>{t("accounts.removeBody", { cli: name })}</p>
      </Confirm>
    </fieldset>
  );
}

const ALL_CLIS: ProviderId[] = ["claude_code", "codex_cli", "antigravity"];

/** The CLIs that take over work when the one an agent uses cannot be used. */
function BackupOrder() {
  const [order, setOrder] = useState<PriorityEntry[] | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    void attempt(() => api.backupOrder()).then((found) => found && setOrder(found));
  }, []);
  if (!order) return null;
  const missing = ALL_CLIS.filter((cli) => !order.some((entry) => entry.providerId === cli));
  const move = (index: number, by: number) => {
    const next = [...order];
    const [entry] = next.splice(index, 1);
    if (!entry) return;
    next.splice(index + by, 0, entry);
    setOrder(next);
  };
  const save = async () => {
    setSaving(true);
    const saved = await attempt(() => api.saveBackupOrder(order.map((entry) => ({ ...entry, modelId: entry.modelId.trim() || "auto" }))));
    setSaving(false);
    if (saved) {
      setOrder(saved);
      notify("info", t("backup.saved"));
    }
  };
  return (
    <section aria-labelledby="section-backup" className="backup-order">
      <h2 id="section-backup">{t("backup.title")}</h2>
      <p className="hint">{t("backup.intro")}</p>
      {order.length === 0 && <p className="hint">{t("backup.empty")}</p>}
      <ol className="backup-list">
        {order.map((entry, index) => {
          const name = providerName(entry.providerId);
          return (
            <li key={entry.providerId}>
              <ProviderIcon provider={entry.providerId} size={20} />
              <span className="backup-name">{name}</span>
              <label>
                <span>{t("backup.model")}</span>
                <input
                  value={entry.modelId}
                  placeholder="auto"
                  aria-label={t("backup.modelFor", { cli: name })}
                  onChange={(event) => setOrder(order.map((item, at) => (at === index ? { ...item, modelId: event.target.value } : item)))}
                />
              </label>
              <button type="button" className="icon-button" aria-label={t("backup.up", { cli: name })} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={15} aria-hidden="true" /></button>
              <button type="button" className="icon-button" aria-label={t("backup.down", { cli: name })} disabled={index === order.length - 1} onClick={() => move(index, 1)}><ArrowDown size={15} aria-hidden="true" /></button>
              <button type="button" className="icon-button" aria-label={t("backup.removeCli", { cli: name })} onClick={() => setOrder(order.filter((_, at) => at !== index))}><X size={15} aria-hidden="true" /></button>
            </li>
          );
        })}
      </ol>
      <div className="form-actions">
        {missing.map((cli) => (
          <button key={cli} type="button" onClick={() => setOrder([...order, { providerId: cli, modelId: "auto" }])}><Plus size={15} aria-hidden="true" />{providerName(cli)}</button>
        ))}
        <button type="button" className="button-primary" disabled={saving} onClick={() => void save()}><Save size={15} aria-hidden="true" />{saving ? t("common.saving") : t("common.save")}</button>
      </div>
    </section>
  );
}

function CliCard({ status, onChanged, onSignIn }: { status: ProviderStatus; onChanged: () => void; onSignIn: () => void }) {
  const [usage, setUsage] = useState<Usage | null>(null);
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  const [busy, setBusy] = useState<"usage" | "models" | null>(null);
  const [problem, setProblem] = useState("");
  const signedIn = status.signIn?.signedIn === true;

  const check = async (what: "usage" | "models") => {
    setBusy(what);
    if (what === "usage") {
      setProblem("");
      try {
        setUsage(await api.providerUsage(status.provider));
      } catch (cause) {
        setProblem(rustText(errorText(cause)));
      }
    } else {
      const found = await attempt(() => api.providerModels(status.provider));
      if (found) setModels(found);
    }
    setBusy(null);
  };
  // The CLI's own status command answers this; no model is asked, so it uses no quota. A new
  // status ("Check again", another account) reads the usage again too.
  useEffect(() => {
    if (signedIn) void check("usage");
  }, [status, signedIn]);

  let state: string;
  let tone: "success" | "warning" | "danger";
  if (!status.install) {
    state = t("cli.notInstalled");
    tone = "danger";
  } else if (signedIn) {
    state = status.signIn?.account ? t("cli.signedInAs", { account: status.signIn.account }) : t("cli.signedIn");
    tone = "success";
  } else {
    state = status.signIn?.problem ?? status.problem ?? t("cli.notSignedIn");
    tone = "warning";
  }

  return (
    <article className="cli-card" aria-labelledby={`cli-${status.provider}`}>
      <header className="cli-head">
        <ProviderIcon provider={status.provider} size={28} />
        <div>
          <h2 id={`cli-${status.provider}`}>{providerName(status.provider)}</h2>
          {status.install ? <p className="hint mono">{t("cli.version", { version: status.install.version })}</p> : <p className="hint">{t("cli.missingHint")}</p>}
        </div>
        <span className="chip" data-tone={tone}><span className="chip-dot" aria-hidden="true" />{state}</span>
      </header>
      {!status.install && (
        <div className="cli-actions">
          <button type="button" onClick={() => void openNoahProgram("noah")}><ExternalLink size={15} aria-hidden="true" />{t("cli.installInNoah")}</button>
        </div>
      )}
      {status.install && <p className="hint mono path">{status.install.path}</p>}
      {status.install && !signedIn && <p className="hint">{t("cli.signInHint")}</p>}
      {status.install && <Accounts status={status} onChanged={onChanged} onSignIn={onSignIn} />}
      {status.install && signedIn && (
        <div className="cli-actions">
          <button type="button" onClick={() => void check("usage")} disabled={busy !== null}>{busy === "usage" ? t("common.loading") : t("cli.checkUsage")}</button>
          <button type="button" onClick={() => void check("models")} disabled={busy !== null}>{busy === "models" ? t("common.loading") : t("cli.showModels")}</button>
        </div>
      )}
      {!usage && busy === "usage" && <p className="hint">{t("cli.readingUsage")}</p>}
      {problem && <p className="inline-alert" data-tone="danger">{problem}</p>}
      {usage && <UsageView usage={usage} />}
      {models && (
        <ul className="model-list">
          {models.map((model) => (
            <li key={model.id}>
              <span className="mono">{model.id}</span>
              {model.name !== model.id && <span>{model.name}</span>}
              {model.isDefault && <span className="tag">{t("cli.defaultModel")}</span>}
            </li>
          ))}
        </ul>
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
    <div className="page accounts-page">
      <header className="page-head">
        <div>
          <h1>{t("accounts.page")}</h1>
          <p className="hint">{t("cli.intro")}</p>
        </div>
        <div className="cli-actions">
          <button type="button" onClick={() => void openNoahProgram("noah")}><ExternalLink size={15} aria-hidden="true" />{t("cli.openNoah")}</button>
          <button type="button" onClick={() => void check()} disabled={checking}><RefreshCw size={15} aria-hidden="true" />{checking ? t("cli.checking") : t("cli.checkAgain")}</button>
        </div>
      </header>
      {!statuses && <p className="hint">{t("cli.checking")}</p>}
      <div className="cli-grid">{statuses?.map((status) => <CliCard key={`${status.provider}:${status.accounts.activeId}`} status={status} onChanged={() => void check()} onSignIn={() => { waiting.current = status.provider; }} />)}</div>
      <BackupOrder />
    </div>
  );
}
