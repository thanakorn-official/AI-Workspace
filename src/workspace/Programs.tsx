/** Terminals and programs to open in the project's folder, and those that are still open. */
import { Bones, Box, Button, Check, Dialog, IconButton, Item, SearchField, Section, Tile } from "@noah/ui";
import { AppWindow, Terminal, X } from "@noah/ui/signs";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import type { OpenTool } from "../bindings/OpenTool";
import type { StartApp } from "../bindings/StartApp";
import type { Tool } from "../bindings/Tool";
import type { ToolKind } from "../bindings/ToolKind";
import { t } from "../i18n";
import { attempt, closeTool, NONE, openTool, saveOwnTools, showTool, useStore } from "../state/store";
import { formatMoment } from "../ui/common";
import { projectName } from "./names";
import { appsToShow } from "./programs-model";

/** As Windows draws it, or a sign for one that has no picture. */
export function ToolPicture({ tool, size }: { tool: Tool | undefined; size: number }) {
  if (tool?.picture) return <img src={tool.picture} width={size} height={size} alt="" draggable={false} />;
  const Sign = tool?.kind === "terminal" ? Terminal : AppWindow;
  return <Sign size={size} aria-hidden="true" />;
}

/** The kind of a list: each with its picture over its name, as the Start menu has them. */
function Launchers({ kind, tools, open }: { kind: ToolKind; tools: readonly Tool[]; open: ReadonlySet<string> }) {
  return (
    <ul className="launchers" data-kind={kind}>
      {tools.filter((tool) => tool.kind === kind).map((tool) => (
        <li key={tool.id}>
          <button type="button" title={t(tool.own ? "programs.openOwn" : "programs.openHere")} onClick={() => void openTool(tool.id)}>
            <ToolPicture tool={tool} size={36} />
            <span>{tool.name}</span>
            {open.has(tool.id) && <small>{t("programs.isOpen")}</small>}
          </button>
        </li>
      ))}
    </ul>
  );
}

function OpenItem({ one, tool, from }: { one: OpenTool; tool: Tool | undefined; from?: string }) {
  const title = one.title && one.title !== one.name ? one.title : null;
  return (
    <Item picture={<Tile><ToolPicture tool={tool} size={30} /></Tile>} title={one.name}
      text={<>
        {one.title === null ? <span role="status">{t("programs.opening")}</span> : title && <span className="program-title">{title}</span>}
        {from && <span>{t("programs.from", { project: from })}</span>}
        {one.title !== null && <time dateTime={one.since}>{t("programs.since", { time: formatMoment(one.since) })}</time>}
      </>}
      end={one.title !== null && <>
        <Button small aria-label={t("programs.showName", { name: one.name })} onClick={() => void showTool(one.key)}>{t("programs.show")}</Button>
        <IconButton small kind="quiet" icon={X} name={t("programs.close", { name: one.name })} onClick={() => void closeTool(one.key)} />
      </>} />
  );
}

/** Ticks programs of the Start menu. The ones ticked before come first. */
function ChooseDialog({ chosen, onClose }: { chosen: readonly string[]; onClose: () => void }) {
  const [apps, setApps] = useState<StartApp[] | null>(null);
  const [ticked, setTicked] = useState<readonly string[]>(chosen);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let current = true;
    void attempt(() => api.startMenuApps()).then((found) => { if (current) setApps(found ?? []); });
    return () => { current = false; };
  }, []);
  const shown = useMemo(() => appsToShow(apps ?? [], query, chosen), [apps, query, chosen]);
  const tick = (path: string, on: boolean) => setTicked((all) => (on ? [...all, path] : all.filter((one) => one !== path)));
  const save = async () => {
    setSaving(true);
    if (await saveOwnTools(ticked)) onClose();
    else setSaving(false);
  };
  return (
    <Dialog title={t("programs.chooseTitle")} text={t("programs.chooseText")} close={{ name: t("common.close"), run: onClose }}
      actions={<Button kind="primary" disabled={apps === null || saving} onClick={() => void save()}>{t("programs.save")}</Button>}>
      <SearchField label={t("programs.search")} value={query} onChange={setQuery} />
      <div className="app-list">
        {apps === null ? <Bones count={5} label={t("common.loading")} />
          : shown.length === 0 ? <p className="nothing">{t("programs.notFound")}</p>
          : <fieldset className="picks"><legend className="ui-hidden">{t("programs.chooseTitle")}</legend>
              {shown.map(({ path, name }) => <Check key={path} checked={ticked.includes(path)} onChange={(event) => tick(path, event.target.checked)}>{name}</Check>)}
            </fieldset>}
      </div>
    </Dialog>
  );
}

export function Programs() {
  const project = useStore((state) => state.project);
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const tools = useStore((state) => state.tools);
  const opened = useStore((state) => state.opened);
  const [choosing, setChoosing] = useState(false);
  if (!tools) return <Bones label={t("common.loading")} />;
  const here = opened.filter((one) => one.project === project);
  const elsewhere = opened.filter((one) => one.project !== project);
  const openHere = new Set(here.map((one) => one.tool));
  const toolOf = (one: OpenTool) => tools.find((tool) => tool.id === one.tool);
  return (
    <div className="programs">
      <div>
        <Section title={t("programs.terminals")}><Launchers kind="terminal" tools={tools} open={openHere} /></Section>
        <Section title={t("programs.programs")} actions={<Button small kind="quiet" onClick={() => setChoosing(true)}>{t("programs.choose")}</Button>}>
          <Launchers kind="program" tools={tools} open={openHere} />
        </Section>
      </div>
      <div>
        <Section title={t("programs.open")}>
          {here.length === 0 ? <p className="nothing">{t("programs.none")}</p> : <Box label={t("programs.open")}>{here.map((one) => <OpenItem key={one.key} one={one} tool={toolOf(one)} />)}</Box>}
        </Section>
        {elsewhere.length > 0 && (
          <Section title={t("programs.elsewhere")}>
            <Box label={t("programs.elsewhere")}>{elsewhere.map((one) => <OpenItem key={one.key} one={one} tool={toolOf(one)} from={projectName(projects, one.project)} />)}</Box>
          </Section>
        )}
      </div>
      {choosing && <ChooseDialog chosen={tools.filter((tool) => tool.own).map((tool) => tool.id)} onClose={() => setChoosing(false)} />}
    </div>
  );
}
