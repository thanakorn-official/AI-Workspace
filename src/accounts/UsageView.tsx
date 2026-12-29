/** What an account has used of its limits, as the CLI reports it. */
import type { ReactNode } from "react";
import type { Usage } from "../bindings/Usage";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { formatTime } from "../ui/common";

/** One limit: how much of it is used, as a percentage and a bar. */
export function MeterRow({ label, percent, resets, children }: { label: string; percent: number; resets?: string | null; children?: ReactNode }) {
  const used = Math.round(percent);
  return (
    <div className="meter-row">
      <span className="meter-label">{label}</span>
      <span className="meter-value" title={t("cli.used", { percent: used })}>{used}%</span>
      <meter min={0} max={100} low={70} high={90} optimum={0} value={used} aria-label={label}>{used}%</meter>
      {resets && <span className="hint">{t("cli.resets", { time: resets })}</span>}
      {children}
    </div>
  );
}

const when = (seconds: number) => formatTime(new Date(seconds * 1000).toISOString());

export function UsageView({ usage }: { usage: Usage }) {
  return (
    <div className="usage">
      {usage.plan && <p className="hint">{t("cli.plan", { plan: usage.plan })}</p>}
      {usage.limitReached && <p className="inline-alert" data-tone="danger">{t("cli.limitReached")}</p>}
      {usage.windows.map((window) => (
        <MeterRow key={window.id} label={rustText(window.label)} percent={window.usedPercent} resets={window.resetsAt ? when(window.resetsAt) : window.resetsLabel} />
      ))}
      {usage.windows.length === 0 && <p className="hint">{t("cli.noUsage")}</p>}
    </div>
  );
}
