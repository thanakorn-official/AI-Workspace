/** The Usage page of an open project: what the work in it used, and by whom. */
import { Bones, Button, Empty, Hint, Problem, Section, Stats } from "@noah/ui";
import { ChartColumn } from "@noah/ui/signs";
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
  return (
    <div className="stack usage">
      <div className="toolbar"><PeriodSwitch period={period} onPeriod={setPeriod} /><Button kind="quiet" icon={ChartColumn} onClick={() => go("tokens")}>{t("work.everything")}</Button></div>
      {error !== "" && <Problem>{t("work.failed", { reason: error })}</Problem>}
      {rows === null ? error === "" && <Bones label={t("common.loading")} /> : own.length === 0 ? <Empty title={t("tokens.none")} text={t("work.noneHint")} /> : <>
        <Stats items={[
          { name: t("tokens.used"), value: short(sumOf(own)) },
          { name: t("tokens.output"), value: short(own.reduce((sum, row) => sum + row.output, 0)) },
          { name: t("tokens.cached"), value: short(own.reduce((sum, row) => sum + row.cacheRead, 0)) },
        ]} />
        <Section title={t("work.title")}><WorkUsage rows={own} ways={["run", "agent", "task"]} /></Section>
      </>}
      <footer className="fine"><Hint>{t("tokens.how")}</Hint><Hint>{t("work.where")}</Hint></footer>
    </div>
  );
}
