/** Settings: how it looks and runs, updates, AI Workspace's own data, and who made it. */
import { Box, Button, Choice, Item, Section, Settings } from "@noah/ui";
import { workspace as statue } from "@noah/ui/statues/workspace";
import { useEffect, useState } from "react";
import licence from "../../LICENSE?raw";
import { api } from "../api";
import type { BackupInfo } from "../bindings/BackupInfo";
import type { ImportCount } from "../bindings/ImportCount";
import { t, type MessageKey } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { attempt, loadOverview, notify, setLanguage, setTheme, useStore } from "../state/store";
import { Confirm } from "../ui/common";
import { Facts } from "../workspace/Details";

const THEMES = ["auto", "light", "dark"] as const;
// Long, so it is read only when it is asked for.
const notices = () => import("../../THIRD_PARTY_NOTICES.txt?raw").then((file) => file.default);

/** A local date and time for file names, such as 2026-12-19-1305. */
function fileStamp(date = new Date()): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}`;
}

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function Data() {
  const overview = useStore((state) => state.overview);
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
  const importAgain = async () => {
    if (!(await run(() => api.importNoah1()))) return;
    await loadOverview();
    notify("info", t("import.done"));
  };
  const report = overview?.lastImport ?? null;
  const rows: ReadonlyArray<readonly [MessageKey, ImportCount]> = report ? [
    ["import.sessions", report.sessions], ["import.tasks", report.tasks], ["import.events", report.events], ["import.workflows", report.workflows],
    ["import.memory", report.projectMemory], ["import.projectsLabel", report.projects], ["import.accounts", report.accounts],
  ] : [];
  return (
    <Section title={t("settings.data")} hint={t("data.backupsAbout")}>
      <div id="data" aria-busy={working}>
        <Box plain>
          <Item plain title={t("data.backup")} text={t("data.autoBackup")} end={<Button id="data-backup" disabled={working} onClick={() => void backup()}>{t("data.backupDo")}</Button>} />
          <Item plain title={t("data.restore")} text={t("data.restoreAbout")} end={<Button id="data-restore" disabled={working} onClick={() => void choose()}>{t("data.restoreDo")}</Button>} />
          <Item plain title={t("data.export")} text={t("data.exportAbout")} end={<Button id="data-export" disabled={working} onClick={() => void exportAll()}>{t("data.exportDo")}</Button>} />
          <Item plain title={t("import.title")} text={<>{t("import.about")} {!report && t("import.none")}</>} end={<Button id="data-import" disabled={working} onClick={() => void importAgain()}>{t("import.again")}</Button>}>
            {report && (
              <details>
                <summary>{t("import.result")}</summary>
                <table className="ui-table">
                  <thead><tr><th scope="col">{t("import.what")}</th><th scope="col" data-number="">{t("import.found")}</th><th scope="col" data-number="">{t("import.added")}</th></tr></thead>
                  <tbody>{rows.map(([key, count]) => <tr key={key}><th scope="row">{t(key)}</th><td data-number="">{count.found}</td><td data-number="">{count.added}</td></tr>)}</tbody>
                </table>
                {report.notes.map((note) => <p key={note} className="nothing">{rustText(note)}</p>)}
              </details>
            )}
          </Item>
          {overview && (
            <Item plain title={t("data.where")} text={<span className="path">{overview.dataDir}</span>}>
              <Facts items={[[t("data.runs"), String(overview.sessionCount)], [t("data.schema"), String(overview.schemaVersion)]]} />
            </Item>
          )}
        </Box>
      </div>
      {chosen && (
        <Confirm danger title={t("data.restoreTitle")} does={t("data.restoreConfirm")} onConfirm={() => void restore()} onCancel={() => setChosen(null)}>
          {t("data.restoreBody")}
          <Facts items={[[t("data.restoreFile"), <span className="path">{chosen.path}</span>], [t("data.restoreRuns"), String(chosen.runs)], [t("data.restoreWorkflows"), String(chosen.workflows)], [t("data.restoreSize"), formatSize(chosen.bytes)]]} />
        </Confirm>
      )}
    </Section>
  );
}

export function SettingsPage() {
  const theme = useStore((state) => state.theme);
  const language = useStore((state) => state.language);
  const version = useStore((state) => state.overview?.version ?? "");
  const update = useStore((state) => state.selfUpdate);
  const [auto, setAuto] = useState(true);
  useEffect(() => {
    void attempt(() => api.autoUpdate()).then((on) => { if (on !== undefined) setAuto(on); });
  }, []);
  const changeAuto = async (on: boolean) => {
    setAuto(on);
    if ((await attempt(async () => { await api.setAutoUpdate(on); return true; })) !== true) setAuto(!on);
  };
  return (
    <Settings of={statue} name="AI Workspace" version={version} language={language} onLanguage={setLanguage} licence={licence} parts={notices}
      work={<Choice row label={t("appearance.theme")} value={theme} options={THEMES.map((item) => [item, t(`appearance.${item}`)] as const)} onPick={setTheme} />}
      update={update} auto={auto} onAuto={(on) => void changeAuto(on)} onCheck={() => void attempt(() => api.selfUpdateCheck())} onInstall={() => void attempt(() => api.selfUpdateInstall())} rest={<Data />} />
  );
}
