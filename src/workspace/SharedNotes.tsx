/**
 * Shared notes: what the agents found out about the project. Every agent gets the ones that fit its task,
 * so it does not have to read the whole project again.
 */
import { RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import type { SharedNote } from "../bindings/SharedNote";
import { t } from "../i18n";
import { attempt, useStore } from "../state/store";
import { Confirm, formatTime } from "../ui/common";

export function SharedNotes() {
  const project = useStore((state) => state.project);
  // New notes come with finished tasks.
  const finished = useStore((state) => state.detail?.tasks.filter((task) => task.status === "completed").length ?? 0);
  const status = useStore((state) => state.detail?.session?.status);
  const [notes, setNotes] = useState<SharedNote[] | null>(null);
  const [asking, setAsking] = useState(false);
  const load = useCallback(async () => {
    if (!project) return;
    const found = await attempt(() => api.sharedNotes(project));
    if (found) setNotes(found);
  }, [project]);
  useEffect(() => {
    setNotes(null);
  }, [project]);
  useEffect(() => {
    void load();
  }, [load, finished, status]);
  if (!project || !notes) return <p className="hint panel-empty">{t("common.loading")}</p>;
  const remove = async (ids: number[]) => {
    const left = await attempt(() => api.deleteSharedNotes(project, ids));
    if (left) setNotes(left);
  };
  return (
    <div className="shared-notes">
      <header className="section-head">
        <div>
          <h2>{t("notes.title")}</h2>
          <p className="hint">{t("notes.hint")}</p>
        </div>
        <div className="cli-actions">
          <button type="button" onClick={() => void load()}><RefreshCw size={15} aria-hidden="true" />{t("notes.refresh")}</button>
          {notes.length > 0 && <button type="button" className="button-danger-quiet" onClick={() => setAsking(true)}>{t("notes.clear")}</button>}
        </div>
      </header>
      {notes.length === 0 && <p className="hint">{t("notes.empty")}</p>}
      <ul>
        {notes.map((note) => (
          <li key={note.id}>
            <p>{note.text}</p>
            <button type="button" className="icon-button" aria-label={t("notes.remove")} title={t("notes.remove")} onClick={() => void remove([note.id])}><Trash2 size={14} aria-hidden="true" /></button>
            <p className="hint">
              {t("notes.from", { source: note.source === "Plan" ? t("progress.plan") : note.source, time: formatTime(note.createdAt) })}
              {note.files.map((file) => <span key={file.path} className="mono note-file">{file.path}</span>)}
            </p>
          </li>
        ))}
      </ul>
      <Confirm open={asking} title={t("notes.clearTitle")} confirmLabel={t("notes.clear")} danger onCancel={() => setAsking(false)} onConfirm={() => { setAsking(false); void remove(notes.map((note) => note.id)); }}>
        <p>{t("notes.clearBody")}</p>
      </Confirm>
    </div>
  );
}
