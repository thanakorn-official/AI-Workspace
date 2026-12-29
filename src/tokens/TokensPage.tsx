/** The Usage page: what is left of each account, and what every AI CLI on this computer used, by day, model, folder and work. */
import { Logo } from "@noah/ui";
import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import type { Source } from "../bindings/Source";
import type { TokenReport } from "../bindings/TokenReport";
import { api, errorText } from "../api";
import { language, t } from "../i18n";
import { PeriodSwitch, usePeriod } from "./PeriodSwitch";
import { QuotaLeft } from "./QuotaLeft";
import { short } from "./TokenNote";
import { useWork, WorkUsage } from "./WorkUsage";
import { CLIS, PERIODS, columnDate, columns, isMonth, ticks, total, used, type Column, type Period } from "./tokens-model";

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
    <div className="token-chart">
      <div className="token-axis" aria-hidden="true">{steps.map((step) => <span key={step} style={{ bottom: `${(step / top) * 100}%` }}>{short(step)}</span>)}</div>
      <div className="token-plot" role="group" tabIndex={0} aria-label={t(isMonth(data[0]!.key) ? "tokens.byMonth" : "tokens.byDay")} onKeyDown={move} onBlur={() => setChosen(null)} onPointerLeave={() => setChosen(null)}>
        {steps.map((step) => <i key={step} style={{ bottom: `${(step / top) * 100}%` }} />)}
        {data.map((column, index) => (
          <div key={column.key} className="token-day" data-chosen={index === chosen || undefined} onPointerEnter={() => setChosen(index)}>
            {column.parts.toReversed().map((part) => <b key={part.cli} data-cli={part.cli} style={{ height: `${(part.used / top) * 100}%` }} />)}
          </div>
        ))}
        {shown && chosen !== null && (
          <div className="token-tip" role="status" style={middle(chosen) < 50 ? { left: `${middle(chosen)}%` } : { right: `${100 - middle(chosen)}%` }}>
            <strong>{dateLabel(shown.key, "long")}</strong>
            {shown.parts.map((part) => <span key={part.cli} data-cli={part.cli}>{NAMES[part.cli]}<em>{short(part.used)}</em></span>)}
            {shown.parts.length !== 1 && <span>{t("tokens.used")}<em>{short(shown.used)}</em></span>}
          </div>
        )}
      </div>
      <div className="token-under" aria-hidden="true">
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
      <dl className="token-sums">
        <div><dt>{t("tokens.used")}</dt><dd>{short(used(all))}</dd></div>
        <div><dt>{t("tokens.output")}</dt><dd>{short(all.output)}</dd></div>
        {all.thinking > 0 && <div><dt>{t("tokens.thinking")}</dt><dd>{short(all.thinking)}</dd></div>}
        <div><dt>{t("tokens.cached")}</dt><dd>{short(all.cacheRead)}</dd></div>
        <div><dt>{t("tokens.answers")}</dt><dd>{short(all.answers)}</dd></div>
      </dl>
      {data.length > 1 && (
        <section>
          <h2>{t(months ? "tokens.byMonth" : "tokens.byDay")}</h2>
          <div className="token-legend">{clis.map((cli) => <span key={cli} data-cli={cli}>{NAMES[cli]}</span>)}</div>
          <Chart data={data} />
          <details>
            <summary>{t("tokens.asTable")}</summary>
            <div className="token-table" tabIndex={0}>
              <table>
                <thead><tr><th>{t(months ? "tokens.monthColumn" : "tokens.day")}</th>{clis.map((cli) => <th key={cli}>{NAMES[cli]}</th>)}<th>{t("tokens.used")}</th></tr></thead>
                <tbody>
                  {data.filter((column) => column.used > 0).reverse().map((column) => (
                    <tr key={column.key}>
                      <th scope="row">{dateLabel(column.key, "long")}</th>
                      {clis.map((cli) => <td key={cli}>{short(column.parts.find((part) => part.cli === cli)?.used ?? 0)}</td>)}
                      <td>{short(column.used)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </section>
      )}
      <section>
        <h2>{t("tokens.byModel")}</h2>
        <div className="token-table">
          <table>
            <thead><tr><th>{t("tokens.model")}</th><th>{t("tokens.answers")}</th><th>{t("tokens.sent")}</th><th>{t("tokens.written")}</th><th>{t("tokens.cache")}</th><th>{t("tokens.used")}</th></tr></thead>
            <tbody>
              {report.models.map(({ source, model, sum }) => (
                <tr key={`${source} ${model}`}>
                  <th scope="row"><span className="inline-icon" title={NAMES[source]}><Logo of={source} size={16} />{model || t("tokens.unknown")}</span></th>
                  <td>{short(sum.answers)}</td>
                  <td>{short(sum.input + sum.cacheWrite)}</td>
                  <td>{short(sum.output)}</td>
                  <td>{short(sum.cacheRead)}</td>
                  <td><strong>{short(used(sum))}</strong></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section>
        <h2>{t("tokens.byFolder")}</h2>
        <ul className="token-folders">
          {report.folders.map(({ folder, sum }) => (
            <li key={folder}>
              <span title={folder}>{folder.split(/[\\/]/).filter(Boolean).pop() ?? t("tokens.unknown")}</span>
              <b style={{ width: `${(used(sum) / most) * 100}%` }} />
              <strong>{short(used(sum))}</strong>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

/** The work done in this program, apart from what the CLIs did elsewhere. */
function OwnWork({ period }: { period: Period }) {
  const { rows, error } = useWork(period);
  if (error !== "") return <p className="inline-alert" role="alert">{t("work.failed", { reason: error })}</p>;
  if (!rows || rows.length === 0) return null;
  return <section><h2>{t("work.titleAll")}</h2><p className="hint">{t("work.aboutAll")}</p><WorkUsage rows={rows} /></section>;
}

export function TokensPage() {
  const [period, setPeriod] = usePeriod();
  const { report, read, error } = useReport(period);
  const empty = !report || report.models.length === 0;
  return (
    <div className="page tokens-page">
      <div>
        <header className="page-head">
          <div><h1>{t("tokens.title")}</h1><p className="hint">{t("tokens.about")}</p></div>
          <PeriodSwitch period={period} onPeriod={setPeriod} />
        </header>
        <QuotaLeft />
        {error && <p className="inline-alert" data-tone="danger" role="alert">{t("tokens.failed", { reason: error })}</p>}
        {!empty ? <Numbers report={report} period={period} /> : !error && (read
          ? <div role="status"><h2>{t("tokens.none")}</h2><p className="hint">{t("tokens.noneHint")}</p></div>
          : <p className="hint" role="status">{t("tokens.reading")}</p>)}
        <OwnWork period={period} />
        <footer className="token-about hint"><p>{t("tokens.how")}</p><p>{t("tokens.where")}</p>{report?.models.some((model) => model.source === "antigravity") && <p>{t("tokens.dates")}</p>}</footer>
      </div>
    </div>
  );
}
