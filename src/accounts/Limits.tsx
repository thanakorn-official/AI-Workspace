/** What an account has used of its limits, as the CLI reports it. */
import { Badge, Meters } from "@noah/ui";
import type { Usage } from "../bindings/Usage";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { formatMoment } from "../ui/common";

const when = (seconds: number) => formatMoment(new Date(seconds * 1000).toISOString());

export function Limits({ usage: { limitReached, windows } }: { usage: Usage }) {
  if (windows.length === 0) return <p className="nothing">{t("cli.noUsage")}</p>;
  return (
    <div className="limits">
      {limitReached && <Badge tone="danger">{t("cli.limitReached")}</Badge>}
      <Meters items={windows.map(({ label, usedPercent, resetsAt, resetsLabel }) => {
        const resets = resetsAt ? when(resetsAt) : resetsLabel;
        return { name: rustText(label), percent: Math.round(usedPercent), note: resets ? t("cli.resets", { time: resets }) : undefined };
      })} />
    </div>
  );
}
