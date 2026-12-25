/** Small pieces several pages share. */
import { IconButton, Logo } from "@noah/ui";
import { X } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import type { ProviderId } from "../bindings/ProviderId";
import { language, statusLabel, t } from "../i18n";
import { toneOf } from "../workspace/activity-model";

export function StatusChip({ status }: { status: string }) {
  return (
    <span className="chip" data-tone={toneOf(status)} data-status={status}>
      <span className="chip-dot" aria-hidden="true" />
      {statusLabel(status)}
    </span>
  );
}

const LOGO: Record<ProviderId, string> = { claude_code: "claude", codex_cli: "codex", antigravity: "antigravity" };

export function providerName(provider: ProviderId): string {
  return t(`provider.${provider}`);
}

export function ProviderIcon({ provider, size = 16 }: { provider: ProviderId; size?: number }) {
  return <Logo of={LOGO[provider]} size={size} />;
}

export function modelLabel(model: string): string {
  return model === "auto" ? t("model.auto") : model;
}

export function formatTime(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(language() === "th" ? "th-TH" : "en-GB", { dateStyle: "medium", timeStyle: "short" }).format(date);
}

export function formatClock(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(language() === "th" ? "th-TH" : "en-GB", { timeStyle: "medium" }).format(date);
}

interface ConfirmProps {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** A modal question. Escape and the X both close it without acting. */
export function Confirm({ open, title, children, confirmLabel, danger = false, onConfirm, onCancel }: ConfirmProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) element.showModal();
    if (!open && element.open) element.close();
  }, [open]);
  return (
    <dialog ref={dialog} className="dialog" aria-labelledby="dialog-title" onCancel={(event) => { event.preventDefault(); onCancel(); }}>
      <header>
        <h2 id="dialog-title">{title}</h2>
        <IconButton kind="quiet" icon={X} name={t("common.closeQuestion")} autoFocus onClick={onCancel} />
      </header>
      <div className="dialog-body">{children}</div>
      <div className="dialog-actions">
        <button type="button" className={danger ? "button-danger" : "button-primary"} onClick={onConfirm}>{confirmLabel}</button>
      </div>
    </dialog>
  );
}

export function EmptyState({ title, body, action }: { title: string; body: string; action?: ReactNode }) {
  return (
    <div className="empty">
      <h2>{title}</h2>
      <p>{body}</p>
      {action}
    </div>
  );
}
