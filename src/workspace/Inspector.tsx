/** The Details tab: details of whatever is selected in the tree, or of the run when nothing is. */
import { useMemo, type ReactNode } from "react";
import type { TaskRow } from "../bindings/TaskRow";
import type { Verification } from "../bindings/Verification";
import { following } from "../agents/bulk";
import { t } from "../i18n";
import { go, openTeams, selectTeam, useStore, NONE } from "../state/store";
import { ProviderIcon, StatusChip, formatTime, modelLabel, providerName } from "../ui/common";
import { describe } from "./activity-model";
import { useNames } from "./ActivityPanel";
import { groupName } from "./AgentTree";
import { rustText } from "../i18n/rust-text";
import { readableLive } from "./live-text";
import { reasonKind } from "./progress-model";
import { isStep } from "./steps-model";
import { isFinished, parseAgentNode, teamAgentIds, workflowOf } from "./tree-model";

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

function TaskView({ task }: { task: TaskRow }) {
  const agents = useStore(selectTeam);
  const policies = useStore((state) => state.policies);
  const live = useStore((state) => state.live[task.taskId]);
  const events = useStore((state) => state.detail?.events ?? NONE);
  const inWorkflow = useStore((state) => (state.detail?.stepAgents.length ?? 0) > 0);
  const lead = useStore((state) => state.orchestrator);
  const own = agents.find((item) => item.id === task.assignedAgentId);
  const agent = own && following(own, lead);
  const team = useStore((state) => state.teams.find((item) => item.id === task.task.team));
  // A workflow step keeps its own number of tries; other tasks follow their group's rules.
  const maxAttempts = inWorkflow ? agent?.maxAttempts : policies.find((policy) => policy.group === task.task.complexity)?.maxAttempts;
  const names = useNames();
  const lines = events.filter((event) => !isStep(event)).map((event) => describe(event, names)).filter((line) => line.taskId === task.taskId).slice(-12);
  const summary = summaryOf(task.output);
  const review = reviewOf(task.output);
  return (
    <>
      <header className="inspector-head">
        <p className="inspector-kind">{t("inspector.task")}</p>
        <h2>{task.task.title}</h2>
        <StatusChip status={task.status} />
      </header>
      <dl className="fields">
        <Field label={t("inspector.agent")}>{agent ? agent.name : (task.assignedAgentId ?? t("tree.unassigned"))}</Field>
        {team && <Field label={t("inspector.team")}>{team.name}</Field>}
        {!inWorkflow && <Field label={t("inspector.group")}>{groupName(task.task.complexity)}</Field>}
        {agent && inWorkflow && <Field label={t("inspector.cli")}><span className="inline-icon"><ProviderIcon provider={agent.providerId} />{`${providerName(agent.providerId)} · ${modelLabel(agent.modelId)}`}</span></Field>}
        {review && <Field label={t("inspector.verdict")}>{review.passed ? t("verdict.pass") : t("verdict.fail")}</Field>}
        <Field label={t("inspector.attempts")}>{maxAttempts ? t("inspector.attemptsOf", { attempt: task.attempt, max: maxAttempts }) : task.attempt}</Field>
        <Field label={t("inspector.priority")}>{t(`priority.${task.task.priority}`)}</Field>
        {task.task.dependencies.length > 0 && <Field label={t("inspector.dependsOn")}><List items={task.task.dependencies.map((id) => names.task(id))} /></Field>}
      </dl>
      {task.detail && !isFinished(task.status) && <p className="inspector-detail">{rustText(task.detail)}</p>}
      {task.detail && isFinished(task.status) && task.status !== "completed" && (
        <div className="inspector-detail" data-tone="danger">
          <strong>{t(`reason.${reasonKind(task.detail)}`)}</strong>
          <p>{rustText(task.detail)}</p>
        </div>
      )}
      <section className="inspector-section">
        <h3>{t("inspector.description")}</h3>
        <p className="prose">{task.task.description}</p>
      </section>
      {summary && (
        <section className="inspector-section">
          <h3>{t("inspector.result")}</h3>
          <p className="prose">{summary}</p>
        </section>
      )}
      {review && review.findings.length > 0 && (
        <section className="inspector-section">
          <h3>{t("inspector.findings")}</h3>
          <List items={review.findings} />
        </section>
      )}
      <Live text={live} />
      <section className="inspector-section">
        <h3>{t("inspector.allowedPaths")}</h3>
        <List items={task.task.allowedPaths} mono />
      </section>
      <section className="inspector-section">
        <h3>{t("inspector.acceptance")}</h3>
        <List items={task.task.acceptanceCriteria} />
      </section>
      {task.task.verification.length > 0 && (
        <section className="inspector-section">
          <h3>{t("inspector.checks")}</h3>
          <List items={task.task.verification.map(verificationText)} />
        </section>
      )}
      {lines.length > 0 && (
        <section className="inspector-section">
          <h3>{t("inspector.history")}</h3>
          <ol className="mini-log">
            {lines.map((line) => (
              <li key={line.id} data-tone={line.tone}>
                <span>{line.title}</span>
                {line.detail && <small>{line.detail}</small>}
              </li>
            ))}
          </ol>
        </section>
      )}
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
        <p className="inspector-kind">{t("inspector.agentKind")}</p>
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
            {tasks.map((task) => <li key={task.taskId} className="task-line"><span>{task.task.title}</span><StatusChip status={task.status} /></li>)}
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
        <p className="inspector-kind">{t("inspector.teamKind")}</p>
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

function RunView({ orchestratorSelected }: { orchestratorSelected: boolean }) {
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
        <p className="inspector-kind">{orchestratorSelected ? (workflow === null ? t("tree.orchestrator") : t("inspector.workflow")) : t("inspector.run")}</p>
        <h2 className="clamp">{summary?.requirement ?? session?.requirement}</h2>
        <StatusChip status={session?.status ?? summary?.status ?? "idle"} />
      </header>
      <dl className="fields">
        <Field label={t("inspector.started")}>{formatTime(summary?.createdAt ?? session?.createdAt)}</Field>
        <Field label={t("inspector.updated")}>{formatTime(summary?.updatedAt ?? session?.updatedAt)}</Field>
        {tasks.length > 0 && <Field label={t("inspector.progress")}>{t("inspector.progressValue", { done, total: tasks.length })}</Field>}
        {tasks.some((task) => task.status === "failed") && <Field label={t("progress.failed")}>{String(tasks.filter((task) => task.status === "failed").length)}</Field>}
        {orchestratorSelected && orchestrator && workflow === null && (
          <Field label={t("inspector.cli")}>{`${providerName(orchestrator.providerId)} · ${modelLabel(orchestrator.modelId)}`}</Field>
        )}
        {session?.workflowName && <Field label={t("inspector.workflow")}>{session.workflowName}</Field>}
        {detail?.allowShell && <Field label={t("inspector.commands")}>{t("inspector.commandsAllowed")}</Field>}
      </dl>
      {goal && (
        <section className="inspector-section">
          <h3>{t("inspector.plan")}</h3>
          <p className="prose">{goal}</p>
        </section>
      )}
      {workflow === null && <Live text={live} />}
      {!session && <p className="hint">{t("inspector.importedRun")}</p>}
    </>
  );
}

export function Inspector({ selected }: { selected: string | null }) {
  const task = useStore((state) => {
    if (!selected?.startsWith("task:")) return null;
    const id = selected.slice(5);
    return state.detail?.tasks.find((item) => item.taskId === id) ?? null;
  });
  let body: ReactNode;
  if (task) body = <TaskView task={task} />;
  else if (selected && parseAgentNode(selected)) {
    const node = parseAgentNode(selected);
    body = node ? <AgentView agentId={node.agentId} teamId={node.teamId} /> : null;
  } else if (selected?.startsWith("team:")) body = <TeamView teamId={selected.slice(5)} />;
  else body = <RunView orchestratorSelected={selected === "orchestrator"} />;
  return (
    <div className="inspector">
      {body}
    </div>
  );
}
