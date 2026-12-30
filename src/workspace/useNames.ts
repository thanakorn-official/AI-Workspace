/** Names for the open run's tasks and agents, so that history reads "Build step: Done", not an id. */
import { useMemo } from "react";
import { selectTeam, useStore } from "../state/store";
import type { Names } from "./activity-model";

export function useNames(): Names {
  const tasks = useStore((state) => state.detail?.tasks);
  const team = useStore(selectTeam);
  return useMemo(() => {
    const taskTitles = new Map((tasks ?? []).map((task) => [task.taskId, task.task.title]));
    const agentNames = new Map(team.map((agent) => [agent.id, agent.name]));
    return {
      task: (id: string) => taskTitles.get(id) ?? id,
      agent: (id: string) => agentNames.get(id) ?? id,
    };
  }, [tasks, team]);
}
