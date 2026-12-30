/** The same work as the tree, as a list: every task under its team, with who does it and what it waits for. */
import { Section } from "@noah/ui";
import { useMemo } from "react";
import { t } from "../i18n";
import { NONE, selectTeam, useStore } from "../state/store";
import { ProviderLogo, Status } from "../ui/common";
import { phaseOf } from "./progress-model";
import { laneOf, nodeId, OTHER_LANE } from "./tree-model";
import { useNames } from "./useNames";

export function TaskTable({ selected, onSelect }: { selected: string | null; onSelect: (id: string) => void }) {
  const tasks = useStore((state) => state.detail?.tasks ?? NONE);
  const teams = useStore((state) => state.teams);
  const agents = useStore(selectTeam);
  const names = useNames();
  const groups = useMemo(() => {
    const lane = new Map(tasks.map((task) => [task.taskId, laneOf(task, teams)]));
    return [...teams.map((team) => ({ id: team.id, name: team.name })), { id: OTHER_LANE, name: "" }]
      .map((group) => ({ ...group, tasks: tasks.filter((task) => lane.get(task.taskId) === group.id) }))
      .filter((group) => group.tasks.length > 0);
  }, [tasks, teams]);
  if (groups.length === 0) return <p className="nothing">{t("progress.none")}</p>;
  const finished = new Set(tasks.filter((task) => ["passed", "skipped"].includes(phaseOf(task.status))).map((task) => task.taskId));
  return (
    <div className="stack">
      {groups.map((group) => (
        <Section key={group.id} title={group.name || t("tree.otherTeam")} also={t("go.count", { done: group.tasks.filter((task) => finished.has(task.taskId)).length, total: group.tasks.length })}>
          <table className="ui-table task-table">
            <thead><tr><th>{t("inspector.task")}</th><th>{t("inspector.agent")}</th><th>{t("inspector.state")}</th><th data-number="">{t("inspector.attempts")}</th><th>{t("inspector.dependsOn")}</th></tr></thead>
            <tbody>
              {group.tasks.map((task) => {
                const agent = agents.find((item) => item.id === task.assignedAgentId);
                const waits = task.task.dependencies.filter((id) => !finished.has(id));
                const id = nodeId.task(task.taskId);
                return (
                  <tr key={task.taskId} data-task={task.taskId} data-selected={selected === id ? "" : undefined} onClick={() => onSelect(id)}>
                    <th scope="row"><button type="button" aria-pressed={selected === id}>{task.task.title}</button></th>
                    <td>{agent ? <span className="with-logo"><ProviderLogo provider={agent.providerId} />{agent.name}</span> : (task.assignedAgentId ?? t("tree.unassigned"))}</td>
                    <td><Status status={task.status} /></td>
                    <td data-number="">{task.attempt || ""}</td>
                    <td data-waits={waits.length > 0 ? "" : undefined}>{waits.map((waited) => names.task(waited)).join(", ")}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Section>
      ))}
    </div>
  );
}
