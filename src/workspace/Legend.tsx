/** What each box, line and colour of the tree means, and the keys that work everywhere. */
import { Bot, ListChecks, Users } from "@noah/ui/signs";
import { Fragment, type ReactNode } from "react";
import { t } from "../i18n";
import { LeadIcon, Status } from "../ui/common";

const icon = { size: 18, "aria-hidden": true } as const;

export function Legend() {
  const parts: ReadonlyArray<readonly [title: string, signs: ReadonlyArray<readonly [sign: ReactNode, name: string | null, meaning: string]>]> = [
    [t("legend.boxes"), [
      [<LeadIcon size={icon.size} />, t("tree.orchestrator"), t("legend.orchestrator")],
      [<Users {...icon} />, t("inspector.teamKind"), t("legend.team")],
      [<Bot {...icon} />, t("inspector.agentKind"), t("legend.agent")],
      [<ListChecks {...icon} />, t("inspector.task"), t("legend.task")],
    ]],
    [t("legend.lines"), [
      [<i data-kind="tree" />, null, t("legend.solid")],
      [<i data-kind="active" />, null, t("legend.active")],
      [<i data-kind="dependency" />, null, t("legend.dashed")],
    ]],
    [t("legend.states"), [
      [<Status status="running" />, null, t("legend.running")],
      [<Status status="reviewing" />, null, t("legend.reviewing")],
      [<Status status="completed" />, null, t("legend.completed")],
      [<Status status="blocked" />, null, t("legend.blocked")],
      [<Status status="failed" />, null, t("legend.failed")],
    ]],
    [t("legend.keys"), [
      [<kbd>Ctrl K</kbd>, null, t("legend.find")],
      [<kbd>Ctrl Enter</kbd>, null, t("legend.start")],
      [<kbd>Esc</kbd>, null, t("legend.escape")],
    ]],
  ];
  return (
    <dl className="legend">
      {parts.map(([title, signs]) => (
        <Fragment key={title}>
          <dt data-title="">{title}</dt>
          {signs.map(([sign, name, meaning]) => <div key={meaning}><dt>{sign}</dt><dd>{name && <b>{name} </b>}{meaning}</dd></div>)}
        </Fragment>
      ))}
    </dl>
  );
}
