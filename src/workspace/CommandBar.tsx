/** The box for the next task: one line at the foot of the project, its options behind a button. */
import { Check, Play, SlidersHorizontal, Sparkles, TriangleAlert, Users } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { Team } from "../bindings/Team";
import { t } from "../i18n";
import { attempt, chooseCommandAgents, go, setAllowShell, setDraft, setRunTeams, startRun, useStore } from "../state/store";
import { Burger, Select } from "../ui/Select";
import { ALL_AGENTS, someAgentRunsCommands } from "./run-commands";
import type { SetupRequest } from "./SetupDialog";

/** What the next run may use. Without any team there is nothing to choose: every agent may take work. */
function runTeamsOf(teams: readonly Team[], chosen: readonly string[]): string[] {
  const enabled = teams.filter((team) => team.enabled);
  if (enabled.length === 0 || chosen.includes(ALL_AGENTS)) return [ALL_AGENTS];
  return chosen.filter((id) => enabled.some((team) => team.id === id));
}

/** Which teams the next run may use. Only the agents on the chosen teams take work. */
function TeamPicker({ disabled }: { disabled: boolean }) {
  const teams = useStore((state) => state.teams).filter((team) => team.enabled);
  const chosen = runTeamsOf(teams, useStore((state) => state.runTeams));
  const everyone = chosen.includes(ALL_AGENTS);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  const toggle = (id: string) => setRunTeams(chosen.includes(id) ? chosen.filter((item) => item !== id) : [...chosen.filter((item) => item !== ALL_AGENTS), id]);
  const label =
    everyone ? t("workspace.teamsAll")
    : chosen.length === 0 ? t("workspace.teamsNone")
    : chosen.length === 1 ? (teams.find((team) => team.id === chosen[0])?.name ?? "")
    : t("workspace.teamsMany", { count: chosen.length });
  return (
    <div className="team-picker" ref={box} data-empty={chosen.length === 0 || undefined}>
      <span>{t("workspace.teamsLabel")}</span>
      <button type="button" className="team-picker-button" aria-haspopup="listbox" aria-expanded={open} disabled={disabled} onClick={() => setOpen(!open)}>
        <Users size={14} aria-hidden="true" />
        <span className="team-picker-label">{label}</span>
        <Burger />
      </button>
      {open && (
        <div className="team-picker-list" role="listbox" aria-multiselectable="true" aria-label={t("workspace.teamsLabel")}>
          <p className="ui-select-title" aria-hidden="true">{t("workspace.teamsLabel")}</p>
          <button type="button" role="option" data-everyone="" aria-selected={everyone} onClick={() => setRunTeams(everyone ? [] : [ALL_AGENTS])}>
            <span className="team-picker-check" aria-hidden="true">{everyone && <Check size={13} />}</span>
            <span className="team-picker-name">{t("workspace.teamsAll")}</span>
          </button>
          {teams.length === 0 && <p className="hint">{t("workspace.teamsEmpty")}</p>}
          {teams.map((team) => (
            <button key={team.id} type="button" role="option" aria-selected={chosen.includes(team.id)} onClick={() => toggle(team.id)}>
              <span className="team-picker-check" aria-hidden="true">{chosen.includes(team.id) && <Check size={13} />}</span>
              <span className="team-picker-name">{team.name}</span>
              <span className="hint">{team.levels.reduce((sum, level) => sum + level.agentIds.length, 0)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function CommandBar({ hidden, onAsk }: { hidden: boolean; onAsk: (request: SetupRequest) => void }) {
  const project = useStore((state) => state.project);
  const engineProblem = useStore((state) => state.overview?.engineProblem ?? null);
  const workflows = useStore((state) => state.workflows);
  const draft = useStore((state) => state.draft);
  const [requirement, setRequirement] = useState("");
  const allowShell = useStore((state) => state.allowShell);
  const teams = useStore((state) => state.teams);
  const runTeams = runTeamsOf(teams, useStore((state) => state.runTeams));
  const agents = useStore((state) => state.agents);
  const [workflowId, setWorkflowId] = useState("");
  const [sending, setSending] = useState(false);
  const [more, setMore] = useState(() => localStorage.getItem("noah.runOptions") === "open");
  const blocked = !project || engineProblem !== null;
  const chosen = workflows.some((workflow) => workflow.id === workflowId) ? workflowId : "";
  // A plan from the Orchestrator needs teams to hand the work to; a workflow's steps name their own agents.
  const needsTeam = chosen === "" && runTeams.length === 0;
  // The option alone gives nobody commands: an agent also needs the tool, and a workflow's steps never have it.
  const commandsIdle = allowShell && !blocked && !needsTeam && (chosen !== "" || !someAgentRunsCommands(agents, teams, runTeams));

  // What differs from the usual always shows; the rest waits behind a button.
  const usual = chosen === "" && !needsTeam && runTeams.includes(ALL_AGENTS) && !allowShell;
  // They stay in place when a choice made in them is the usual one again.
  useEffect(() => {
    if (!usual) setMore(true);
  }, [usual]);
  const toggleMore = () => {
    localStorage.setItem("noah.runOptions", more ? "closed" : "open");
    setMore(!more);
  };

  // A task suggested in Instant Chat lands here for the user to check and start.
  useEffect(() => {
    if (draft === null) return;
    setRequirement(draft);
    setDraft(null);
    document.getElementById("requirement")?.focus();
  }, [draft]);

  const submit = async () => {
    if (blocked || sending || needsTeam || requirement.trim() === "") return;
    const start = async () => {
      if (await startRun(requirement, allowShell, chosen || null, runTeams)) setRequirement("");
    };
    setSending(true);
    const info = await attempt(() => api.projectSetup(project));
    // The first run asks what the agents have to know; later ones only when the user wants to be asked.
    if (info && (info.setup === null || info.setup.askEveryTime)) onAsk({ project, info, start, toAccounts: () => { setDraft(requirement); go("accounts"); } });
    else if (info) await start();
    setSending(false);
  };

  return (
    <form className="command-bar" hidden={hidden} onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <div className="command-input">
        <div className="command-row">
          <Sparkles size={18} aria-hidden="true" />
          <label htmlFor="requirement" className="visually-hidden">{t("workspace.requirementLabel")}</label>
          <textarea
            id="requirement"
            rows={1}
            value={requirement}
            maxLength={20_000}
            disabled={blocked}
            placeholder={blocked && engineProblem ? engineProblem : t("workspace.requirementPlaceholder")}
            onChange={(event) => setRequirement(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                void submit();
              }
            }}
          />
          {usual && (
            <button type="button" id="run-options" className="command-more" aria-expanded={more} title={t(more ? "workspace.fewerOptions" : "workspace.moreOptions")} onClick={toggleMore}>
              <SlidersHorizontal size={15} aria-hidden="true" /><span>{t("workspace.options")}</span>
            </button>
          )}
          <button type="submit" className="button-primary" title={t("workspace.sendHint")} disabled={blocked || sending || needsTeam || requirement.trim() === ""}>
            <Play size={15} aria-hidden="true" />
            {sending ? t("workspace.starting") : t("workspace.run")}
            <kbd aria-hidden="true">Ctrl Enter</kbd>
          </button>
        </div>
        {(more || !usual) && (
          <div className="command-options">
            <label className="plan-picker">
              <span>{t("workspace.planWith")}</span>
              <Select value={chosen} disabled={blocked} onChange={(event) => setWorkflowId(event.target.value)}>
                <option value="">{t("workspace.planOrchestrator")}</option>
                {workflows.map((workflow) => (
                  <option key={workflow.id} value={workflow.id}>{t("workspace.planWorkflow", { name: workflow.name })}</option>
                ))}
              </Select>
            </label>
            {chosen === "" && <TeamPicker disabled={blocked} />}
            <label className="check">
              <input type="checkbox" checked={allowShell} disabled={blocked} onChange={(event) => setAllowShell(event.target.checked)} />
              {t("workspace.allowShell")}
            </label>
            {needsTeam && <span className="hint">{t("workspace.teamsNeeded")}</span>}
          </div>
        )}
        {commandsIdle && (
          <div className="command-warning" role="status">
            <TriangleAlert size={15} aria-hidden="true" />
            <p>{t(chosen !== "" ? "workspace.commandsWorkflow" : "workspace.commandsNobody")}</p>
            {chosen === "" && <button type="button" onClick={() => chooseCommandAgents(requirement)}>{t("workspace.commandsChoose")}</button>}
          </div>
        )}
      </div>
    </form>
  );
}
