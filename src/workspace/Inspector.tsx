/** The panel beside the page: whatever is picked in the tree, the list or anywhere else a task is named. */
import { Circle, CircleCheck, CircleX, X } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import type { TaskRow } from "../bindings/TaskRow";
import type { Verification } from "../bindings/Verification";
import { following } from "../agents/bulk";
import { t, type MessageKey } from "../i18n";
import { go, openTeams, pick, selectTeam, useStore, NONE } from "../state/store";
import { TokenNote } from "../tokens/TokenNote";
import { tokensOf } from "../tokens/tokens-model";
import { ProviderIcon, StatusChip, formatTime, modelLabel, providerName } from "../ui/common";
import { describe } from "./activity-model";
import { useNames } from "./ActivityPanel";
import { groupName } from "./AgentTree";
import { FixButton, useFixes } from "./Fixes";
import { rustText } from "../i18n/rust-text";
import { readableLive } from "./live-text";
import { reasonKind } from "./progress-model";
import { runTitle } from "./run-title";
import { isStep } from "./steps-model";
import { pointsOf, stageOf, STAGES, type Stage } from "./task-model";
import { isFinished, nodeId, parseAgentNode, teamAgentIds, workflowOf } from "./tree-model";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="field-row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function List({ items, mono = false }: { items: string[]; mono?: boolean }) {
  if (items.length === 0) return <span className="hint">{t("common.none")}</span>;
  return (
    <ul className={mono ? "plain-list mono" : "plain-list"}>
      {items.map((item) => <li key={item}>{item}</li>)}
    </ul>
  );
}

function verificationText(check: Verification): string {
  switch (check.type) {
    case "file_exists":
      return t("verify.fileExists", { path: check.path });
    case "file_contains":
      return t("verify.fileContains", { path: check.path, text: check.text });
    case "git_diff_nonempty":
      return t("verify.changed");
  }
}

interface ReviewOutput {
  verdict?: unknown;
  findings?: unknown;
}

function summaryOf(output: unknown): string | null {
  if (typeof output !== "object" || output === null) return null;
  const summary = (output as { summary?: unknown }).summary;
  return typeof summary === "string" ? summary : null;
}

/** A workflow Review step's verdict and findings, when the output has them. */
function reviewOf(output: unknown): { passed: boolean; findings: string[] } | null {
  if (typeof output !== "object" || output === null) return null;
  const { verdict, findings } = output as ReviewOutput;
  if (verdict !== "PASS" && verdict !== "FAIL") return null;
  const list = Array.isArray(findings) ? findings : [];
  return {
    passed: verdict === "PASS",
    findings: list.flatMap((finding: unknown) => {
      if (typeof finding !== "object" || finding === null) return [];
      const { description, requiredCorrection } = finding as { description?: unknown; requiredCorrection?: unknown };
      return typeof description === "string" ? [typeof requiredCorrection === "string" ? `${description} ${requiredCorrection}` : description] : [];
    }),
  };
}

function Live({ text }: { text: string | undefined }) {
  const readable = useMemo(() => readableLive(text ?? ""), [text]);
  if (!readable) return null;
  return (
    <section className="inspector-section">
      <h3>{t("inspector.live")}</h3>
      <pre className="live-output" aria-live="off">{readable.slice(-1_500)}</pre>
    </section>
  );
}

const STAGE_LABEL: Record<Stage, MessageKey> = { wait: "stage.wait", work: "stage.work", check: "stage.check", done: "stage.done" };

/** The way every task takes, and where this one is on it. */
function StageTrack({ task }: { task: TaskRow }) {
  const at = stageOf(task.status);
  if (at === null) return null;
  const here = STAGES.indexOf(at);
  return (
    <ol className="stage-track" aria-label={t("inspector.progress")}>
      {STAGES.map((stage, index) => {
        const state = index < here || at === "done" ? "done" : index === here ? "now" : "later";
        return <li key={stage} data-state={state} aria-current={state === "now" ? "step" : undefined}>{t(STAGE_LABEL[stage])}</li>;
      })}
    </ol>
  );
}

/** A text of any length, its first lines until the user asks for the rest. */
function Fold({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 420 || text.split("\n").length > 9;
  return (
    <>
      <p className="prose" data-folded={(long && !open) || undefined}>{text}</p>
      {long && <button type="button" className="link hint" aria-expanded={open} onClick={() => setOpen(!open)}>{t(open ? "inspector.less" : "inspector.whole")}</button>}
    </>
  );
}

/** What is asked for now and then: closed, with its size beside the name. */
function More({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  if (count === 0) return null;
  return (
    <details className="inspector-more">
      <summary><h3>{title}</h3><span className="hint">{count}</span></summary>
      {children}
    </details>
  );
}

function TaskLinks({ title, ids }: { title: string; ids: readonly string[] }) {
  const tasks = useStore((state) => state.detail?.tasks ?? NONE);
  if (ids.length === 0) return null;
  return (
    <div>
      <p className="hint">{title}</p>
      <ul className="plain-list">
        {ids.map((id) => {
          const other = tasks.find((item) => item.taskId === id);
          return <li key={id} className="task-line"><button type="button" className="link" onClick={() => pick(nodeId.task(id))}>{other?.task.title ?? id}</button>{other && <StatusChip status={other.status} />}</li>;
        })}
      </ul>
    </div>
  );
}

function TaskView({ task }: { task: TaskRow }) {
  const agents = useStore(selectTeam);
  const policies = useStore((state) => state.policies);
  const live = useStore((state) => state.live[task.taskId]);
  const events = useStore((state) => state.detail?.events ?? NONE);
  const tasks = useStore((state) => state.detail?.tasks ?? NONE);
  const inWorkflow = useStore((state) => (state.detail?.stepAgents.length ?? 0) > 0);
  const lead = useStore((state) => state.orchestrator);
  const own = agents.find((item) => item.id === task.assignedAgentId);
  const agent = own && following(own, lead);
  const team = useStore((state) => state.teams.find((item) => item.id === task.task.team));
  const fix = useFixes().find((item) => item.task?.taskId === task.taskId);
  // A workflow step keeps its own number of tries; other tasks follow their group's rules.
  const maxAttempts = inWorkflow ? agent?.maxAttempts : policies.find((policy) => policy.group === task.task.complexity)?.maxAttempts;
  const names = useNames();
  const lines = events.filter((event) => !isStep(event)).map((event) => describe(event, names)).filter((line) => line.taskId === task.taskId).slice(-12);
  const used = useMemo(() => tokensOf(events).byTask.get(task.taskId), [events, task.taskId]);
  const summary = summaryOf(task.output);
  const review = reviewOf(task.output);
  const points = pointsOf(task);
  const met = points.filter((point) => point.met).length;
  const waited = tasks.filter((other) => other.task.dependencies.includes(task.taskId)).map((other) => other.taskId);
  const { dependencies, allowedPaths, verification } = task.task;
  return (
    <>
      <header className="inspector-head">
        <h2>{task.task.title}</h2>
        <p className="inspector-chips">
          <StatusChip status={task.status} />
          {task.attempt > 0 && <span className="tag" title={t("inspector.attempts")}>{t("tree.attempt", { attempt: maxAttempts ? `${task.attempt}/${maxAttempts}` : task.attempt })}</span>}
          {!inWorkflow && <span className="tag mono" title={t("inspector.id")}>{task.taskId}</span>}
        </p>
      </header>
      <StageTrack task={task} />
      {task.detail && !isFinished(task.status) && !/^Attempt \d+ of \d+$/.test(task.detail) && <p className="inspector-detail">{rustText(task.detail)}</p>}
      {task.detail && isFinished(task.status) && task.status !== "completed" && (
        <div className="inspector-detail" data-tone="danger">
          <strong>{t(`reason.${reasonKind(task.detail)}`)}</strong>
          <p>{rustText(task.detail)}</p>
          {fix && <p className="fix-how"><b>{t("fix.how")}</b> {t(`fix.how.${fix.kind}`)}</p>}
          {fix && fix.holds > 0 && <p>{t("fix.holds", { count: fix.holds })}</p>}
          {fix && <FixButton fix={fix} />}
        </div>
      )}
      <section className="inspector-section">
        <h3>{t("inspector.description")}</h3>
        <Fold text={task.task.description} />
      </section>
      {points.length > 0 && (
        <section className="inspector-section">
          <h3>{t("inspector.acceptance")} {points.some((point) => point.met !== null) && <span className="hint">{met}/{points.length}</span>}</h3>
          <ul className="points">
            {points.map((point) => (
              <li key={point.text} data-met={point.met ?? undefined}>
                {point.met === null ? <Circle size={16} aria-hidden="true" /> : point.met ? <CircleCheck size={16} aria-hidden="true" /> : <CircleX size={16} aria-hidden="true" />}
                <span>{point.text}<span className="visually-hidden"> {t(point.met === null ? "points.open" : point.met ? "points.met" : "points.unmet")}</span></span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {summary && (
        <section className="inspector-section">
          <h3>{t("inspector.result")}</h3>
          <Fold text={summary} />
        </section>
      )}
      {review && review.findings.length > 0 && (
        <section className="inspector-section">
          <h3>{t("inspector.findings")}</h3>
          <List items={review.findings} />
        </section>
      )}
      <Live text={live} />
      <dl className="fields">
        <Field label={t("inspector.agent")}>{agent ? <span className="inline-icon"><ProviderIcon provider={agent.providerId} />{agent.name}</span> : (task.assignedAgentId ?? t("tree.unassigned"))}</Field>
        {agent && <Field label={t("inspector.model")}>{`${providerName(agent.providerId)}, ${modelLabel(agent.modelId)}`}</Field>}
        {team && <Field label={t("inspector.team")}>{team.name}</Field>}
        {!inWorkflow && <Field label={t("inspector.group")}>{groupName(task.task.complexity)}</Field>}
        {review && <Field label={t("inspector.verdict")}>{review.passed ? t("verdict.pass") : t("verdict.fail")}</Field>}
        <Field label={t("inspector.priority")}>{t(`priority.${task.task.priority}`)}</Field>
        {used && <Field label={t("inspector.used")}><TokenNote use={used} /></Field>}
      </dl>
      <More title={t("inspector.files")} count={allowedPaths.length + verification.length}>
        <p className="hint">{t("inspector.allowedPaths")}</p>
        <List items={allowedPaths} mono />
        {verification.length > 0 && <><p className="hint">{t("inspector.checks")}</p><List items={verification.map(verificationText)} /></>}
      </More>
      <More title={t("inspector.related")} count={dependencies.length + waited.length}>
        <TaskLinks title={t("inspector.dependsOn")} ids={dependencies} />
        <TaskLinks title={t("inspector.waitedBy")} ids={waited} />
      </More>
      <More title={t("inspector.history")} count={lines.length}>
        <ol className="mini-log">
          {lines.map((line) => (
            <li key={line.id} data-tone={line.tone}>
              <span>{line.title}</span>
              {line.detail && <small>{line.detail}</small>}
            </li>
          ))}
        </ol>
      </More>
    </>
  );
}

function AgentView({ agentId, teamId }: { agentId: string; teamId: string }) {
  const team = useStore((state) => state.teams.find((item) => item.id === teamId));
  const own = useStore((state) => selectTeam(state).find((item) => item.id === agentId) ?? null);
  const lead = useStore((state) => state.orchestrator);
  const agent = own && following(own, lead);
  const isStep = agentId.startsWith("wf-");
  const tasks = useStore((state) => state.detail?.tasks ?? NONE).filter((task) => task.assignedAgentId === agentId && (task.task.team ?? teamId) === teamId);
  return (
    <>
      <header className="inspector-head">
        <h2>{agent?.name ?? agentId}</h2>
        {!agent && <p className="hint">{t("tree.missingAgent")}</p>}
      </header>
      {agent && (
        <>
          <p className="prose">{agent.description}</p>
          <dl className="fields">
            {team && <Field label={t("inspector.team")}>{team.name}</Field>}
            <Field label={t("inspector.group")}>{groupName(agent.group)}</Field>
            <Field label={t("inspector.cli")}><span className="inline-icon"><ProviderIcon provider={agent.providerId} />{providerName(agent.providerId)}</span></Field>
            <Field label={t("inspector.model")}>{modelLabel(agent.modelId)}</Field>
            <Field label={t("inspector.tools")}>{agent.tools.map((tool) => t(`tool.${tool as "read" | "edit" | "shell"}`)).join(", ")}</Field>
            <Field label={t("inspector.state")}>{agent.enabled ? t("inspector.enabled") : t("tree.disabled")}</Field>
          </dl>
          {isStep ? <p className="hint">{t("inspector.stepAgent")}</p> : <button type="button" onClick={() => go("agents")}>{t("inspector.editAgent")}</button>}
        </>
      )}
      <section className="inspector-section">
        <h3>{t("inspector.tasksInRun")}</h3>
        {tasks.length === 0 ? <p className="hint">{t("inspector.noTasksForAgent")}</p> : (
          <ul className="plain-list">
            {tasks.map((task) => <li key={task.taskId} className="task-line"><button type="button" className="link" onClick={() => pick(nodeId.task(task.taskId))}>{task.task.title}</button><StatusChip status={task.status} /></li>)}
          </ul>
        )}
      </section>
    </>
  );
}

function TeamView({ teamId }: { teamId: string }) {
  const team = useStore((state) => state.teams.find((item) => item.id === teamId));
  const agents = useStore((state) => state.agents).filter((agent) => team && teamAgentIds(team).includes(agent.id));
  const tasks = useStore((state) => state.detail?.tasks ?? NONE).filter((task) => (task.task.team ?? null) === teamId);
  return (
    <>
      <header className="inspector-head">
        <h2>{team?.name ?? t("tree.otherTeam")}</h2>
      </header>
      <p className="prose">{team?.description || t("tree.otherTeamAbout")}</p>
      {team && (
        <dl className="fields">
          <Field label={t("inspector.agents")}>{t("inspector.agentCount", { enabled: agents.filter((agent) => agent.enabled).length, total: agents.length })}</Field>
          <Field label={t("inspector.tasksInRun")}>{String(tasks.length)}</Field>
        </dl>
      )}
      {team && <button type="button" onClick={() => openTeams()}>{t("inspector.editTeam")}</button>}
    </>
  );
}

function RunView() {
  const detail = useStore((state) => state.detail);
  const summary = useStore((state) => state.runs.find((run) => run.id === state.runId) ?? null);
  const orchestrator = useStore((state) => state.orchestrator);
  const live = useStore((state) => state.live.orchestrator);
  const session = detail?.session ?? null;
  const tasks = detail?.tasks ?? [];
  const plan = session?.plan as { goal?: unknown } | null | undefined;
  const goal = typeof plan?.goal === "string" ? plan.goal : null;
  const done = tasks.filter((task) => task.status === "completed" || task.status === "skipped").length;
  const workflow = workflowOf(detail);

  if (!summary && !session) {
    return (
      <header className="inspector-head">
        <p className="inspector-kind">{t("inspector.nothing")}</p>
        <p className="hint">{t("inspector.nothingBody")}</p>
      </header>
    );
  }
  return (
    <>
      <header className="inspector-head">
        <h2>{runTitle(summary?.requirement ?? session?.requirement ?? "").title}</h2>
        <StatusChip status={session?.status ?? summary?.status ?? "idle"} />
      </header>
      <dl className="fields">
        <Field label={t("inspector.started")}>{formatTime(summary?.createdAt ?? session?.createdAt)}</Field>
        <Field label={t("inspector.updated")}>{formatTime(summary?.updatedAt ?? session?.updatedAt)}</Field>
        {tasks.length > 0 && <Field label={t("inspector.progress")}>{t("inspector.progressValue", { done, total: tasks.length })}</Field>}
        {tasks.some((task) => task.status === "failed") && <Field label={t("progress.failed")}>{String(tasks.filter((task) => task.status === "failed").length)}</Field>}
        {orchestrator && workflow === null && (
          <Field label={t("inspector.cli")}>{`${providerName(orchestrator.providerId)} · ${modelLabel(orchestrator.modelId)}`}</Field>
        )}
        {session?.workflowName && <Field label={t("inspector.workflow")}>{session.workflowName}</Field>}
        {detail?.allowShell && <Field label={t("inspector.commands")}>{t("inspector.commandsAllowed")}</Field>}
      </dl>
      <section className="inspector-section">
        <h3>{t("inspector.asked")}</h3>
        <Fold text={summary?.requirement ?? session?.requirement ?? ""} />
      </section>
      {goal && (
        <section className="inspector-section">
          <h3>{t("inspector.plan")}</h3>
          <Fold text={goal} />
        </section>
      )}
      {workflow === null && <Live text={live} />}
      {!session && <p className="hint">{t("inspector.importedRun")}</p>}
    </>
  );
}

/** What is picked and what kind of thing it is. */
export function Inspector({ selected, onClose }: { selected: string; onClose: () => void }) {
  const task = useStore((state) => (selected.startsWith("task:") ? (state.detail?.tasks.find((item) => item.taskId === selected.slice(5)) ?? null) : null));
  const workflow = useStore((state) => workflowOf(state.detail));
  const agent = parseAgentNode(selected);
  const [kind, body] = task
    ? [t("inspector.task"), <TaskView task={task} />]
    : agent
      ? [t("inspector.agentKind"), <AgentView agentId={agent.agentId} teamId={agent.teamId} />]
      : selected.startsWith("team:")
        ? [t("inspector.teamKind"), <TeamView teamId={selected.slice(5)} />]
        : [workflow === null ? t("tree.orchestrator") : t("inspector.workflow"), <RunView />];
  return (
    <>
      <header className="details-head">
        <p className="inspector-kind">{kind}</p>
        <button type="button" className="icon-button" onClick={onClose} title={t("inspector.close")} aria-label={t("inspector.close")}><X size={17} aria-hidden="true" /></button>
      </header>
      <div className="inspector">{body}</div>
    </>
  );
}
