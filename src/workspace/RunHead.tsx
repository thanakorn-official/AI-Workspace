/** Over the project's pages: which run is open, how it goes, what stopped it, and the buttons that steer it. */
import { ChevronDown, FileDiff, OctagonAlert, Pause, Play, RotateCcw, Square, TriangleAlert, Undo2 } from "lucide-react";
import { useState } from "react";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { notify, openView, runAction, undoRun, useStore } from "../state/store";
import { Confirm, StatusChip, formatTime } from "../ui/common";
import { Popover } from "../ui/Popover";
import { FixButton, fixReason, lookAt, useFixes } from "./Fixes";
import { runTitle } from "./run-title";

/** The first thing that waits for the user. The rest is a click away on the Overview page. */
function RunWhy() {
  const fixes = useFixes();
  const fix = fixes.find((item) => item.kind !== "paused" || item.text !== "");
  if (!fix) return null;
  const Icon = fix.tone === "danger" ? OctagonAlert : TriangleAlert;
  const { task } = fix;
  return (
    <div className="run-why" data-tone={fix.tone} role="status">
      <Icon size={17} aria-hidden="true" />
      <p title={rustText(fix.text)}><b>{task ? task.task.title : fixReason(fix)}</b> {task && fixReason(fix)} {fix.text !== "" && <span>{rustText(fix.text)}</span>}</p>
      {/* Retry and Resume stand among the run's own buttons already. */}
      {fix.action !== "retry" && fix.action !== "resume" && <FixButton fix={fix} />}
      {task && <button type="button" onClick={() => lookAt(task.taskId)}>{t("fix.look")}</button>}
      {fixes.length > 1 && <button type="button" onClick={() => openView("overview")}>{t("fix.more", { count: fixes.length - 1 })}</button>}
    </div>
  );
}

export function RunHead() {
  const detail = useStore((state) => state.detail);
  const summary = useStore((state) => state.runs.find((run) => run.id === state.runId) ?? null);
  const [asking, setAsking] = useState<"undo" | "stop" | null>(null);
  const session = detail?.session ?? null;
  if (!summary && !session) return <RunWhy />;
  const status = session?.status ?? summary?.status ?? "idle";
  const running = detail?.running ?? false;
  const imported = summary?.source !== undefined && summary.source !== "noah";
  const stoppable = !running && ["idle", "paused", "blocked"].includes(status);
  const canUndo = !running && session?.checkpointRef != null;
  const requirement = summary?.requirement ?? session?.requirement ?? "";
  const { title, more } = runTitle(requirement);

  const confirm = async () => {
    const action = asking;
    setAsking(null);
    if (action === "stop") await runAction("stop");
    if (action === "undo") {
      notify("info", t("run.undoing"));
      const count = await undoRun();
      if (count !== undefined) notify("info", t("run.undone", { count }));
    }
  };

  return (
    <>
      <div className="run-bar">
        <div className="run-title">
          <div title={requirement}>
            <p>{title}</p>
            <span className="hint">{formatTime(summary?.createdAt ?? session?.createdAt)}{more !== "" && ` ${more}`}</span>
          </div>
          <StatusChip status={running && status === "paused" ? "executing" : status} />
          {imported && <span className="tag">{t("run.imported")}</span>}
        </div>
        {!imported && (
          <div className="run-actions">
            {running && (
              <Popover id="run-pause" className="run-pause" label={t("run.pauseHow")} face={<><Pause size={15} aria-hidden="true" />{t("run.pauseShort")}<ChevronDown size={14} aria-hidden="true" /></>}>
                {(close) => (
                  <ul className="menu">
                    {(["pause", "pauseNow"] as const).map((action) => (
                      <li key={action}><button type="button" data-action={action} onClick={() => { close(); void runAction(action); }}><span>{t(`run.${action}`)}<small>{t(`run.${action}Hint`)}</small></span></button></li>
                    ))}
                  </ul>
                )}
              </Popover>
            )}
            {stoppable && (
              <button type="button" className="button-primary" onClick={() => void runAction("resume")}><Play size={15} aria-hidden="true" />{t("run.resume")}</button>
            )}
            {status === "failed" && !running && (
              <button type="button" className="button-primary" onClick={() => void runAction("retry")}><RotateCcw size={15} aria-hidden="true" />{t("run.retry")}</button>
            )}
            {(running || stoppable) && (
              <button type="button" className="run-stop" onClick={() => setAsking("stop")}><Square size={14} aria-hidden="true" />{t("run.stop")}</button>
            )}
            {status === "completed" && !running && (
              <button type="button" id="see-files" className="button-primary" onClick={() => openView("files")}><FileDiff size={15} aria-hidden="true" />{t("run.seeFiles")}</button>
            )}
            {canUndo && (
              <button type="button" onClick={() => setAsking("undo")}><Undo2 size={15} aria-hidden="true" />{t("run.undo")}</button>
            )}
          </div>
        )}
      </div>
      <RunWhy />
      <Confirm
        open={asking !== null}
        title={asking === "undo" ? t("run.undoTitle") : t("run.stopTitle")}
        confirmLabel={asking === "undo" ? t("run.undoConfirm") : t("run.stopConfirm")}
        danger
        onConfirm={() => void confirm()}
        onCancel={() => setAsking(null)}
      >
        <p>{asking === "undo" ? t("run.undoBody") : t("run.stopBody")}</p>
      </Confirm>
    </>
  );
}
