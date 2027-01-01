/** Beside the page: whatever is picked in the tree, the list or anywhere else a task is named. */
import { Button, Note, Section, Side } from "@noah/ui";
import { Circle, CircleCheck, CircleX, OctagonAlert } from "@noah/ui/signs";
import { useMemo, useState, type ReactNode } from "react";
import type { TaskRow } from "../bindings/TaskRow";
import type { Verification } from "../bindings/Verification";
import { following } from "../agents/bulk";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { NONE, openAgents, pick, selectTeam, useStore } from "../state/store";
import { TokenNote } from "../tokens/TokenNote";
import { tokensOf } from "../tokens/tokens-model";
import { ProviderLogo, Status, formatTime, modelLabel, providerName } from "../ui/common";
import { describe } from "./activity-model";
import { FixButton, fixHow, useFixes } from "./Fixes";
import { readableLive } from "./live-text";
import { reasonKind } from "./progress-model";
import { runTitle } from "./run-title";
import { isStep } from "./steps-model";
import { pointsOf, stageOf, STAGES } from "./task-model";
import { isFinished, nodeId, parseAgentNode, teamAgentIds, workflowOf } from "./tree-model";
import { useNames } from "./useNames";

/** Names and what they are, one below the other. What is not there is left out. */
export function Facts({ items }: { items: ReadonlyArray<readonly [name: string, value: ReactNode] | null | false | undefined> }) {
  return <dl className="facts">{items.map((item) => item && <div key={item[0]}><dt>{item[0]}</dt><dd>{item[1]}</dd></div>)}</dl>;
}

const Lines = ({ items, code }: { items: readonly string[]; code?: boolean }) => <ul className="lines" data-code={code ? "" : undefined}>{items.map((item) => <li key={item}>{item}</li>)}</ul>;

/** A text of any length, its first lines until the user asks for the rest. */
function Fold({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 420 || text.split("\n").length > 9;
  return (
    <>
      <p className="prose" data-cut={long && !open ? "" : undefined}>{text}</p>
      {long && <button type="button" className="link" aria-expanded={open} onClick={() => setOpen(!open)}>{t(open ? "inspector.less" : "inspector.whole")}</button>}
    </>
  );
}

/** What is asked for now and then: closed, with its size beside the name. */
function More({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  if (count === 0) return null;
  return <details className="more"><summary>{title}<small>{count}</small></summary><div>{children}</div></details>;
}

function Live({ text }: { text: string | undefined }) {
  const readable = useMemo(() => readableLive(text ?? ""), [text]);
  if (!readable) return null;
  return <Section title={t("inspector.live")}><pre id="live-output" className="code" aria-live="off">{readable.slice(-1_500)}</pre></Section>;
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

function summaryOf(output: unknown): string | null {
  const summary = (output as { summary?: unknown } | null)?.summary;
  return typeof summary === "string" ? summary : null;
}

/** A workflow Review step's verdict and findings, when the output has them. */
function reviewOf(output: unknown): { passed: boolean; findings: string[] } | null {
  const { verdict, findings } = (output ?? {}) as { verdict?: unknown; findings?: unknown };
  if (verdict !== "PASS" && verdict !== "FAIL") return null;
  return {
    passed: verdict === "PASS",
    findings: (Array.isArray(findings) ? findings : []).flatMap((finding: unknown) => {
      const { description, requiredCorrection } = (finding ?? {}) as { description?: unknown; requiredCorrection?: unknown };
      return typeof description === "string" ? [typeof requiredCorrection === "string" ? `${description} ${requiredCorrection}` : description] : [];
    }),
  };
}

/** The way every task takes, and where this one is on it. */
function Stages({ task }: { task: TaskRow }) {
  const at = stageOf(task.status);
  if (at === null) return null;
  const here = STAGES.indexOf(at);
  return (
    <ol className="stages" aria-label={t("inspector.progress")}>
      {STAGES.map((stage, index) => {
        const state = index < here || at === "done" ? "done" : index === here ? "now" : "later";
        return <li key={stage} data-state={state} aria-current={state === "now" ? "step" : undefined}>{t(`stage.${stage}`)}</li>;
      })}
    </ol>
  );
}

function TaskLinks({ title, tasks }: { title?: string; tasks: ReadonlyArray<{ id: string; task: TaskRow | undefined }> }) {
  if (tasks.length === 0) return null;
  return (
    <div className="task-links">
      {title && <h3>{title}</h3>}
      <ul>{tasks.map(({ id, task }) => <li key={id}><button type="button" onClick={() => pick(nodeId.task(id))}>{task?.task.title ?? id}</button>{task && <Status status={task.status} />}</li>)}</ul>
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
  const known = (ids: readonly string[]) => ids.map((id) => ({ id, task: tasks.find((item) => item.taskId === id) }));
  const waited = tasks.filter((other) => other.task.dependencies.includes(task.taskId)).map((other) => other.taskId);
  const { dependencies, allowedPaths, verification } = task.task;
  const over = isFinished(task.status);
  return (
    <>
      <p className="side-facts">
        <Status status={task.status} />
        {task.attempt > 0 && <span>{t("tree.attempt", { attempt: maxAttempts ? `${task.attempt}/${maxAttempts}` : task.attempt })}</span>}
      </p>
      <Stages task={task} />
      {task.detail && !over && !/^Attempt \d+ of \d+$/.test(task.detail) && <p className="prose">{rustText(task.detail)}</p>}
      {task.detail && over && task.status !== "completed" && (
        <Note tone="danger" icon={OctagonAlert} title={t(`reason.${reasonKind(task.detail)}`)} text={<>
          {rustText(task.detail)}
          {fix && <span className="fix-how"><b>{t("fix.how")}</b> {fixHow(fix)}</span>}
          {fix && fix.holds > 0 && <span className="fix-how">{t("fix.holds", { count: fix.holds })}</span>}
        </>}>{fix?.action && <FixButton fix={fix} />}</Note>
      )}
      <Live text={live} />
      <Section title={t("inspector.description")}><Fold text={task.task.description} /></Section>
      {points.length > 0 && (
        <Section title={t("inspector.acceptance")} {...(points.some((point) => point.met !== null) && { also: `${points.filter((point) => point.met).length}/${points.length}` })}>
          <ul className="points">
            {points.map((point) => {
              const Icon = point.met === null ? Circle : point.met ? CircleCheck : CircleX;
              return <li key={point.text} data-met={point.met ?? undefined}><Icon size={17} aria-hidden="true" /><span>{point.text}<span className="ui-hidden"> {t(point.met === null ? "points.open" : point.met ? "points.met" : "points.unmet")}</span></span></li>;
            })}
          </ul>
        </Section>
      )}
      {summary && <Section title={t("inspector.result")}><Fold text={summary} /></Section>}
      {review && review.findings.length > 0 && <Section title={t("inspector.findings")}><Lines items={review.findings} /></Section>}
      <Facts items={[
        [t("inspector.agent"), agent ? <span className="with-logo"><ProviderLogo provider={agent.providerId} />{agent.name}</span> : (task.assignedAgentId ?? t("tree.unassigned"))],
        agent && [t("inspector.model"), `${providerName(agent.providerId)}, ${modelLabel(agent.modelId)}`],
        team && [t("inspector.team"), team.name],
        !inWorkflow && [t("inspector.group"), t(`group.${task.task.complexity}`)],
        review && [t("inspector.verdict"), t(review.passed ? "verdict.pass" : "verdict.fail")],
        [t("inspector.priority"), t(`priority.${task.task.priority}`)],
        used && [t("inspector.used"), <TokenNote use={used} />],
        !inWorkflow && [t("inspector.id"), task.taskId],
      ]} />
      <div className="mores">
        <More title={t("inspector.files")} count={allowedPaths.length + verification.length}>
          <h3>{t("inspector.allowedPaths")}</h3>
          {allowedPaths.length > 0 ? <Lines items={allowedPaths} code /> : <p>{t("common.none")}</p>}
          {verification.length > 0 && <><h3>{t("inspector.checks")}</h3><Lines items={verification.map(verificationText)} /></>}
        </More>
        <More title={t("inspector.related")} count={dependencies.length + waited.length}>
          <TaskLinks title={t("inspector.dependsOn")} tasks={known(dependencies)} />
          <TaskLinks title={t("inspector.waitedBy")} tasks={known(waited)} />
        </More>
        <More title={t("inspector.history")} count={lines.length}>
          <ol className="lately">{lines.map((line) => <li key={line.id} data-tone={line.tone}>{line.title}{line.detail && <small>{line.detail}</small>}</li>)}</ol>
        </More>
      </div>
    </>
  );
}

function AgentView({ agentId, teamId }: { agentId: string; teamId: string }) {
  const team = useStore((state) => state.teams.find((item) => item.id === teamId));
  const own = useStore((state) => selectTeam(state).find((item) => item.id === agentId) ?? null);
  const lead = useStore((state) => state.orchestrator);
  const agent = own && following(own, lead);
  const tasks = useStore((state) => state.detail?.tasks ?? NONE).filter((task) => task.assignedAgentId === agentId && (task.task.team ?? teamId) === teamId);
  return (
    <>
      <p className="prose">{agent ? agent.description : t("tree.missingAgent")}</p>
      <Section title={t("inspector.tasksInRun")}>
        {tasks.length === 0 ? <p className="nothing">{t("inspector.noTasksForAgent")}</p> : <TaskLinks tasks={tasks.map((task) => ({ id: task.taskId, task }))} />}
      </Section>
      {agent && <>
        <Facts items={[
          team && [t("inspector.team"), team.name],
          [t("inspector.group"), t(`group.${agent.group}`)],
          [t("inspector.cli"), <span className="with-logo"><ProviderLogo provider={agent.providerId} />{providerName(agent.providerId)}</span>],
          [t("inspector.model"), modelLabel(agent.modelId)],
          [t("inspector.tools"), agent.tools.map((tool) => t(`tool.${tool as "read" | "edit" | "shell"}`)).join(", ")],
          [t("inspector.state"), t(agent.enabled ? "inspector.enabled" : "tree.disabled")],
        ]} />
        {agentId.startsWith("wf-") ? <p className="nothing">{t("inspector.stepAgent")}</p> : <div className="ui-actions"><Button onClick={() => openAgents()}>{t("inspector.editAgent")}</Button></div>}
      </>}
    </>
  );
}

function TeamView({ teamId }: { teamId: string }) {
  const team = useStore((state) => state.teams.find((item) => item.id === teamId));
  const agents = useStore((state) => state.agents).filter((agent) => team && teamAgentIds(team).includes(agent.id));
  const tasks = useStore((state) => state.detail?.tasks ?? NONE).filter((task) => (task.task.team ?? null) === teamId);
  return (
    <>
      <p className="prose">{team?.description || t("tree.otherTeamAbout")}</p>
      {team && <>
        <Facts items={[
          [t("inspector.agents"), t("inspector.agentCount", { enabled: agents.filter((agent) => agent.enabled).length, total: agents.length })],
          [t("inspector.tasksInRun"), String(tasks.length)],
        ]} />
        <div className="ui-actions"><Button onClick={() => openAgents("teams")}>{t("inspector.editTeam")}</Button></div>
      </>}
    </>
  );
}

function RunView() {
  const detail = useStore((state) => state.detail);
  const summary = useStore((state) => state.runs.find((run) => run.id === state.runId) ?? null);
  const orchestrator = useStore((state) => state.orchestrator);
  const live = useStore((state) => state.live.orchestrator);
  const session = detail?.session ?? null;
  const tasks = detail?.tasks ?? NONE;
  const goal = (session?.plan as { goal?: unknown } | null | undefined)?.goal;
  const workflow = workflowOf(detail);
  if (!summary && !session) return <p className="prose">{t("inspector.nothingBody")}</p>;
  const failed = tasks.filter((task) => task.status === "failed").length;
  return (
    <>
      <p className="side-facts"><Status status={session?.status ?? summary?.status ?? "idle"} /></p>
      {workflow === null && <Live text={live} />}
      <Section title={t("inspector.asked")}><Fold text={summary?.requirement ?? session?.requirement ?? ""} /></Section>
      {typeof goal === "string" && goal !== "" && <Section title={t("inspector.plan")}><Fold text={goal} /></Section>}
      <Facts items={[
        tasks.length > 0 && [t("inspector.progress"), t("inspector.progressValue", { done: tasks.filter((task) => task.status === "completed" || task.status === "skipped").length, total: tasks.length })],
        failed > 0 && [t("progress.failed"), String(failed)],
        [t("inspector.started"), formatTime(summary?.createdAt ?? session?.createdAt)],
        [t("inspector.updated"), formatTime(summary?.updatedAt ?? session?.updatedAt)],
        orchestrator && workflow === null && [t("tree.orchestrator"), `${providerName(orchestrator.providerId)}, ${modelLabel(orchestrator.modelId)}`],
        session?.workflowName != null && session.workflowName !== "" && [t("inspector.workflow"), session.workflowName],
        detail?.allowShell && [t("inspector.commands"), t("inspector.commandsAllowed")],
      ]} />
      {!session && <p className="nothing">{t("inspector.importedRun")}</p>}
    </>
  );
}

/** What is picked. In a wide window the page moves over for it, so that the tree stays in sight. */
export function Details({ picked }: { picked: string }) {
  const task = useStore((state) => (picked.startsWith("task:") ? (state.detail?.tasks.find((item) => item.taskId === picked.slice(5)) ?? null) : null));
  const agent = parseAgentNode(picked);
  const team = picked.startsWith("team:") ? picked.slice(5) : null;
  const title = useStore((state) => {
    if (task) return task.task.title;
    if (agent) return selectTeam(state).find((item) => item.id === agent.agentId)?.name ?? agent.agentId;
    if (team !== null) return state.teams.find((item) => item.id === team)?.name ?? t("tree.otherTeam");
    const run = state.runs.find((item) => item.id === state.runId);
    return run ? runTitle(run.requirement).title : t("inspector.nothing");
  });
  return (
    <Side room of={picked} title={title} close={{ name: t("inspector.close"), run: () => pick(null) }}>
      {task ? <TaskView key={picked} task={task} /> : agent ? <AgentView agentId={agent.agentId} teamId={agent.teamId} /> : team !== null ? <TeamView teamId={team} /> : <RunView key={picked} />}
    </Side>
  );
}
