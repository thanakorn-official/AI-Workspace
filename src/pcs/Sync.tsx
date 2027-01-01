/** The project's place among the user's PCs, with the one button that brings it up to date. */
import { Button, Dialog, IconButton, Item, Tile } from "@noah/ui";
import { ArrowDownToLine, Laptop, Undo2 } from "@noah/ui/signs";
import { useEffect } from "react";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { closeClash, go, loadSharing, pullProject, shareProject, undoPull, useStore } from "../state/store";
import { namesOf, syncState } from "./pull-model";

/** How often the other PCs are asked while the project is open. */
const ASK_EVERY = 60_000;

/** Asked when the project opens, when a PC comes or goes, when a run ends, and now and then. */
export function useSharing(): void {
  const project = useStore((state) => state.project);
  const pcs = useStore((state) => state.pcs);
  const running = useStore((state) => state.detail?.running ?? false);
  const linked = pcs?.linked.map((one) => `${one.pc.id}${one.lets}`).join() ?? "";
  const on = pcs?.cast === "on";
  useEffect(() => {
    if (!project || !on) return;
    void loadSharing();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void loadSharing();
    }, ASK_EVERY);
    return () => window.clearInterval(timer);
  }, [project, on, linked, running]);
}

/** Takes over what is new on another PC. Seen on every page of the project, but only when there is something. */
export function PullButton() {
  const project = useStore((state) => state.project);
  const pcs = useStore((state) => state.pcs);
  const sharing = useStore((state) => state.sharing);
  const pulling = useStore((state) => state.pulling);
  const running = useStore((state) => state.detail?.running ?? false);
  if (!project || syncState(pcs, sharing) !== "news") return null;
  // Its files change under a run's hands; that PC gives them out once its agents finish.
  const theirs = sharing?.pcs.filter((pc) => pc.standing === "theirs") ?? [];
  const wait = running ? t("sync.waitRun") : theirs.every((pc) => pc.doing) ? t("sync.waitThere", { pc: namesOf(sharing, "theirs") }) : undefined;
  return <Button id="sync-pull" short kind="soft" icon={ArrowDownToLine} title={wait} disabled={pulling || wait !== undefined} onClick={() => void pullProject(project)}>{pulling ? t("sync.pulling") : t("sync.pull", { pc: namesOf(sharing, "theirs") })}</Button>;
}

/** How this project compares with the one on the other PCs, in a row of the overview. What is new there is taken over
 *  with the button over the page. */
export function SyncItem() {
  const project = useStore((state) => state.project);
  const pcs = useStore((state) => state.pcs);
  const sharing = useStore((state) => state.sharing);
  const pulling = useStore((state) => state.pulling);
  const running = useStore((state) => state.detail?.running ?? false);
  const state = syncState(pcs, sharing);
  if (!project || state === null) return null;
  const busy = sharing?.pcs.filter((pc) => pc.doing).map((pc) => t("sync.working", { pc: pc.pc.name, done: pc.doing?.done ?? 0, total: pc.doing?.tasks ?? 0 })) ?? [];
  const problem = sharing?.pcs.find((pc) => pc.problem)?.problem ?? "";
  const text = {
    off: t("sync.offHint"), private: t("sync.privateHint"), alone: t("sync.alone"),
    news: t("sync.news", { pc: namesOf(sharing, "theirs") }), same: t("sync.same", { pc: namesOf(sharing, "same") }), ours: t("sync.ours", { pc: namesOf(sharing, "ours") }),
    problem: `${t("sync.problem")}. ${rustText(problem)}`,
  }[state];
  const undo = sharing?.undoFrom && state !== "off" && !pulling ? t("sync.undo", { pc: sharing.undoFrom }) : null;
  return (
    <Item picture={<Tile icon={Laptop} />} title={t("sync.title")} text={<span className="sync" data-state={state}>{[text, ...busy].join(" ")}</span>}
      end={<>
        {undo && <IconButton small kind="quiet" icon={Undo2} disabled={running} name={undo} onClick={() => void undoPull(project)} />}
        {state === "off" && <Button small onClick={() => go("pcs")}>{t("sync.connect")}</Button>}
        {state === "private" && <Button small onClick={() => void shareProject(project, true)}>{t("sync.share")}</Button>}
        {state === "problem" && <Button small onClick={() => void loadSharing()}>{t("sync.askAgain")}</Button>}
      </>} />
  );
}

/** Both PCs changed the same lines: the user says whose version stays. Shown wherever the pull began. */
export function ClashDialog() {
  const clash = useStore((state) => state.clash);
  const pulling = useStore((state) => state.pulling);
  if (!clash) return null;
  const { project, pc, files } = clash;
  return (
    <Dialog title={t("clash.title", { count: files.length })} close={{ name: t("common.closeQuestion"), run: closeClash }}
      actions={<>
        <Button id="clash-ours" disabled={pulling} onClick={() => void pullProject(project, "ours")}>{t("clash.ours")}</Button>
        <Button id="clash-theirs" disabled={pulling} onClick={() => void pullProject(project, "theirs")}>{t("clash.theirs", { pc })}</Button>
      </>}>
      <p>{t("clash.body", { pc })}</p>
      <ul className="files">
        {files.slice(0, 30).map((file) => <li key={file}>{file}</li>)}
        {files.length > 30 && <li>{t("clash.more", { count: files.length - 30 })}</li>}
      </ul>
    </Dialog>
  );
}
