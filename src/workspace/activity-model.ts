/** Turns stored run events, NOAH 2's own and those imported from NOAH 1, into activity lines. */
import type { StateTone } from "@noah/ui";
import type { EngineEvent } from "../bindings/EngineEvent";
import type { ProviderId } from "../bindings/ProviderId";
import type { StoredEvent } from "../bindings/StoredEvent";
import { en } from "../i18n/en";
import { statusLabel, t, type MessageKey } from "../i18n";
import { rustText } from "../i18n/rust-text";

export interface ActivityLine {
  id: string;
  time: string;
  tone: StateTone;
  title: string;
  detail: string;
  taskId: string | null;
}

/** Blue is being worked on, green is finished well, amber waits for somebody or goes round again, red went wrong. */
export function toneOf(status: string): StateTone {
  switch (status) {
    case "completed":
      return "good";
    case "failed":
      return "danger";
    case "paused":
    case "interrupted":
    case "changes_requested":
    case "retrying":
    case "blocked":
    case "awaiting_approval":
    case "awaiting_plan_approval":
      return "warn";
    case "planning":
    case "executing":
    case "integrating":
    case "assigned":
    case "running":
    case "reviewing":
    case "review":
    case "verifying":
      return "accent";
    default:
      return "plain";
  }
}

function isEngineEvent(value: unknown): value is EngineEvent {
  if (typeof value !== "object" || value === null) return false;
  const type = (value as { type?: unknown }).type;
  return typeof type === "string" && ["run_status", "task_status", "agent", "files_restored", "plan", "switched", "account"].includes(type);
}

function text(value: unknown): string {
  if (typeof value !== "object" || value === null) return "";
  const record = value as Record<string, unknown>;
  for (const key of ["message", "summary", "detail", "reason", "error", "title"]) {
    const found = record[key];
    if (typeof found === "string" && found.trim() !== "") return found;
  }
  return "";
}

/** How lines name tasks and agents: by title and name when the run's lists are known. */
export interface Names {
  task(id: string): string;
  agent(id: string): string;
}

const BY_ID: Names = { task: (id) => id, agent: (id) => id };

/** Runs from before accounts could be chosen name none. */
function withAccount(provider: ProviderId, account: string | null | undefined): string {
  return account ? `${t(`provider.${provider}`)} ${account}` : t(`provider.${provider}`);
}

/** What a state adds to its own name: some only repeat it. */
function beside(status: string, detail: string): string {
  const says = rustText(detail);
  return says === statusLabel(status) ? "" : says;
}

export function describe(event: StoredEvent, names: Names = BY_ID): ActivityLine {
  const base = { id: event.id, time: event.timestamp, taskId: null as string | null };
  const payload = event.payload;
  if (!isEngineEvent(payload)) return legacy(event);
  switch (payload.type) {
    case "run_status":
      return { ...base, tone: toneOf(payload.status), title: t("activity.run", { status: statusLabel(payload.status) }), detail: beside(payload.status, payload.detail) };
    case "task_status":
      return {
        ...base,
        taskId: payload.task_id,
        tone: toneOf(payload.status),
        title: t("activity.task", { task: names.task(payload.task_id), status: statusLabel(payload.status) }),
        detail: beside(payload.status, payload.detail),
      };
    case "files_restored":
      return {
        ...base,
        taskId: payload.task_id,
        tone: "warn",
        title: t("activity.restored", { count: payload.paths.length }),
        detail: [rustText(payload.reason), payload.paths.slice(0, 8).join(", ")].filter(Boolean).join(": "),
      };
    case "plan":
      return { ...base, tone: "plain", title: t("activity.plan", { count: payload.plan.tasks.length }), detail: payload.plan.goal };
    case "switched":
      return {
        ...base,
        taskId: payload.task_id,
        tone: "warn",
        title: t("activity.switched", { from: withAccount(payload.from, payload.from_account), to: withAccount(payload.to, payload.to_account) }),
        detail: rustText(payload.reason),
      };
    case "account":
      return {
        ...base,
        taskId: payload.task_id,
        tone: "plain",
        title: t("activity.account", { agent: names.agent(payload.agent_id), account: withAccount(payload.provider, payload.account) }),
        detail: "",
      };
    case "agent": {
      const inner = payload.event;
      const who = { ...base, taskId: payload.task_id };
      if (inner.type === "command") {
        return { ...who, tone: inner.record.failed ? "danger" : "plain", title: t(inner.record.failed ? "activity.commandFailed" : "activity.command", { agent: names.agent(payload.agent_id) }), detail: inner.record.command };
      }
      if (inner.type === "rate_limit") {
        return { ...who, tone: "warn", title: t("activity.rateLimit", { agent: names.agent(payload.agent_id) }), detail: inner.limit.usedPercent === null ? inner.limit.kind : `${inner.limit.kind} ${Math.round(inner.limit.usedPercent)}%` };
      }
      if (inner.type === "session") {
        return { ...who, tone: "plain", title: t("activity.session", { agent: names.agent(payload.agent_id) }), detail: "" };
      }
      return { ...who, tone: "plain", title: names.agent(payload.agent_id), detail: inner.type === "text" ? inner.text : inner.type === "step" ? inner.record.subject : inner.type === "working" ? inner.subject : "" };
    }
  }
}

/** An event NOAH 1 saved. Its task ids belong to NOAH 1, so lines do not link to the tree. */
function legacy(event: StoredEvent): ActivityLine {
  const payload = typeof event.payload === "object" && event.payload !== null ? (event.payload as Record<string, unknown>) : {};
  const field = (name: string) => (typeof payload[name] === "string" ? (payload[name] as string) : "");
  const base = { id: event.id, time: event.timestamp, taskId: null, detail: text(payload) };
  const status = field("status");
  if (event.type === "task.state") {
    return { ...base, tone: toneOf(status), title: t("activity.task", { task: field("taskId"), status: statusLabel(status) }) };
  }
  if (event.type === "session.state") {
    return { ...base, tone: toneOf(status), title: t("activity.run", { status: statusLabel(status) }) };
  }
  const key = `legacy.${event.type}`;
  const tone: StateTone = event.type.endsWith(".failed") || field("verdict") === "FAIL" ? "danger" : event.type === "session.completed" ? "good" : "plain";
  if (!(key in en)) return { ...base, tone, title: event.type };
  return { ...base, tone, title: t(key as MessageKey, { agent: field("agentId"), task: field("taskId"), verdict: field("verdict") }) };
}
