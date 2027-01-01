/** The box for the next task, at the foot of the project. How it is to be done waits behind a button; what differs from
 *  the usual is said under the box, and can be taken off there. */
import { Button, Check, Hint, Popover, Select, Switch } from "@noah/ui";
import { Play, SlidersHorizontal, TriangleAlert, X } from "@noah/ui/signs";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { Team } from "../bindings/Team";
import { t } from "../i18n";
import { attempt, chooseCommandAgents, go, setAllowShell, setDraft, setRunTeams, startRun, useStore } from "../state/store";
import { ALL_AGENTS, someAgentRunsCommands } from "./run-commands";
import type { SetupRequest } from "./SetupDialog";
import { teamAgentIds } from "./tree-model";

/** What the next run may use. Without any team there is nothing to choose: every agent may take work. */
function runTeamsOf(teams: readonly Team[], chosen: readonly string[]): string[] {
  const enabled = teams.filter((team) => team.enabled);
  if (enabled.length === 0 || chosen.includes(ALL_AGENTS)) return [ALL_AGENTS];
  return chosen.filter((id) => enabled.some((team) => team.id === id));
}

/** Which teams the next run may use. Only the agents on the chosen teams take work. */
function Teams({ teams, chosen }: { teams: readonly Team[]; chosen: readonly string[] }) {
  const everyone = chosen.includes(ALL_AGENTS);
  const toggle = (id: string) => setRunTeams(chosen.includes(id) ? chosen.filter((item) => item !== id) : [...chosen.filter((item) => item !== ALL_AGENTS), id]);
  return (
    <fieldset id="run-teams" className="picks">
      <legend>{t("workspace.teamsLabel")}</legend>
      <Check name={ALL_AGENTS} checked={everyone} onChange={() => setRunTeams(everyone ? [] : [ALL_AGENTS])}>{t("workspace.teamsAll")}</Check>
      {teams.map((team) => <Check key={team.id} name={team.id} checked={chosen.includes(team.id)} onChange={() => toggle(team.id)}>{team.name} <small>{t("team.count", { count: teamAgentIds(team).length })}</small></Check>)}
      {teams.length === 0 && <Hint>{t("workspace.teamsEmpty")}</Hint>}
    </fieldset>
  );
}

/** Something that is not as usual. The X makes it so again. */
function Unusual({ text, onDrop }: { text: string; onDrop: () => void }) {
  return <li>{text}<button type="button" title={t("workspace.asUsual")} aria-label={`${text}: ${t("workspace.asUsual")}`} onClick={onDrop}><X size={14} aria-hidden="true" /></button></li>;
}

export function TaskBox({ hidden, large, onAsk }: { hidden: boolean; large: boolean; onAsk: (request: SetupRequest) => void }) {
  const project = useStore((state) => state.project);
  const engineProblem = useStore((state) => state.overview?.engineProblem ?? null);
  const workflows = useStore((state) => state.workflows);
  const draft = useStore((state) => state.draft);
  const allowShell = useStore((state) => state.allowShell);
  const teams = useStore((state) => state.teams);
  const runTeams = runTeamsOf(teams, useStore((state) => state.runTeams));
  const agents = useStore((state) => state.agents);
  const [requirement, setRequirement] = useState("");
  const [workflowId, setWorkflowId] = useState("");
  const [sending, setSending] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const blocked = !project || engineProblem !== null;
  const workflow = workflows.find((item) => item.id === workflowId);
  // A plan from the Orchestrator needs teams to hand the work to; a workflow's steps name their own agents.
  const needsTeam = !workflow && runTeams.length === 0;
  // The switch alone gives nobody commands: an agent also needs the tool, and a workflow's steps never have it.
  const commandsIdle = allowShell && !blocked && !needsTeam && (workflow !== undefined || !someAgentRunsCommands(agents, teams, runTeams));
  const someTeams = !workflow && !runTeams.includes(ALL_AGENTS);
  const teamNames = teams.filter((team) => runTeams.includes(team.id)).map((team) => team.name).join(", ");

  // A task handed over from elsewhere lands here for the user to check and start.
  useEffect(() => {
    if (draft === null) return;
    setRequirement(draft);
    setDraft(null);
    box.current?.focus();
  }, [draft]);

  const submit = async () => {
    if (blocked || sending || needsTeam || requirement.trim() === "") return;
    const start = async () => {
      if (await startRun(requirement, allowShell, workflow?.id ?? null, runTeams)) setRequirement("");
    };
    setSending(true);
    const info = await attempt(() => api.projectSetup(project));
    // The first run asks what the agents have to know; later ones only when the user wants to be asked.
    if (info && (info.setup === null || info.setup.askEveryTime)) onAsk({ project, info, start, toAccounts: () => { setDraft(requirement); go("accounts"); } });
    else if (info) await start();
    setSending(false);
  };

  return (
    <form id="task-box" className="task-box" hidden={hidden} data-large={large ? "" : undefined} onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <textarea ref={box} id="requirement" rows={1} value={requirement} maxLength={20_000} disabled={blocked} aria-label={t("workspace.requirementLabel")} placeholder={t(engineProblem ? "fix.engine" : large ? "first.placeholder" : "workspace.requirementPlaceholder")}
        onChange={(event) => setRequirement(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
          event.preventDefault();
          void submit();
        }} />
      <div className="ui-actions">
        <Popover id="run-options" short={!large} kind="quiet" icon={SlidersHorizontal} side="end" name={t("workspace.options")} disabled={blocked}>
          <div className="run-options">
            <Select name="plan" label={t("workspace.planWith")} value={workflow?.id ?? ""} options={[["", t("workspace.planOrchestrator")], ...workflows.map((item) => [item.id, t("workspace.planWorkflow", { name: item.name })] as const)]} onPick={setWorkflowId} />
            {!workflow && <Teams teams={teams.filter((team) => team.enabled)} chosen={runTeams} />}
            <Switch label={t("workspace.allowShell")} hint={t("workspace.allowShellHint")} on={allowShell} onChange={setAllowShell} />
          </div>
        </Popover>
        <Button id="run-start" short={!large} type="submit" kind="primary" icon={Play} title={t("workspace.sendHint")} disabled={blocked || sending || needsTeam || requirement.trim() === ""}>{sending ? t("workspace.starting") : t("workspace.run")}</Button>
      </div>
      {(workflow || someTeams || allowShell) && (
        <ul className="unusual" aria-label={t("workspace.options")}>
          {workflow && <Unusual text={t("workspace.planWorkflow", { name: workflow.name })} onDrop={() => setWorkflowId("")} />}
          {someTeams && <Unusual text={needsTeam ? t("workspace.teamsNeeded") : t("workspace.teamsOnly", { names: teamNames })} onDrop={() => setRunTeams([ALL_AGENTS])} />}
          {allowShell && <Unusual text={t("workspace.allowShell")} onDrop={() => setAllowShell(false)} />}
        </ul>
      )}
      {commandsIdle && (
        <p id="commands-idle" className="task-warning" role="status">
          <TriangleAlert size={16} aria-hidden="true" />
          <span>{t(workflow ? "workspace.commandsWorkflow" : "workspace.commandsNobody")}</span>
          {!workflow && <Button small onClick={() => chooseCommandAgents(requirement)}>{t("workspace.commandsChoose")}</Button>}
        </p>
      )}
    </form>
  );
}
