/** The user's PCs, which Cast connects: what each shares, and bringing projects over from each other. */
import { Badge, Box, Bones, Button, Empty, IconButton, Item, Moai, Page, Section, Switch, Tile } from "@noah/ui";
import { ArrowDownToLine, FolderKanban, Laptop, Link2, RefreshCw, SquareArrowOutUpRight, TriangleAlert } from "@noah/ui/signs";
import { cast as statue } from "@noah/ui/statues/cast";
import { useEffect, useState } from "react";
import { api } from "../api";
import type { CastNow } from "../bindings/CastNow";
import type { FarProjectRow } from "../bindings/FarProjectRow";
import type { FarProjects as Far } from "../bindings/FarProjects";
import type { LinkedPc } from "../bindings/LinkedPc";
import { t, type MessageKey } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { attempt, joinProject, NONE, openNoahProgram, openProject, pullProject, shareProject, takeProject, useStore } from "../state/store";
import { projectName } from "../workspace/names";

/** What to do about Cast, which holds the key, the addresses and what each PC may do. */
const CAST_HINT: Record<CastNow, MessageKey> = {
  missing: "pcs.castMissing",
  closed: "pcs.castClosed",
  off: "pcs.castOff",
  noKey: "pcs.castNoKey",
  stuck: "pcs.castStuck",
  on: "pcs.castOn",
};

/** What stands in the way between this PC and that one, if anything does. */
function between({ pc, lets, allowed }: LinkedPc): string | null {
  if (lets === null) return t("pcs.oldCast", { pc: pc.name });
  if (!lets) return t("pcs.notLet", { pc: pc.name });
  return allowed ? null : t("pcs.notAllowed", { pc: pc.name });
}

/** This PC, and those it is connected to now. */
function Connected() {
  const pcs = useStore((state) => state.pcs);
  if (!pcs) return <Bones count={1} label={t("common.loading")} />;
  const { cast, name, linked } = pcs;
  const open = <Button kind={cast === "on" ? "plain" : "primary"} icon={SquareArrowOutUpRight} onClick={() => void openNoahProgram("cast")}>{t(cast === "missing" ? "pcs.getCast" : "pcs.openCast")}</Button>;
  if (cast !== "on") {
    return (
      <div id="pcs" data-cast={cast}>
        <Empty picture={<Moai of={statue} size={120} />} title={t("pcs.none")} text={<span role={cast === "stuck" ? "alert" : undefined}>{t(CAST_HINT[cast])}</span>}>{open}</Empty>
      </div>
    );
  }
  return (
    <Section title={t("pcs.linked")}>
      <div id="pcs" data-cast={cast}>
        <Box label={t("pcs.linked")}>
          <Item picture={<Tile icon={Laptop} />} title={t("pcs.this", { name })} text={t(CAST_HINT[cast])} end={open} />
          {linked.map((one) => {
            const why = between(one);
            return <Item key={one.pc.id} picture={<Tile icon={Laptop} />} title={one.pc.name} text={why ?? one.pc.address} end={<Badge dot tone={why ? "warn" : "good"}>{t(why ? "pcs.notReady" : "pcs.ready")}</Badge>} />;
          })}
          {linked.length === 0 && <li className="nothing">{t("pcs.nobody")}</li>}
        </Box>
      </div>
    </Section>
  );
}

/** What the other PCs share: each project once, whichever PCs have it. */
function FarProjects() {
  const linked = useStore((state) => state.pcs?.linked.map((one) => `${one.pc.id}${one.lets}`).join() ?? "");
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const pulling = useStore((state) => state.pulling);
  const [found, setFound] = useState<Far | null>(null);
  const [looking, setLooking] = useState(false);
  const [working, setWorking] = useState<string | null>(null);
  const load = async () => {
    setLooking(true);
    const far = await attempt(() => api.farProjects());
    if (far) setFound(far);
    setLooking(false);
  };
  useEffect(() => {
    void load();
  }, [linked]);
  if (linked === "") return null;
  const byId = new Map<string, FarProjectRow[]>();
  for (const row of found?.projects ?? []) byId.set(row.id, [...(byId.get(row.id) ?? []), row]);
  const here = [...byId.values()].flatMap(([row]) => (row?.here ? [row.here] : []));
  const busy = pulling || working !== null;
  const run = async (id: string, work: () => Promise<unknown>) => {
    setWorking(id);
    await work();
    await load();
    setWorking(null);
  };
  // One after the other; a clash stops it, because the user has to decide first.
  const pullAll = () => run("*", async () => {
    for (const path of here) if (!(await pullProject(path))) break;
  });
  const pull = (id: string, name: string) => (working === id ? t("sync.pulling") : name);
  return (
    <Section title={t("pcs.far")} hint={t("pcs.farHint")} actions={<>
      {here.length > 1 && <Button id="pull-all" kind="primary" icon={ArrowDownToLine} disabled={busy} onClick={() => void pullAll()}>{pull("*", t("pcs.pullAll", { count: here.length }))}</Button>}
      <IconButton kind="quiet" icon={RefreshCw} turning={looking} disabled={busy || looking} name={t("pcs.lookAgain")} onClick={() => void load()} />
    </>}>
      {found === null ? <Bones count={1} label={t("common.loading")} /> : (
        <Box label={t("pcs.far")}>
          {found.problems.map(({ pc, why }) => <Item key={pc} picture={<Tile icon={TriangleAlert} />} title={pc} text={<span data-far-problem={pc}>{rustText(why)}</span>} />)}
          {found.projects.length === 0 && <li className="nothing">{t("pcs.farNone")}</li>}
          {[...byId].map(([id, list]) => {
            const { here: path, alike, name, pc } = list[0]!;
            return (
              <Item key={id} picture={<Tile icon={FolderKanban} />} title={path ? <button type="button" className="link" onClick={() => openProject(path)}>{projectName(projects, path)}</button> : name}
                text={<span data-far-project={name}>{t("pcs.onPcs", { pcs: list.map((one) => one.pc.name).join(", ") })}</span>}
                end={path ? <Button icon={ArrowDownToLine} disabled={busy} onClick={() => void run(id, () => pullProject(path))}>{pull(id, t("pcs.pull"))}</Button> : <>
                  {alike && <Button icon={Link2} disabled={busy} title={alike} onClick={() => void run(id, () => joinProject(alike, id))}>{t("pcs.join")}</Button>}
                  <Button icon={ArrowDownToLine} disabled={busy} onClick={() => void run(id, () => takeProject(pc.id, id))}>{pull(id, t("pcs.take"))}</Button>
                </>} />
            );
          })}
        </Box>
      )}
    </Section>
  );
}

/** The projects of this PC, switched on when the others may have them. */
function MyProjects() {
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const [shared, setShared] = useState<ReadonlySet<string> | null>(null);
  const load = async () => {
    const found = await attempt(() => api.sharedProjects());
    if (found) setShared(new Set(found));
  };
  useEffect(() => {
    void load();
  }, [projects]);
  const change = async (path: string, on: boolean) => {
    // Shown at once: the first share of a large project takes a while. What Rust kept follows.
    setShared((before) => new Set([...(before ?? [])].filter((other) => other !== path).concat(on ? [path] : [])));
    await shareProject(path, on);
    await load();
  };
  return (
    <Section title={t("pcs.mine")} hint={t("pcs.mineHint")}>
      <div id="pcs-mine">
        <Box plain>
          {projects.length === 0 && <p className="nothing">{t("workspace.noProject")}</p>}
          {projects.map(({ path }) => <Switch key={path} label={projectName(projects, path)} hint={<span className="path">{path}</span>} on={shared?.has(path) ?? false} disabled={shared === null} onChange={(on) => void change(path, on)} />)}
        </Box>
      </div>
    </Section>
  );
}

export function PcsPage() {
  const on = useStore((state) => state.pcs?.cast === "on");
  return (
    <Page title={t("nav.pcs")} lead={t("pcs.intro")}>
      <Connected />
      {on && <FarProjects />}
      {on && <MyProjects />}
    </Page>
  );
}
