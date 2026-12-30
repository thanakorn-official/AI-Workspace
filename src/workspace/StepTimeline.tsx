/** The steps an agent took, as a timeline: each tool with what it worked on, and a command with what came of it. */
import { useEffect, useRef, useState } from "react";
import { t, type MessageKey } from "../i18n";
import type { Names } from "./activity-model";
import type { StepLine } from "./steps-model";

/** A tool the agent has started and not finished. */
export interface WorkingTool {
  tool: string;
  subject: string;
}

const TOOLS: Record<string, MessageKey> = {
  Bash: "step.command",
  PowerShell: "step.command",
  Shell: "step.command",
  Read: "step.read",
  Grep: "step.search",
  Glob: "step.search",
  Edit: "step.edit",
  Update: "step.edit",
  Write: "step.write",
  Add: "step.write",
  Delete: "step.delete",
};

function toolName(tool: string): string {
  const key = TOOLS[tool];
  return key ? t(key) : tool;
}

/** Keeps the end of a list in view while it grows, unless the user scrolled up to read. */
export function useFollow<E extends HTMLElement>(on: boolean, ...grows: unknown[]) {
  const list = useRef<E>(null);
  const stuck = useRef(true);
  useEffect(() => {
    const element = list.current;
    if (on && element && stuck.current) element.scrollTop = element.scrollHeight;
    // What makes it grow is the caller's to say.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, ...grows]);
  const onScroll = () => {
    const element = list.current;
    if (element) stuck.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
  };
  return { ref: list, onScroll };
}

/** Text in a box, cut to a few lines until it is opened. */
function Output({ label, text, kind }: { label: string; text: string; kind: "command" | "output" | "change" }) {
  const [open, setOpen] = useState(false);
  const lines = text.split("\n");
  const long = lines.length > 5 || text.length > 500;
  return (
    <div className="step-io" data-kind={kind}>
      <pre className="code" aria-label={label} data-cut={long && !open ? "" : undefined}>
        {kind === "change" ? lines.map((line, index) => <span key={index} data-sign={line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : undefined}>{`${line}\n`}</span>) : text}
      </pre>
      {long && <button type="button" className="link" aria-expanded={open} onClick={() => setOpen(!open)}>{t(open ? "step.less" : "step.more", { count: lines.length })}</button>}
    </div>
  );
}

function Line({ line, names }: { line: StepLine; names: Names }) {
  if (line.kind === "attempt") return <li data-kind="mark">{t("progress.attempt", { attempt: line.number })}</li>;
  if (line.kind === "agent") return <li data-kind="mark">{names.agent(line.agentId)}</li>;
  if (line.kind === "note") return <li data-kind="note"><p>{line.text}</p></li>;
  return (
    <li data-kind="tool" data-tool={line.tool} data-failed={line.failed ? "" : undefined}>
      <p>
        <strong>{toolName(line.tool)}</strong>
        {line.about && <span className="step-about">{line.about}</span>}
        {line.lines !== null && <small>{line.lines === 1 ? t("step.oneLine") : t("step.lines", { count: line.lines })}</small>}
        {line.failed && <em>{t("step.failed")}</em>}
      </p>
      {line.input !== "" && <Output kind="command" label={t("step.in")} text={line.input} />}
      {line.output !== "" && <Output kind={line.change ? "change" : "output"} label={line.change ? t("step.change") : t("step.out")} text={line.output} />}
    </li>
  );
}

export function StepTimeline({ lines, working, busy, names }: { lines: readonly StepLine[]; working: WorkingTool | undefined; busy: boolean; names: Names }) {
  const follow = useFollow<HTMLOListElement>(busy, lines, working);
  return (
    <ol className="steps" tabIndex={0} aria-label={t("step.name")} {...follow}>
      {lines.map((line) => <Line key={line.id} line={line} names={names} />)}
      {busy && <li data-kind="working"><p><strong>{working ? toolName(working.tool) : t("step.thinking")}</strong>{working?.subject && <span className="step-about">{working.subject}</span>}</p></li>}
    </ol>
  );
}
