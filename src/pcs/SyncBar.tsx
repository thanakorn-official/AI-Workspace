/** The project's place among the user's PCs, with the one button that brings it up to date. */
import { ArrowDownToLine, Check, Laptop, MonitorOff, RefreshCw, Undo2 } from "lucide-react";
import { useEffect } from "react";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { closeClash, go, loadSharing, pullProject, shareProject, undoPull, useStore } from "../state/store";
import { Dialog } from "../ui/common";
import { namesOf, syncState } from "./pull-model";

/** How often the other PCs are asked while the project is open. */
const ASK_EVERY = 60_000;

export function SyncBar() {
  const project = useStore((state) => state.project);
  const pcs = useStore((state) => state.pcs);
  const sharing = useStore((state) => state.sharing);
  const pulling = useStore((state) => state.pulling);
  const running = useStore((state) => state.detail?.running ?? false);
  const linked = pcs?.linked.map((one) => `${one.pc.id}${one.lets}`).join() ?? "";
  const on = pcs?.cast === "on";

  // Asked when the project opens, when a PC comes or goes, when a run ends, and now and then.
  useEffect(() => {
    if (!project || !on) return;
    void loadSharing();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void loadSharing();
    }, ASK_EVERY);
    return () => window.clearInterval(timer);
  }, [project, on, linked, running]);

  const state = syncState(pcs, sharing);
  if (!project || state === null) return null;
  const busy = sharing?.pcs.filter((pc) => pc.doing) ?? [];
  // Its files change under a run's hands; that PC gives them out once its agents finish.
  const theirs = sharing?.pcs.filter((pc) => pc.standing === "theirs") ?? [];
  const wait = running ? t("sync.waitRun") : theirs.length > 0 && theirs.every((pc) => pc.doing) ? t("sync.waitThere", { pc: namesOf(sharing, "theirs") }) : undefined;
  const problem = sharing?.pcs.find((pc) => pc.problem)?.problem ?? "";
  return (
    <div className="sync-bar" data-state={state} data-busy={pulling || undefined}>
      {busy.map((pc) => (
        <span key={pc.pc.id} className="chip" data-tone="review" title={pc.doing?.request}>
          <span className="chip-dot" aria-hidden="true" />
          {t("sync.working", { pc: pc.pc.name, done: pc.doing?.done ?? 0, total: pc.doing?.tasks ?? 0 })}
        </span>
      ))}
      {state === "off" && <button type="button" onClick={() => go("pcs")}><Laptop size={15} aria-hidden="true" />{t("sync.connect")}</button>}
      {state === "private" && <button type="button" onClick={() => void shareProject(project, true)}><Laptop size={15} aria-hidden="true" />{t("sync.share")}</button>}
      {state === "alone" && <span className="sync-note"><MonitorOff size={15} aria-hidden="true" />{t("sync.alone")}</span>}
      {state === "same" && <span className="sync-note" data-tone="success"><Check size={15} aria-hidden="true" />{t("sync.same", { pc: namesOf(sharing, "same") })}</span>}
      {state === "ours" && <span className="sync-note"><Laptop size={15} aria-hidden="true" />{t("sync.ours", { pc: namesOf(sharing, "ours") })}</span>}
      {state === "problem" && <span className="sync-note" data-tone="danger" title={rustText(problem)}><MonitorOff size={15} aria-hidden="true" />{t("sync.problem")}</span>}
      {(state === "news" || state === "problem") && (
        <button
          type="button"
          className={state === "news" ? "button-primary" : undefined}
          disabled={pulling || (state === "news" && wait !== undefined)}
          title={state === "news" ? wait : undefined}
          onClick={() => void (state === "news" ? pullProject(project) : loadSharing())}
        >
          {state === "news" ? <ArrowDownToLine size={15} aria-hidden="true" /> : <RefreshCw size={15} aria-hidden="true" />}
          {state === "problem" ? t("sync.askAgain") : pulling ? t("sync.pulling") : t("sync.pull", { pc: namesOf(sharing, "theirs") })}
        </button>
      )}
      {sharing?.undoFrom && state !== "off" && !pulling && (
        <button type="button" className="icon-button" disabled={running} title={t("sync.undo", { pc: sharing.undoFrom })} aria-label={t("sync.undo", { pc: sharing.undoFrom })} onClick={() => void undoPull(project)}>
          <Undo2 size={15} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/** Both PCs changed the same lines: the user says whose version stays. Shown wherever the pull began. */
export function ClashDialog() {
  const clash = useStore((state) => state.clash);
  const pulling = useStore((state) => state.pulling);
  if (!clash) return null;
  const { project, pc, files } = clash;
  return (
    <Dialog
      open
      title={t("clash.title", { count: files.length })}
      onClose={closeClash}
      actions={
        <>
          <button type="button" disabled={pulling} onClick={() => void pullProject(project, "ours")}>{t("clash.ours")}</button>
          <button type="button" disabled={pulling} onClick={() => void pullProject(project, "theirs")}>{t("clash.theirs", { pc })}</button>
        </>
      }
    >
      <p>{t("clash.body", { pc })}</p>
      <ul className="clash-files mono">
        {files.slice(0, 30).map((file) => <li key={file}>{file}</li>)}
        {files.length > 30 && <li>{t("clash.more", { count: files.length - 30 })}</li>}
      </ul>
    </Dialog>
  );
}
