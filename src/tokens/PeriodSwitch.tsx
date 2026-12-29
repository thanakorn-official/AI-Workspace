import { useState } from "react";
import { t } from "../i18n";
import { PERIODS, type Period } from "./tokens-model";

const SAVED = "noah.tokens.period";

/** The period the user chose last, on any page about usage. */
export function usePeriod(): [Period, (next: Period) => void] {
  const [period, setPeriod] = useState<Period>(() => {
    const saved = localStorage.getItem(SAVED);
    return saved !== null && saved in PERIODS ? (saved as Period) : "month";
  });
  return [period, (next) => { setPeriod(next); localStorage.setItem(SAVED, next); }];
}

export function PeriodSwitch({ period, onPeriod }: { period: Period; onPeriod: (next: Period) => void }) {
  return (
    <div className="segmented" role="group" aria-label={t("tokens.period")}>
      {(Object.keys(PERIODS) as Period[]).map((item) => <button key={item} type="button" aria-pressed={item === period} onClick={() => onPeriod(item)}>{t(`tokens.${item}`)}</button>)}
    </div>
  );
}
