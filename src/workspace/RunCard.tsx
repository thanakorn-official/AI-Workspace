/** Over the project's pages: which run is open, how far it is, what stopped it, and the buttons that steer it. */
import { Badge, Button, Menu, Note } from "@noah/ui";
import { Check, ChevronDown, FileDiff, OctagonAlert, Pause, Play, RotateCcw, Square, TriangleAlert, Undo2, X } from "@noah/ui/signs";
import { useState } from "react";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { NONE, notify, openView, pick, runAction, selectNames, undoRun, useStore } from "../state/store";
import { Confirm, Status, formatMoment } from "../ui/common";
import { FixButton, fixReason, lookAt, useFixes } from "./Fixes";
import { flowOf, goOf, type FlowState } from "./go-model";
import { runTitle } from "./run-title";
import { nodeId } from "./tree-model";

/** The first thing that waits for the user. The rest is a click away on the overview, which lists them all itself;
 *  the tasks begin with the failed ones. */
function Why() {
  const view = useStore((state) => state.view);
  const fixes = useFixes();
  const fix = fixes.find((item) => item.kind !== "paused" || item.text !== "");
  if (!fix || view === "overview" || (view === "tasks" && fix.task)) return null;
  const { task } = fix;
  return (
    <div id="run-why">
      <Note tone={fix.tone} icon={fix.tone === "danger" ? OctagonAlert : TriangleAlert} title={task ? task.task.title : fixReason(fix)} text={<>{task && fixReason(fix)} {fix.text !== "" && <span className="run-reason" title={rustText(fix.text)}>{rustText(fix.text)}</span>}</>}>
        {fixes.length > 1 && <Button small kind="quiet" onClick={() => openView("overview")}>{t("fix.more", { count: fixes.length - 1 })}</Button>}
        {task && <Button small onClick={() => lookAt(task.taskId)}>{t("fix.look")}</Button>}
        {/* Trying again and going on stand among the run's own buttons already. */}
        {fix.action !== "retry" && fix.action !== "resume" && <FixButton fix={fix} />}
      </Note>
    </div>
  );
}

function Dot({ state, number }: { state: FlowState; number: number }) {
  return <i aria-hidden="true">{state === "done" ? <Check size={13} /> : state === "failed" ? <X size={13} /> : state === "stopped" ? <Pause size={11} /> : number}</i>;
}

function Titles({ name, titles }: { name: string; titles: string[] }) {
  const [first, ...rest] = titles;
  return <span className="run-now" title={titles.join("\n")}><b>{name}</b> <span>{first}</span>{rest.length > 0 && <small>{t("go.more", { count: rest.length })}</small>}</span>;
}

/** Plan, do, check: where the work is now, in one line. It leads to the tasks. */
function Flow() {
  const tasks = useStore((state) => state.detail?.tasks ?? NONE);
  const status = useStore((state) => state.detail?.session?.status ?? null);
  const accounts = useStore(selectNames);
  const go = goOf(status, tasks);
  if (go.total === 0 && go.stage === null) return null;
  const flow = flowOf(status, go.total);
  return (
    <button type="button" id="run-flow" className="run-flow" title={t("go.open")} onClick={() => openView("tasks")}>
      <span className="run-steps">
        {(["plan", "do", "check"] as const).map((part, index) => (
          <span key={part} data-state={flow[index]}>
            <Dot state={flow[index]!} number={index + 1} />
            {t(`go.${part}`)}
            {part === "do" && go.total > 0 && <><b title={t("go.count", { done: go.done, total: go.total })}>{go.done}/{go.total}</b><span className="ui-track"><span style={{ width: `${(go.done / go.total) * 100}%` }} /></span></>}
          </span>
        ))}
      </span>
      <span className="run-facts">
      {go.failed > 0 && <Badge tone="danger">{t("go.failed", { count: go.failed })}</Badge>}
      {go.stage ? <span className="run-now"><b>{t("go.now")}</b> <span>{t(`go.${go.stage}`)}</span></span> : go.working.length > 0 && <Titles name={t("go.now")} titles={go.working} />}
      {go.next.length > 0 && <Titles name={t("go.next")} titles={go.next} />}
      {accounts !== "" && <span className="run-now" title={accounts}><b>{t("go.accounts")}</b> <span>{accounts}</span></span>}
      </span>
    </button>
  );
}

export function RunCard() {
  const detail = useStore((state) => state.detail);
  const summary = useStore((state) => state.runs.find((run) => run.id === state.runId) ?? null);
  const [asking, setAsking] = useState<"undo" | "stop" | null>(null);
  const [undoing, setUndoing] = useState(false);
  const session = detail?.session ?? null;
  if (!summary && !session) return <Why />;
  const status = session?.status ?? summary?.status ?? "idle";
  const running = detail?.running ?? false;
  const imported = summary?.source !== undefined && summary.source !== "noah";
  const stoppable = !running && ["idle", "paused", "blocked"].includes(status);
  const canUndo = !running && session?.checkpointRef != null;
  const requirement = summary?.requirement ?? session?.requirement ?? "";

  const confirm = async () => {
    const action = asking;
    setAsking(null);
    if (action === "stop") return runAction("stop");
    setUndoing(true);
    const count = await undoRun();
    setUndoing(false);
    if (count !== undefined) notify("info", t("run.undone", { count }));
  };

  return (
    <>
      <section className="run" id="run" aria-label={t("run.name")}>
        <div className="run-top">
          <h2 title={requirement}><button type="button" id="run-title" onClick={() => pick(nodeId.orchestrator)}>{runTitle(requirement).title}</button></h2>
          <Status status={running && status === "paused" ? "executing" : status} />
          <time dateTime={summary?.createdAt ?? session?.createdAt}>{formatMoment(summary?.createdAt ?? session?.createdAt)}</time>
          {imported && <Badge>{t("run.imported")}</Badge>}
          {!imported && (
            <div className="ui-actions">
              {running && (
                <Menu id="run-pause" small icon={Pause} side="end" name={t("run.pauseHow")} title={t("run.pauseHow")} face={<>{t("run.pauseShort")}<ChevronDown size={15} aria-hidden="true" /></>}
                  items={(["pause", "pauseNow"] as const).map((action) => ({ key: action, name: t(`run.${action}`), hint: t(`run.${action}Hint`), run: () => void runAction(action) }))} />
              )}
              {canUndo && <Button id="run-undo" small icon={Undo2} disabled={undoing} onClick={() => setAsking("undo")}>{undoing ? t("run.undoing") : t("run.undo")}</Button>}
              {(running || stoppable) && <Button id="run-stop" small icon={Square} onClick={() => setAsking("stop")}>{t("run.stop")}</Button>}
              {stoppable && <Button id="run-resume" small kind="primary" icon={Play} onClick={() => void runAction("resume")}>{t("run.resume")}</Button>}
              {status === "failed" && !running && <Button id="run-retry" small kind="primary" icon={RotateCcw} onClick={() => void runAction("retry")}>{t("run.retry")}</Button>}
              {status === "completed" && !running && <Button id="see-files" small kind="primary" icon={FileDiff} onClick={() => openView("files")}>{t("run.seeFiles")}</Button>}
            </div>
          )}
        </div>
        <Flow />
      </section>
      <Why />
      {asking && (
        <Confirm danger title={t(asking === "undo" ? "run.undoTitle" : "run.stopTitle")} does={t(asking === "undo" ? "run.undoConfirm" : "run.stopConfirm")} onConfirm={() => void confirm()} onCancel={() => setAsking(null)}>
          {t(asking === "undo" ? "run.undoBody" : "run.stopBody")}
        </Confirm>
      )}
    </>
  );
}
