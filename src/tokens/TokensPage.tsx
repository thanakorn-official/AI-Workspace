/** The Usage page: what is left of each account, and what every AI CLI on this computer used, by day, model, folder and work. */
import { Bones, Empty, Hint, Logo, Page, Problem, Section, Stats } from "@noah/ui";
import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import type { Source } from "../bindings/Source";
import type { TokenReport } from "../bindings/TokenReport";
import { api, errorText } from "../api";
import { language, t } from "../i18n";
import { PeriodSwitch, usePeriod } from "./PeriodSwitch";
import { Bars } from "./Bars";
import { QuotaLeft } from "./QuotaLeft";
import { short } from "./TokenNote";
import { CLIS, PERIODS, columnDate, columns, isMonth, ticks, total, used, type Column, type Period } from "./tokens-model";
import { useWork, WorkUsage } from "./WorkUsage";

const NAMES: Record<Source, string> = { codex: "Codex", claude: "Claude Code", antigravity: "Antigravity", gemini: "Gemini CLI", copilot: "Copilot CLI" };
/** Logs are looked at again this often while the page is in view. */
const AGAIN = 30_000;

function dateLabel(key: string, style: "short" | "long"): string {
  const options: Intl.DateTimeFormatOptions = isMonth(key)
    ? { month: "short", year: style === "long" ? "numeric" : "2-digit" }
    : { day: "numeric", month: "short", ...(style === "long" && { weekday: "short", year: "numeric" }) };
  return new Intl.DateTimeFormat(language() === "th" ? "th-TH" : "en-GB", options).format(columnDate(key));
}

/** The numbers of the period: what is known at once, then with what the logs gained, again and again. */
function useReport(period: Period) {
  const [report, setReport] = useState<TokenReport | null>(null);
  const [read, setRead] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    let timer = 0;
    const load = async (fresh: boolean) => {
      try {
        const found = await api.tokenReport(PERIODS[period], fresh);
        if (!current) return;
        setReport(found);
        setError("");
      } catch (reason) {
        if (current) setError(errorText(reason));
      }
    };
    const again = async () => {
      if (!document.hidden) {
        await load(true);
        if (current) setRead(true);
      }
      if (current) timer = window.setTimeout(again, AGAIN);
    };
    void load(false).then(() => { if (current) void again(); });
    return () => { current = false; window.clearTimeout(timer); };
  }, [period]);
  return { report, read, error };
}

function Chart({ data }: { data: readonly Column[] }) {
  const [chosen, setChosen] = useState<number | null>(null);
  const steps = ticks(Math.max(...data.map((column) => column.used)));
  const top = steps[steps.length - 1] || 1;
  const every = Math.ceil(data.length / 8);
  const middle = (index: number) => ((index + 0.5) / data.length) * 100;
  const move = (event: KeyboardEvent) => {
    const by = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (event.key === "Escape") setChosen(null);
    if (!by) return;
    event.preventDefault();
    setChosen((now) => Math.min(data.length - 1, Math.max(0, (now ?? data.length - (by > 0 ? 1 : 0)) + by)));
  };
  const shown = chosen === null ? undefined : data[chosen];
  return (
    <div className="chart">
      <div className="chart-axis" aria-hidden="true">{steps.map((step) => <span key={step} style={{ bottom: `${(step / top) * 100}%` }}>{short(step)}</span>)}</div>
      <div className="chart-plot" role="group" tabIndex={0} aria-label={t(isMonth(data[0]!.key) ? "tokens.byMonth" : "tokens.byDay")} onKeyDown={move} onBlur={() => setChosen(null)} onPointerLeave={() => setChosen(null)}>
        {steps.map((step) => <i key={step} style={{ bottom: `${(step / top) * 100}%` }} />)}
        {data.map((column, index) => (
          <div key={column.key} className="chart-day" data-chosen={index === chosen ? "" : undefined} onPointerEnter={() => setChosen(index)}>
            {column.parts.toReversed().map((part) => <b key={part.cli} data-cli={part.cli} style={{ height: `${(part.used / top) * 100}%` }} />)}
          </div>
        ))}
        {shown && chosen !== null && (
          <div className="chart-tip" role="status" style={middle(chosen) < 50 ? { left: `${middle(chosen)}%` } : { right: `${100 - middle(chosen)}%` }}>
            <strong>{dateLabel(shown.key, "long")}</strong>
            {shown.parts.map((part) => <span key={part.cli} data-cli={part.cli}>{NAMES[part.cli]}<em>{short(part.used)}</em></span>)}
            {shown.parts.length !== 1 && <span>{t("tokens.used")}<em>{short(shown.used)}</em></span>}
          </div>
        )}
      </div>
      <div className="chart-under" aria-hidden="true">
        {data.map((column, index) => (data.length - 1 - index) % every === 0 && <span key={column.key} style={{ left: `${middle(index)}%` }}>{dateLabel(column.key, "short")}</span>)}
      </div>
    </div>
  );
}

function Numbers({ report, period }: { report: TokenReport; period: Period }) {
  const data = useMemo(() => columns(report.days, period, new Date()), [report, period]);
  const all = total(report.models.map((model) => model.sum));
  const clis = CLIS.filter((cli) => report.models.some((model) => model.source === cli));
  const most = Math.max(...report.folders.map((folder) => used(folder.sum)), 1);
  const months = isMonth(data[0]!.key);
  return (
    <>
      <Stats items={[
        { name: t("tokens.used"), value: short(used(all)) },
        { name: t("tokens.output"), value: short(all.output), note: all.thinking > 0 ? t("tokens.thinking", { count: short(all.thinking) }) : undefined },
        { name: t("tokens.cached"), value: short(all.cacheRead) },
        { name: t("tokens.answers"), value: short(all.answers) },
      ]} />
      {data.length > 1 && (
        <Section title={t(months ? "tokens.byMonth" : "tokens.byDay")} actions={<div className="chart-legend">{clis.map((cli) => <span key={cli} data-cli={cli}>{NAMES[cli]}</span>)}</div>}>
          <Chart data={data} />
          <details>
            <summary>{t("tokens.asTable")}</summary>
            <div className="wide" tabIndex={0}>
              <table className="ui-table">
                <thead><tr><th>{t(months ? "tokens.monthColumn" : "tokens.day")}</th>{clis.map((cli) => <th key={cli} data-number="">{NAMES[cli]}</th>)}<th data-number="">{t("tokens.used")}</th></tr></thead>
                <tbody>
                  {data.filter((column) => column.used > 0).reverse().map((column) => (
                    <tr key={column.key}>
                      <th scope="row">{dateLabel(column.key, "long")}</th>
                      {clis.map((cli) => <td key={cli} data-number="">{short(column.parts.find((part) => part.cli === cli)?.used ?? 0)}</td>)}
                      <td data-number="">{short(column.used)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </Section>
      )}
      <Section title={t("tokens.byModel")}>
        <div className="wide" tabIndex={0}>
          <table className="ui-table">
            <thead><tr><th>{t("tokens.model")}</th><th data-number="">{t("tokens.used")}</th><th data-number="">{t("tokens.sent")}</th><th data-number="">{t("tokens.written")}</th><th data-number="">{t("tokens.cache")}</th><th data-number="">{t("tokens.answers")}</th></tr></thead>
            <tbody>
              {report.models.map(({ source, model, sum }) => (
                <tr key={`${source} ${model}`}>
                  <th scope="row"><span className="with-logo" title={NAMES[source]}><Logo of={source} size={17} />{model || t("tokens.unknown")}</span></th>
                  <td data-number=""><strong>{short(used(sum))}</strong></td>
                  <td data-number="">{short(sum.input + sum.cacheWrite)}</td>
                  <td data-number="">{short(sum.output)}</td>
                  <td data-number="">{short(sum.cacheRead)}</td>
                  <td data-number="">{short(sum.answers)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
      <Section title={t("tokens.byFolder")}>
        <Bars name={t("tokens.folder")} most={most} rows={report.folders.map(({ folder, sum }) => ({ key: folder, name: folder.split(/[\\/]/).filter(Boolean).pop() ?? t("tokens.unknown"), under: folder, used: used(sum) }))} />
      </Section>
    </>
  );
}

/** The work done in this program, apart from what the CLIs did elsewhere. */
function OwnWork({ period }: { period: Period }) {
  const { rows, error } = useWork(period);
  if (error !== "") return <Problem>{t("work.failed", { reason: error })}</Problem>;
  if (!rows || rows.length === 0) return null;
  return <Section title={t("work.titleAll")} hint={t("work.aboutAll")}><WorkUsage rows={rows} /></Section>;
}

export function TokensPage() {
  const [period, setPeriod] = usePeriod();
  const { report, read, error } = useReport(period);
  const some = report !== null && report.models.length > 0;
  return (
    <Page title={t("tokens.title")} lead={t("tokens.about")} actions={<PeriodSwitch period={period} onPeriod={setPeriod} />}>
      <QuotaLeft />
      {error !== "" && <Problem>{t("tokens.failed", { reason: error })}</Problem>}
      {some ? <Numbers report={report} period={period} /> : error === "" && (read ? <Empty title={t("tokens.none")} text={t("tokens.noneHint")} /> : <Bones label={t("tokens.reading")} />)}
      <OwnWork period={period} />
      <footer className="fine"><Hint>{t("tokens.how")}</Hint><Hint>{t("tokens.where")}</Hint>{report?.models.some((model) => model.source === "antigravity") && <Hint>{t("tokens.dates")}</Hint>}</footer>
    </Page>
  );
}
