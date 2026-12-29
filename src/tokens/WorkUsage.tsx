/** Which work in this program used the tokens: by project, run, agent or task. */
import { useEffect, useMemo, useState } from "react";
import { api, errorText } from "../api";
import type { WorkUse } from "../bindings/WorkUse";
import { t } from "../i18n";
import { openProject, openView, selectRun, useStore, NONE } from "../state/store";
import { formatTime } from "../ui/common";
import { projectName } from "../workspace/Home";
import { runTitle } from "../workspace/run-title";
import { short } from "./TokenNote";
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

/** What a row is called, what stands under the name, and where a click leads. */
/** `alone`: the list is about one project, so its name goes without saying. */
function useNaming(alone: boolean): (share: Share, way: Way) => { name: string; under: string; open?: () => void } {
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const agents = useStore((state) => state.agents);
  const runs = useStore((state) => state.runs);
  return ({ key, row }, way) => {
    const folder = projectName(projects, row.projectPath);
    if (way === "project") {
      const known = projects.find((project) => project.path.toLowerCase() === key);
      return { name: folder, under: row.projectPath, ...(known && { open: () => void openProject(known.path) }) };
    }
    if (key === CHAT || row.sessionId === null) return { name: t("nav.chat"), under: "" };
    if (way === "agent") return { name: agents.find((agent) => agent.id === key)?.name ?? (key === "" || key === "orchestrator" ? t("tree.orchestrator") : key), under: "" };
    const id = row.sessionId;
    const { title } = runTitle(row.requirement);
    const open = runs.some((run) => run.id === id) ? { open: () => { void selectRun(id); openView("workflow"); } } : {};
    return way === "run" ? { name: title, under: alone ? formatTime(row.startedAt) : `${folder} ${formatTime(row.startedAt)}`, ...open } : { name: row.taskTitle ?? t("progress.planTitle"), under: title, ...open };
  };
}

export function WorkUsage({ rows, ways = WAYS }: { rows: readonly WorkUse[]; ways?: readonly Way[] }) {
  const [way, setWay] = useState<Way>(ways[0] ?? "run");
  const [whole, setWhole] = useState(false);
  const list = useMemo(() => shares(rows, way), [rows, way]);
  const naming = useNaming(!ways.includes("project"));
  const most = list[0]?.used ?? 1;
  return (
    <div className="work-usage">
      <div className="segmented" role="group" aria-label={t("work.by")}>
        {ways.map((item) => <button key={item} type="button" data-way={item} aria-pressed={item === way} onClick={() => { setWay(item); setWhole(false); }}>{t(`work.${item}`)}</button>)}
      </div>
      <table>
        <thead className="visually-hidden"><tr><th>{t(`work.${way}`)}</th><th>{t("tokens.used")}</th><th>{t("work.share")}</th></tr></thead>
        <tbody>
          {(whole ? list : list.slice(0, FIRST)).map((share) => {
            const { name, under, open } = naming(share, way);
            const percent = share.share * 100;
            return (
              <tr key={share.key}>
                <th scope="row">
                  {open ? <button type="button" className="link" onClick={open}>{name}</button> : <span>{name}</span>}
                  {under !== "" && <small title={under}>{under}</small>}
                  <i aria-hidden="true"><b style={{ width: `${(share.used / most) * 100}%` }} /></i>
                </th>
                <td><strong>{short(share.used)}</strong></td>
                <td>{percent < 1 ? "<1" : Math.round(percent)}%</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {list.length > FIRST && !whole && <button type="button" onClick={() => setWhole(true)}>{t("work.all", { count: list.length })}</button>}
    </div>
  );
}
