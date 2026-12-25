/** The steps an agent took, as a timeline: each tool with what it worked on, and commands with IN and OUT. */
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

/** Text in a box, cut to a few lines until it is opened. */
function Output({ label, text, change = false }: { label: string; text: string; change?: boolean }) {
  const [open, setOpen] = useState(false);
  const lines = text.split("\n");
  const long = lines.length > 5 || text.length > 500;
  return (
    <div className="step-io">
      <span className="step-io-label">{label}</span>
      <div className="step-io-body">
        <pre data-cut={(long && !open) || undefined}>
          {change ? lines.map((line, index) => <span key={index} data-sign={line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : undefined}>{`${line}\n`}</span>) : text}
        </pre>
        {long && <button type="button" className="link step-more" aria-expanded={open} onClick={() => setOpen(!open)}>{t(open ? "step.less" : "step.more", { count: lines.length })}</button>}
      </div>
    </div>
  );
}

function Line({ line, names }: { line: StepLine; names: Names }) {
  if (line.kind === "attempt") return <li className="step-mark">{t("progress.attempt", { attempt: line.number })}</li>;
  if (line.kind === "agent") return <li className="step-mark">{names.agent(line.agentId)}</li>;
  if (line.kind === "note") return <li className="step" data-kind="note"><p className="step-note">{line.text}</p></li>;
  return (
    <li className="step" data-kind="tool" data-tool={line.tool} data-failed={line.failed || undefined}>
      <p className="step-head">
        <strong>{toolName(line.tool)}</strong>
        {line.about && <span className="step-about">{line.about}</span>}
        {line.lines !== null && <span className="hint">{line.lines === 1 ? t("step.oneLine") : t("step.lines", { count: line.lines })}</span>}
        {line.failed && <span className="step-failed">{t("step.failed")}</span>}
      </p>
      {(line.input !== "" || line.output !== "") && (
        <div className="step-box">
          {line.input !== "" && <Output label={t("step.in")} text={line.input} />}
          {line.output !== "" && <Output label={line.change ? t("step.change") : t("step.out")} text={line.output} change={line.change} />}
        </div>
      )}
    </li>
  );
}

export function StepTimeline({ lines, working, busy, names }: { lines: readonly StepLine[]; working: WorkingTool | undefined; busy: boolean; names: Names }) {
  const list = useRef<HTMLOListElement>(null);
  const stuck = useRef(true);
  // Follows the newest step unless the user scrolled up to read.
  useEffect(() => {
    const element = list.current;
    if (busy && element && stuck.current) element.scrollTop = element.scrollHeight;
  }, [lines, working, busy]);
  return (
    <ol
      ref={list}
      className="steps"
      onScroll={(event) => {
        const element = event.currentTarget;
        stuck.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
      }}
    >
      {lines.map((line) => <Line key={line.id} line={line} names={names} />)}
      {busy && (
        <li className="step" data-kind="working">
          <p className="step-head">
            <strong>{working ? toolName(working.tool) : t("step.thinking")}</strong>
            {working?.subject && <span className="step-about">{working.subject}</span>}
          </p>
        </li>
      )}
    </ol>
  );
}
