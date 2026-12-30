/** What waits for the user: what went wrong, how to put it right, and the button that does it. */
import { Button, Note } from "@noah/ui";
import { Download, OctagonAlert, Play, RotateCcw, TriangleAlert, type LucideIcon } from "lucide-react";
import { useMemo } from "react";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { chooseCommandAgents, go, openAgents, openLink, openView, pick, runAction, useStore } from "../state/store";
import { fixesOf, type Fix, type FixAction } from "./fix-model";
import { nodeId } from "./tree-model";

export function useFixes(): Fix[] {
  const detail = useStore((state) => state.detail);
  const engineProblem = useStore((state) => state.overview?.engineProblem ?? null);
  return useMemo(() => fixesOf(detail, engineProblem), [detail, engineProblem]);
}

const ICONS: Partial<Record<FixAction, LucideIcon>> = { retry: RotateCcw, resume: Play, git: Download };
const GIT = "https://git-scm.com/downloads/win";

function act(action: FixAction): void {
  if (action === "retry" || action === "resume") void runAction(action);
  else if (action === "accounts") go("accounts");
  else if (action === "commands") chooseCommandAgents("");
  else if (action === "git") openLink(GIT);
  else openAgents();
}

/** The reason in a few words: "The reviewer did not accept the work". */
export function fixReason(fix: Fix): string {
  return fix.kind === "paused" ? t("fix.paused") : fix.kind === "run" ? t("fix.run") : fix.kind === "engine" ? t("fix.engine") : t(`reason.${fix.kind}`);
}

/** What to do about it; why nothing can run on this PC says that itself. */
export function fixHow(fix: Fix): string | null {
  return fix.kind === "engine" ? null : t(`fix.how.${fix.kind}`);
}

/** Nothing can run on this PC yet: why, and where to get what is missing. */
export function NotReady() {
  const problem = useStore((state) => state.overview?.engineProblem ?? null);
  return problem && (
    <Note tone="danger" icon={OctagonAlert} title={t("fix.engine")} text={rustText(problem)}>
      <Button data-fix="git" icon={Download} onClick={() => act("git")}>{t("fix.do.git")}</Button>
    </Note>
  );
}

/** The button that goes with it. */
export function FixButton({ fix }: { fix: Fix }) {
  const { action } = fix;
  return action && <Button small icon={ICONS[action]} data-fix={action} onClick={() => act(action)}>{t(`fix.do.${action}`)}</Button>;
}

/** Shows the task in the tree with its details open. */
export function lookAt(taskId: string): void {
  openView("workflow");
  pick(nodeId.task(taskId));
}

export function Fixes({ fixes }: { fixes: readonly Fix[] }) {
  return (
    <ul className="fixes" aria-label={t("fix.title")}>
      {fixes.map((fix) => {
        const Icon = fix.tone === "danger" ? OctagonAlert : TriangleAlert;
        const how = fixHow(fix);
        return (
          <li key={fix.id} data-tone={fix.tone} data-kind={fix.kind}>
            <Icon size={20} aria-hidden="true" />
            <div>
              <h3>{fix.task ? fix.task.task.title : fixReason(fix)}</h3>
              {fix.task && <p>{fixReason(fix)}</p>}
              {fix.text !== "" && <p className="fix-text">{rustText(fix.text)}</p>}
              {how && <p><b>{t("fix.how")}</b> {how}</p>}
              {fix.holds > 0 && <p>{t("fix.holds", { count: fix.holds })}</p>}
              <div className="ui-actions">
                <FixButton fix={fix} />
                {fix.task && <Button small kind="quiet" onClick={() => lookAt(fix.task!.taskId)}>{t("fix.look")}</Button>}
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
