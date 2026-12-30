/** The AI team: its agents, the teams they are in, and the workflows they can follow. */
import { useStore } from "../state/store";
import { Agents } from "./Agents";
import { Teams } from "./Teams";
import { Workflows } from "./Workflows";

export function AgentsPage() {
  const side = useStore((state) => state.agentsTab);
  return side === "teams" ? <Teams /> : side === "workflows" ? <Workflows /> : <Agents />;
}
