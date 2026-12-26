/** Settings: appearance, updates, AI Workspace's own data, and who made it. */
import { ArchiveRestore, DatabaseBackup, Download, FileJson, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { BackupInfo } from "../bindings/BackupInfo";
import type { ImportCount } from "../bindings/ImportCount";
import { api, type SelfUpdate } from "../api";
import { t, type MessageKey } from "../i18n";
import { attempt, loadOverview, notify, openSettings, setLanguage, setTheme, useStore, type SettingsSection, type Theme } from "../state/store";
import { Confirm } from "../ui/common";
import { AboutSection } from "./AboutSection";

const SECTIONS: SettingsSection[] = ["appearance", "updates", "data", "about"];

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
        {section === "appearance" && <Appearance />}
        {section === "updates" && <Updates />}
        {section === "data" && <Data />}
        {section === "about" && <AboutSection />}
      </div>
    </div>
  );
}
