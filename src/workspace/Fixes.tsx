/** What waits for the user: what went wrong, how to put it right, and the button that does it. */
import { CircleCheck, OctagonAlert, Play, RotateCcw, TriangleAlert, type LucideIcon } from "lucide-react";
import { useMemo } from "react";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { chooseCommandAgents, go, openAgentsTab, openView, pick, runAction, useStore } from "../state/store";
import { fixesOf, type Fix, type FixAction } from "./fix-model";
import { nodeId } from "./tree-model";

export function useFixes(): Fix[] {
  const detail = useStore((state) => state.detail);
  const engineProblem = useStore((state) => state.overview?.engineProblem ?? null);
  return useMemo(() => fixesOf(detail, engineProblem), [detail, engineProblem]);
}

const ICONS: Partial<Record<FixAction, LucideIcon>> = { retry: RotateCcw, resume: Play };

function act(action: FixAction): void {
  if (action === "retry" || action === "resume") void runAction(action);
  else if (action === "accounts") go("accounts");
  else if (action === "commands") chooseCommandAgents("");
  else {
    go("agents");
    openAgentsTab("agents");
  }
}

/** The reason in a few words: "The reviewer did not accept the work". */
export function fixReason(fix: Fix): string {
  return fix.kind === "paused" ? t("fix.paused") : fix.kind === "run" ? t("fix.run") : fix.kind === "engine" ? t("fix.engine") : t(`reason.${fix.kind}`);
}

/** The button that goes with a fix. Several failed tasks are tried again together, so only one place shows Retry as the thing to do. */
export function FixButton({ fix, primary = false }: { fix: Fix; primary?: boolean }) {
  if (!fix.action) return null;
  const Icon = ICONS[fix.action];
  const action = fix.action;
  return <button type="button" className={primary ? "button-primary" : undefined} onClick={() => act(action)}>{Icon && <Icon size={15} aria-hidden="true" />}{t(`fix.do.${action}`)}</button>;
}

/** Shows the task in the tree with its details open. */
export function lookAt(taskId: string): void {
  openView("workflow");
  pick(nodeId.task(taskId));
}

export function Fixes({ fixes, onLeave }: { fixes: readonly Fix[]; onLeave?: () => void }) {
  if (fixes.length === 0) return <p className="fix-none"><CircleCheck size={17} aria-hidden="true" />{t("fix.none")}</p>;
  return (
    <ul className="fixes">
      {fixes.map((fix) => {
        const Icon = fix.tone === "danger" ? OctagonAlert : TriangleAlert;
        return (
          <li key={fix.id} data-tone={fix.tone} data-kind={fix.kind}>
            <Icon size={18} aria-hidden="true" />
            <div>
              <h3>{fix.task ? fix.task.task.title : fixReason(fix)}</h3>
              {fix.task && <p className="fix-reason">{fixReason(fix)}</p>}
              {fix.text !== "" && <p className="fix-text">{rustText(fix.text)}</p>}
              <p className="fix-how"><b>{t("fix.how")}</b> {t(`fix.how.${fix.kind}`)}</p>
              {fix.holds > 0 && <p className="hint">{t("fix.holds", { count: fix.holds })}</p>}
              <div className="fix-actions" onClick={onLeave}>
                <FixButton fix={fix} />
                {fix.task && <button type="button" onClick={() => lookAt(fix.task!.taskId)}>{t("fix.look")}</button>}
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
