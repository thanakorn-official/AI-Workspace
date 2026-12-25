/** Settings: the CLIs, group rules, appearance and NOAH's own data. */
import { ArchiveRestore, ArrowDown, ArrowUp, DatabaseBackup, Download, ExternalLink, FileJson, LogIn, Plus, RefreshCw, Save, Trash2, X } from "lucide-react";
import { Credit } from "@noah/ui";
import { useEffect, useState, type ReactNode } from "react";
import type { BackupInfo } from "../bindings/BackupInfo";
import type { ImportCount } from "../bindings/ImportCount";
import type { ModelInfo } from "../bindings/ModelInfo";
import type { PriorityEntry } from "../bindings/PriorityEntry";
import type { ProviderId } from "../bindings/ProviderId";
import type { ProviderStatus } from "../bindings/ProviderStatus";
import type { Usage } from "../bindings/Usage";
import { api, errorText, type SelfUpdate } from "../api";
import { t, type MessageKey } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { attempt, loadOverview, notify, openNoahProgram, openSettings, setLanguage, setTheme, useStore, type SettingsSection, type Theme } from "../state/store";
import { Confirm, ProviderIcon, formatTime, providerName } from "../ui/common";

const SECTIONS: SettingsSection[] = ["clis", "appearance", "updates", "data"];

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
function Accounts({ status, onChanged }: { status: ProviderStatus; onChanged: () => void }) {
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
    if (await run(() => api.signInAccount(status.provider))) notify("info", t("accounts.signInOpened"));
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
        <button type="button" onClick={() => void signIn()}><LogIn size={15} aria-hidden="true" />{t("accounts.signIn")}</button>
        <button type="button" onClick={() => void change(() => api.addAccount(status.provider))} disabled={list.accounts.length >= 8}><Plus size={15} aria-hidden="true" />{t("accounts.add")}</button>
        {list.activeId !== "default" && (
          <button type="button" className="button-danger" onClick={() => setRemoving(true)}><Trash2 size={15} aria-hidden="true" />{t("accounts.remove")}</button>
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
      <h3 id="section-backup">{t("backup.title")}</h3>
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

function CliCard({ status, onChanged }: { status: ProviderStatus; onChanged: () => void }) {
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
          <h3 id={`cli-${status.provider}`}>{providerName(status.provider)}</h3>
          {status.install ? <p className="hint mono">{t("cli.version", { version: status.install.version })}</p> : <p className="hint">{t("cli.missingHint")}</p>}
        </div>
        <span className="chip" data-tone={tone}><span className="chip-dot" aria-hidden="true" />{state}</span>
      </header>
      {status.install && <p className="hint mono path">{status.install.path}</p>}
      {status.install && !signedIn && <p className="hint">{t("cli.signInHint")}</p>}
      {status.install && <Accounts status={status} onChanged={onChanged} />}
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

function Clis() {
  const [statuses, setStatuses] = useState<ProviderStatus[] | null>(null);
  const [checking, setChecking] = useState(false);
  const check = async () => {
    setChecking(true);
    const found = await attempt(() => api.providerStatus());
    if (found) setStatuses(found);
    setChecking(false);
  };
  useEffect(() => {
    void check();
  }, []);
  return (
    <section aria-labelledby="section-clis">
      <header className="section-head">
        <div>
          <h2 id="section-clis">{t("settings.clis")}</h2>
          <p className="hint">{t("cli.intro")}</p>
        </div>
        <div className="cli-actions">
          <button type="button" onClick={() => void openNoahProgram("noah")}><ExternalLink size={15} aria-hidden="true" />{t("cli.openNoah")}</button>
          <button type="button" onClick={() => void check()} disabled={checking}><RefreshCw size={15} aria-hidden="true" />{checking ? t("cli.checking") : t("cli.checkAgain")}</button>
        </div>
      </header>
      {!statuses && <p className="hint">{t("cli.checking")}</p>}
      <div className="cli-grid">{statuses?.map((status) => <CliCard key={`${status.provider}:${status.accounts.activeId}`} status={status} onChanged={() => void check()} />)}</div>
      <BackupOrder />
    </section>
  );
}

function Appearance() {
  const theme = useStore((state) => state.theme);
  const language = useStore((state) => state.language);
  const themes: Theme[] = ["auto", "light", "dark"];
  return (
    <section aria-labelledby="section-appearance">
      <header className="section-head">
        <h2 id="section-appearance">{t("settings.appearance")}</h2>
      </header>
      <div className="setting-line">
        <span id="theme-label">{t("appearance.theme")}</span>
        <div className="segmented" role="group" aria-labelledby="theme-label">
          {themes.map((item) => (
            <button key={item} type="button" aria-pressed={theme === item} onClick={() => setTheme(item)}>{t(`appearance.${item}`)}</button>
          ))}
        </div>
      </div>
      <div className="setting-line">
        <span id="language-label">{t("appearance.language")}</span>
        <div className="segmented" role="group" aria-labelledby="language-label">
          <button type="button" lang="en" aria-pressed={language === "en"} onClick={() => setLanguage("en")}>English</button>
          <button type="button" lang="th" aria-pressed={language === "th"} onClick={() => setLanguage("th")}>ไทย</button>
        </div>
      </div>
    </section>
  );
}

/** What a newer version is doing, in words. */
function updateText(update: SelfUpdate): string {
  switch (update.step) {
    case "checking": return t("updates.checking");
    case "upToDate": return t("updates.upToDate");
    case "available": return t("updates.available", { version: update.version });
    case "downloading": return t("updates.downloading", { version: update.version, percent: update.percent });
    case "ready": return t("updates.ready", { version: update.version });
    case "failed": return t(update.reason === "install" ? "updates.installFailed" : `updates.${update.reason}`);
    default: return "";
  }
}

function Updates() {
  const version = useStore((state) => state.overview?.version ?? "");
  const update = useStore((state) => state.selfUpdate);
  const [auto, setAuto] = useState<boolean | null>(null);
  useEffect(() => {
    void attempt(() => api.autoUpdate()).then((on) => { if (on !== undefined) setAuto(on); });
  }, []);
  const change = async (on: boolean) => {
    setAuto(on);
    if ((await attempt(async () => { await api.setAutoUpdate(on); return true; })) !== true) setAuto(!on);
  };
  const working = update.step === "checking" || update.step === "downloading";
  const found = update.step === "available" || update.step === "ready" ? update : null;
  return (
    <section aria-labelledby="section-updates">
      <header className="section-head">
        <div>
          <h2 id="section-updates">{t("settings.updates")}</h2>
          <p className="hint">{t("updates.installed", { version })}</p>
        </div>
        <button type="button" disabled={working} onClick={() => void attempt(() => api.selfUpdateCheck())}><RefreshCw size={15} aria-hidden="true" />{t("updates.check")}</button>
      </header>
      <p role="status" className="update-state">{updateText(update)}</p>
      {found && (
        <div className="update-found">
          {found.notes.trim() !== "" && <p className="update-notes">{found.notes.trim()}</p>}
          <button type="button" className="button-primary" onClick={() => void attempt(() => api.selfUpdateInstall())}><Download size={15} aria-hidden="true" />{t("updates.install")}</button>
        </div>
      )}
      <label className="update-auto">
        <input type="checkbox" checked={auto ?? true} disabled={auto === null} onChange={(event) => void change(event.target.checked)} />
        <span>
          {t("updates.auto")}
          <span className="hint">{t("updates.autoHint")}</span>
        </span>
      </label>
      <Credit />
    </section>
  );
}

/** A local date and time for file names, such as 2026-12-19-1305. */
function fileStamp(date = new Date()): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}`;
}

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function Backups() {
  const [working, setWorking] = useState(false);
  const [chosen, setChosen] = useState<BackupInfo | null>(null);
  const run = async <T,>(work: () => Promise<T>): Promise<T | undefined> => {
    setWorking(true);
    try {
      return await attempt(work);
    } finally {
      setWorking(false);
    }
  };
  const backup = async () => {
    const path = await run(() => api.backupData(`noah-backup-${fileStamp()}`));
    if (path) notify("info", t("data.saved", { path }));
  };
  const exportAll = async () => {
    const path = await run(() => api.exportData(`noah-export-${fileStamp()}`));
    if (path) notify("info", t("data.exported", { path }));
  };
  const choose = async () => {
    const info = await run(() => api.chooseBackup());
    if (info) setChosen(info);
  };
  const restore = async () => {
    setChosen(null);
    const kept = await run(() => api.restoreBackup());
    // Every page reads the restored data afresh.
    if (kept) location.reload();
  };
  return (
    <>
      <header className="section-head sub">
        <div>
          <h3>{t("data.backups")}</h3>
          <p className="hint">{t("data.backupsAbout")}</p>
        </div>
      </header>
      <div className="data-actions">
        <button type="button" onClick={() => void backup()} disabled={working}><DatabaseBackup size={15} aria-hidden="true" />{t("data.backup")}</button>
        <button type="button" onClick={() => void choose()} disabled={working}><ArchiveRestore size={15} aria-hidden="true" />{t("data.restore")}</button>
        <button type="button" onClick={() => void exportAll()} disabled={working}><FileJson size={15} aria-hidden="true" />{t("data.export")}</button>
        {working && <span className="hint" role="status">{t("data.working")}</span>}
      </div>
      <p className="hint">{t("data.exportAbout")}</p>
      <p className="hint">{t("data.autoBackup")}</p>
      <Confirm
        open={chosen !== null}
        title={t("data.restoreTitle")}
        confirmLabel={t("data.restoreConfirm")}
        danger
        onConfirm={() => void restore()}
        onCancel={() => setChosen(null)}
      >
        {chosen && (
          <>
            <p className="mono path">{chosen.path}</p>
            <dl className="fields">
              <div className="field-row"><dt>{t("data.restoreRuns")}</dt><dd>{chosen.runs}</dd></div>
              <div className="field-row"><dt>{t("data.restoreWorkflows")}</dt><dd>{chosen.workflows}</dd></div>
              <div className="field-row"><dt>{t("data.restoreSize")}</dt><dd>{formatSize(chosen.bytes)}</dd></div>
            </dl>
            <p>{t("data.restoreBody")}</p>
          </>
        )}
      </Confirm>
    </>
  );
}

function Data() {
  const overview = useStore((state) => state.overview);
  const [importing, setImporting] = useState(false);
  const report = overview?.lastImport ?? null;
  const rows: Array<[MessageKey, ImportCount]> = report
    ? [
        ["import.sessions", report.sessions],
        ["import.tasks", report.tasks],
        ["import.events", report.events],
        ["import.workflows", report.workflows],
        ["import.memory", report.projectMemory],
        ["import.projectsLabel", report.projects],
        ["import.accounts", report.accounts],
      ]
    : [];
  const importAgain = async () => {
    setImporting(true);
    const result = await attempt(() => api.importNoah1());
    setImporting(false);
    if (result) {
      await loadOverview();
      notify("info", t("import.done"));
    }
  };
  return (
    <section aria-labelledby="section-data">
      <header className="section-head">
        <h2 id="section-data">{t("settings.data")}</h2>
      </header>
      {overview && (
        <dl className="fields">
          <div className="field-row"><dt>{t("data.version")}</dt><dd>{overview.version}</dd></div>
          <div className="field-row"><dt>{t("data.folder")}</dt><dd className="mono path">{overview.dataDir}</dd></div>
          <div className="field-row"><dt>{t("data.schema")}</dt><dd>{overview.schemaVersion}</dd></div>
          <div className="field-row"><dt>{t("data.runs")}</dt><dd>{overview.sessionCount}</dd></div>
        </dl>
      )}
      <Backups />
      <header className="section-head sub">
        <div>
          <h3>{t("import.title")}</h3>
          <p className="hint">{t("import.about")}</p>
        </div>
        <button type="button" onClick={() => void importAgain()} disabled={importing}><RefreshCw size={15} aria-hidden="true" />{importing ? t("import.running") : t("import.again")}</button>
      </header>
      {!report && <p className="hint">{t("import.none")}</p>}
      {report && (
        <table className="import-table">
          <thead>
            <tr><th scope="col">{t("import.what")}</th><th scope="col">{t("import.found")}</th><th scope="col">{t("import.added")}</th></tr>
          </thead>
          <tbody>
            {rows.map(([key, count]) => (
              <tr key={key}><th scope="row">{t(key)}</th><td>{count.found}</td><td>{count.added}</td></tr>
            ))}
          </tbody>
        </table>
      )}
      {report?.notes.map((note) => <p key={note} className="hint">{note}</p>)}
    </section>
  );
}

export function SettingsPage() {
  const section = useStore((state) => state.settingsSection);
  return (
    <div className="page settings-page">
      <nav className="settings-nav" aria-label={t("settings.title")}>
        <h1>{t("settings.title")}</h1>
        <ul>
          {SECTIONS.map((item) => (
            <li key={item}>
              <button type="button" aria-current={section === item || undefined} onClick={() => openSettings(item)}>{t(`settings.${item}`)}</button>
            </li>
          ))}
        </ul>
      </nav>
      <div className="settings-body">
        {section === "clis" && <Clis />}
        {section === "appearance" && <Appearance />}
        {section === "updates" && <Updates />}
        {section === "data" && <Data />}
      </div>
    </div>
  );
}
