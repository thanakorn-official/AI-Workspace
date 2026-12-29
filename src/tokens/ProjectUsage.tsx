/** The Usage page of an open project: what the work in it used, and by whom. */
import { ChartColumn } from "lucide-react";
import { useMemo } from "react";
import { t } from "../i18n";
import { go, useStore } from "../state/store";
import { PeriodSwitch, usePeriod } from "./PeriodSwitch";
import { short } from "./TokenNote";
import { sumOf } from "./work-model";
import { useWork, WorkUsage } from "./WorkUsage";

export function ProjectUsage() {
  const project = useStore((state) => state.project);
  const [period, setPeriod] = usePeriod();
  const { rows, error } = useWork(period);
  const own = useMemo(() => (rows ?? []).filter((row) => row.projectPath.toLowerCase() === project?.toLowerCase()), [rows, project]);
  const sums = { used: sumOf(own), output: own.reduce((sum, row) => sum + row.output, 0), cached: own.reduce((sum, row) => sum + row.cacheRead, 0) };
  return (
    <div className="tokens-page project-usage">
      <div>
        <PeriodSwitch period={period} onPeriod={setPeriod} />
        {error !== "" && <p className="inline-alert" role="alert">{t("work.failed", { reason: error })}</p>}
        {rows === null ? error === "" && <p className="hint" role="status">{t("common.loading")}</p> : own.length === 0 ? <div role="status"><h2>{t("tokens.none")}</h2><p className="hint">{t("work.noneHint")}</p></div> : (
          <>
            <dl className="token-sums">
              <div><dt>{t("tokens.used")}</dt><dd>{short(sums.used)}</dd></div>
              <div><dt>{t("tokens.output")}</dt><dd>{short(sums.output)}</dd></div>
              <div><dt>{t("tokens.cached")}</dt><dd>{short(sums.cached)}</dd></div>
            </dl>
            <section><h2>{t("work.title")}</h2><WorkUsage rows={own} ways={["run", "agent", "task"]} /></section>
          </>
        )}
        <footer className="token-about hint">
          <p>{t("tokens.how")}</p>
          <p>{t("work.where")}</p>
          <button type="button" onClick={() => go("tokens")}><ChartColumn size={15} aria-hidden="true" />{t("work.everything")}</button>
        </footer>
      </div>
    </div>
  );
}
