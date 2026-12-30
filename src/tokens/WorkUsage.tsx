/** Which work in this program used the tokens: by project, run, agent or task. */
import { Button, Choice } from "@noah/ui";
import { useEffect, useMemo, useState } from "react";
import { api, errorText } from "../api";
import type { WorkUse } from "../bindings/WorkUse";
import { t } from "../i18n";
import { NONE, openProject, openView, selectRun, useStore } from "../state/store";
import { formatTime } from "../ui/common";
import { projectName } from "../workspace/names";
import { runTitle } from "../workspace/run-title";
import { Bars } from "./Bars";
import { PERIODS, type Period } from "./tokens-model";
import { CHAT, shares, WAYS, type Share, type Way } from "./work-model";

/** Looked at again this often while the page is in view. */
const AGAIN = 30_000;
/** Shown until the user asks for the rest. */
const FIRST = 8;

export function useWork(period: Period): { rows: WorkUse[] | null; error: string } {
  const [rows, setRows] = useState<WorkUse[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    let timer = 0;
    const load = async () => {
      try {
        const found = document.hidden ? null : await api.workUsage(PERIODS[period]);
        if (current && found) { setRows(found); setError(""); }
      } catch (reason) {
        if (current) setError(errorText(reason));
      }
      if (current) timer = window.setTimeout(() => void load(), AGAIN);
    };
    void load();
    return () => { current = false; window.clearTimeout(timer); };
  }, [period]);
  return { rows, error };
}

/** What a row is called, what stands under the name, and where a click leads.
 *  `alone`: the list is about one project, so its name goes without saying. */
function useNaming(alone: boolean): (share: Share, way: Way) => { name: string; under: string; open?: () => void } {
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const agents = useStore((state) => state.agents);
  const runs = useStore((state) => state.runs);
  return ({ key, row }, way) => {
    const folder = projectName(projects, row.projectPath);
    if (way === "project") {
      const known = projects.find((project) => project.path.toLowerCase() === key);
      return { name: folder, under: row.projectPath, ...(known && { open: () => openProject(known.path) }) };
    }
    if (key === CHAT || row.sessionId === null) return { name: t("chatpage.ask"), under: "" };
    if (way === "agent") return { name: agents.find((agent) => agent.id === key)?.name ?? (key === "" || key === "orchestrator" ? t("tree.orchestrator") : key), under: "" };
    const id = row.sessionId;
    const { title } = runTitle(row.requirement);
    const open = runs.some((run) => run.id === id) ? { open: () => { void selectRun(id); openView("workflow"); } } : {};
    return way === "run" ? { name: title, under: alone ? formatTime(row.startedAt) : `${folder}, ${formatTime(row.startedAt)}`, ...open } : { name: row.taskTitle ?? t("progress.planTitle"), under: title, ...open };
  };
}

export function WorkUsage({ rows, ways = WAYS }: { rows: readonly WorkUse[]; ways?: readonly Way[] }) {
  const [way, setWay] = useState<Way>(ways[0] ?? "run");
  const [whole, setWhole] = useState(false);
  const list = useMemo(() => shares(rows, way), [rows, way]);
  const naming = useNaming(!ways.includes("project"));
  return (
    <div className="work-usage">
      <Choice bare label={t("work.by")} value={way} options={ways.map((item) => [item, t(`work.${item}`)] as const)} onPick={(next) => { setWay(next); setWhole(false); }} />
      <Bars name={t(`work.${way}`)} rows={(whole ? list : list.slice(0, FIRST)).map((share) => ({ key: share.key, used: share.used, share: share.share, ...naming(share, way) }))} most={list[0]?.used ?? 1} />
      {list.length > FIRST && !whole && <Button kind="quiet" flush onClick={() => setWhole(true)}>{t("work.all", { count: list.length })}</Button>}
    </div>
  );
}
