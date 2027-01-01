/** Small pieces several pages share. */
import { Badge, Button, Dialog, Logo, Moai } from "@noah/ui";
import { workspace as statue } from "@noah/ui/statues/workspace";
import type { ReactNode } from "react";
import type { ModelInfo } from "../bindings/ModelInfo";
import type { ProviderId } from "../bindings/ProviderId";
import { language, statusLabel, t } from "../i18n";
import { useStore } from "../state/store";
import { toneOf } from "../workspace/activity-model";
import { NamedIcon } from "./icons";

/** Where a run, a task or an agent stands, in a word; `bare` shows the dot alone. */
export function Status({ status, bare }: { status: string; bare?: boolean }) {
  const name = statusLabel(status);
  return <span className="status" data-status={status} data-bare={bare ? "" : undefined}><Badge dot tone={toneOf(status)}>{bare ? <span className="ui-hidden">{name}</span> : name}</Badge></span>;
}

/** What the Orchestrator has as long as the user gives it nothing else. */
export const LEAD_ICON = "crown";
/** The Orchestrator's picture, wherever it is shown: the foreman with the team behind him, or the icon the user gave it. */
export function LeadIcon({ of, size = 20 }: { of?: string; size?: number }) {
  const own = useStore((state) => state.orchestrator?.icon);
  const icon = of ?? (own || LEAD_ICON);
  return icon === LEAD_ICON ? <Moai of={statue} size={size * 2} /> : <NamedIcon name={icon} size={size} />;
}

const LOGO: Record<ProviderId, string> = { claude_code: "claude", codex_cli: "codex", antigravity: "antigravity" };

export function providerName(provider: ProviderId): string {
  return t(`provider.${provider}`);
}

export function ProviderLogo({ provider, size = 18 }: { provider: ProviderId; size?: number }) {
  return <Logo of={LOGO[provider]} size={size} />;
}

export function modelLabel(model: string): string {
  return model === "auto" ? t("model.auto") : model;
}

/** The models of a CLI for a list to pick from, with the chosen one even if the CLI does not name it any more. */
export function modelOptions(models: readonly ModelInfo[], chosen: string): Array<readonly [id: string, name: string]> {
  const named = models.filter((model) => model.id !== "auto").map((model) => [model.id, model.name] as const);
  return [["auto", t("model.auto")], ...named, ...(chosen !== "auto" && !models.some((model) => model.id === chosen) ? [[chosen, chosen] as const] : [])];
}

const place = () => (language() === "th" ? "th-TH" : "en-GB");

function format(value: string | null | undefined, options: Intl.DateTimeFormatOptions): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(place(), { hourCycle: "h23", ...options }).format(date);
}

export const formatTime = (value: string | null | undefined): string => format(value, { dateStyle: "medium", timeStyle: "short" });
export const formatClock = (value: string): string => format(value, { timeStyle: "medium" });

/** The day before the time, which alone is enough today. */
export function formatMoment(value: string | null | undefined): string {
  const today = value !== null && value !== undefined && new Date(value).toDateString() === new Date().toDateString();
  return format(value, today ? { timeStyle: "short" } : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** A question before something that matters is done. The X, Escape and a press beside it do nothing. */
export function Confirm({ title, children, does, danger, onConfirm, onCancel }: {
  title: string; children: ReactNode;
  /** What the button does, in its own words. */
  does: string;
  danger?: boolean; onConfirm: () => void; onCancel: () => void;
}) {
  return (
    <Dialog title={title} text={children} {...(danger ? { danger } : {})} close={{ name: t("common.closeQuestion"), run: onCancel }}
      actions={<Button kind={danger ? "danger" : "primary"} onClick={onConfirm}>{does}</Button>} />
  );
}
