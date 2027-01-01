/**
 * Shared notes: what the agents found out about the project. Every agent gets the ones that fit its task,
 * so it does not have to read the whole project again.
 */
import { Box, Button, Empty, IconButton } from "@noah/ui";
import { RefreshCw, Trash2 } from "@noah/ui/signs";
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
  if (!project || !notes) return <p className="nothing" role="status">{t("common.loading")}</p>;
  const remove = async (ids: number[]) => {
    const left = await attempt(() => api.deleteSharedNotes(project, ids));
    if (left) setNotes(left);
  };
  if (notes.length === 0) return <Empty title={t("notes.empty")} text={t("notes.hint")} />;
  return (
    <div className="stack" id="shared-notes">
      <header className="toolbar">
        <p>{t("notes.hint")}</p>
        <div className="ui-actions">
          <Button small kind="quiet" tone="danger" onClick={() => setAsking(true)}>{t("notes.clear")}</Button>
          <IconButton small kind="quiet" icon={RefreshCw} name={t("notes.refresh")} onClick={() => void load()} />
        </div>
      </header>
      <Box label={t("notes.title")}>
        {notes.map((note) => (
          <li key={note.id} className="note">
            <div>
              <p>{note.text}</p>
              <small>{t("notes.from", { source: note.source === "Plan" ? t("progress.plan") : note.source, time: formatTime(note.createdAt) })}{note.files.map((file) => <span key={file.path} className="path">{file.path}</span>)}</small>
            </div>
            <IconButton small kind="quiet" icon={Trash2} name={t("notes.remove")} onClick={() => void remove([note.id])} />
          </li>
        ))}
      </Box>
      {asking && <Confirm danger title={t("notes.clearTitle")} does={t("notes.clear")} onCancel={() => setAsking(false)} onConfirm={() => { setAsking(false); void remove(notes.map((note) => note.id)); }}>{t("notes.clearBody")}</Confirm>}
    </div>
  );
}
