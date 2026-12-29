/** Over an open project: where you are, the finder, what waits for you, and what the signs mean. */
import { Bell, Bot, CircleHelp, Folder, House, ListChecks, Network, Search, SlidersHorizontal, Users } from "lucide-react";
import type { ReactNode } from "react";
import { t } from "../i18n";
import { SyncBar } from "../pcs/SyncBar";
import { goHome, useStore, NONE } from "../state/store";
import { StatusChip } from "../ui/common";
import { Popover } from "../ui/Popover";
import { openFinder } from "./Finder";
import { Fixes, useFixes } from "./Fixes";
import { projectName } from "./Home";

function Meaning({ sign, children }: { sign: ReactNode; children: ReactNode }) {
  return <li><span className="meaning-sign">{sign}</span><span>{children}</span></li>;
}

/** What each box, line and colour means. */
function Legend() {
  return (
    <div className="legend">
      <h2>{t("legend.title")}</h2>
      <h3>{t("legend.boxes")}</h3>
      <ul>
        <Meaning sign={<Network size={17} aria-hidden="true" />}><b>Orchestrator</b> {t("legend.orchestrator")}</Meaning>
        <Meaning sign={<Users size={17} aria-hidden="true" />}><b>{t("inspector.teamKind")}</b> {t("legend.team")}</Meaning>
        <Meaning sign={<Bot size={17} aria-hidden="true" />}><b>{t("inspector.agentKind")}</b> {t("legend.agent")}</Meaning>
        <Meaning sign={<ListChecks size={17} aria-hidden="true" />}><b>{t("inspector.task")}</b> {t("legend.task")}</Meaning>
      </ul>
      <h3>{t("legend.lines")}</h3>
      <ul>
        <Meaning sign={<i className="legend-line" />}>{t("legend.solid")}</Meaning>
        <Meaning sign={<i className="legend-line" data-kind="active" />}>{t("legend.active")}</Meaning>
        <Meaning sign={<i className="legend-line" data-kind="waits" />}>{t("legend.dashed")}</Meaning>
      </ul>
      <h3>{t("legend.states")}</h3>
      <ul>
        <Meaning sign={<StatusChip status="running" />}>{t("legend.running")}</Meaning>
        <Meaning sign={<StatusChip status="reviewing" />}>{t("legend.reviewing")}</Meaning>
        <Meaning sign={<StatusChip status="completed" />}>{t("legend.completed")}</Meaning>
        <Meaning sign={<StatusChip status="blocked" />}>{t("legend.blocked")}</Meaning>
        <Meaning sign={<StatusChip status="failed" />}>{t("legend.failed")}</Meaning>
      </ul>
      <h3>{t("legend.keys")}</h3>
      <ul>
        <Meaning sign={<kbd>Ctrl K</kbd>}>{t("legend.find")}</Meaning>
        <Meaning sign={<kbd>Ctrl Enter</kbd>}>{t("legend.start")}</Meaning>
        <Meaning sign={<kbd>Esc</kbd>}>{t("legend.escape")}</Meaning>
      </ul>
    </div>
  );
}

export function TopBar({ project, onSetup }: { project: string; onSetup: () => void }) {
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const fixes = useFixes();
  return (
    <div className="project-bar">
      <button type="button" className="back link" onClick={goHome}><House size={16} aria-hidden="true" /><span>{t("home.back")}</span></button>
      <span className="crumb" aria-hidden="true">/</span>
      <h1 title={project}><Folder size={16} aria-hidden="true" />{projectName(projects, project)}</h1>
      <span className="spacer" />
      <SyncBar />
      <button type="button" id="project-setup" title={t("setup.title")} onClick={onSetup}><SlidersHorizontal size={15} aria-hidden="true" /><span>{t("setup.title")}</span></button>
      <button type="button" id="open-finder" className="finder-button" onClick={openFinder}><Search size={15} aria-hidden="true" /><span>{t("find.button")}</span><kbd>Ctrl K</kbd></button>
      <Popover id="open-fixes" label={fixes.length > 0 ? t("fix.count", { count: fixes.length }) : t("fix.none")} face={<><Bell size={17} aria-hidden="true" />{fixes.length > 0 && <small className="badge">{fixes.length}</small>}</>}>
        {(close) => <section className="popover-fixes"><h2>{t("fix.title")}</h2><Fixes fixes={fixes} onLeave={close} /></section>}
      </Popover>
      <Popover id="open-legend" label={t("legend.title")} face={<CircleHelp size={17} aria-hidden="true" />}>{() => <Legend />}</Popover>
    </div>
  );
}
