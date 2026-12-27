/** The user's PCs, which Cast connects: what each shares, and bringing projects over from each other. */
import { ArrowDownToLine, ExternalLink, Laptop, Link2, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api";
import type { CastNow } from "../bindings/CastNow";
import type { FarProjectRow } from "../bindings/FarProjectRow";
import type { FarProjects as Far } from "../bindings/FarProjects";
import type { LinkedPc } from "../bindings/LinkedPc";
import { t, type MessageKey } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { attempt, joinProject, openNoahProgram, openProject, pullProject, shareProject, takeProject, useStore, NONE } from "../state/store";
import { projectName } from "../workspace/Home";

/** What to do about Cast, which holds the key, the addresses and what each PC may do. */
const CAST_HINT: Record<CastNow, MessageKey> = {
  missing: "pcs.castMissing",
  closed: "pcs.castClosed",
  off: "pcs.castOff",
  noKey: "pcs.castNoKey",
  stuck: "pcs.castStuck",
  on: "pcs.castOn",
};

function ThisPc() {
  const pcs = useStore((state) => state.pcs);
  if (!pcs) return <p className="hint">{t("common.loading")}</p>;
  const { cast, name } = pcs;
  return (
    <section aria-labelledby="pcs-this" className="pcs-section" data-cast={cast}>
      <header className="section-head">
        <div>
          <h2 id="pcs-this">{t("pcs.this", { name })}</h2>
          <p className={cast === "stuck" ? "inline-alert" : "hint"} role={cast === "stuck" ? "alert" : undefined}>{t(CAST_HINT[cast])}</p>
        </div>
        <button type="button" className={cast === "on" ? undefined : "button-primary"} onClick={() => void openNoahProgram("cast")}><ExternalLink size={15} aria-hidden="true" />{t(cast === "missing" ? "pcs.getCast" : "pcs.openCast")}</button>
      </header>
    </section>
  );
}

/** What stands in the way between this PC and that one, if anything does. */
function between({ pc, lets, allowed }: LinkedPc): string | null {
  if (lets === null) return t("pcs.oldCast", { pc: pc.name });
  if (!lets) return t("pcs.notLet", { pc: pc.name });
  return allowed ? null : t("pcs.notAllowed", { pc: pc.name });
}

function Linked() {
  const linked = useStore((state) => state.pcs?.linked ?? NONE);
  return (
    <section aria-labelledby="pcs-linked" className="pcs-section">
      <header className="section-head"><h2 id="pcs-linked">{t("pcs.linked")}</h2></header>
      {linked.length === 0 && <p className="hint">{t("pcs.nobody")}</p>}
      <ul className="pcs-list">
        {linked.map((one) => {
          const why = between(one);
          return (
            <li key={one.pc.id}>
              <Laptop size={18} aria-hidden="true" />
              <div className="pcs-project">
                <strong>{one.pc.name}</strong>
                {why && <span className="hint">{why}</span>}
              </div>
              <span className="hint mono">{one.pc.address}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** What the other PCs share: each project once, whichever PCs have it. */
function FarProjects() {
  const linked = useStore((state) => state.pcs?.linked.map((one) => `${one.pc.id}${one.lets}`).join() ?? "");
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const pulling = useStore((state) => state.pulling);
  const [found, setFound] = useState<Far | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const load = async () => {
    const far = await attempt(() => api.farProjects());
    if (far) setFound(far);
  };
  useEffect(() => {
    void load();
  }, [linked]);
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
  return (
    <section aria-labelledby="pcs-far" className="pcs-section">
      <header className="section-head">
        <div>
          <h2 id="pcs-far">{t("pcs.far")}</h2>
          <p className="hint">{t("pcs.farHint")}</p>
        </div>
        <div className="cli-actions">
          <button type="button" disabled={busy} onClick={() => void load()}><RefreshCw size={15} aria-hidden="true" />{t("pcs.lookAgain")}</button>
          {here.length > 1 && <button type="button" className="button-primary" disabled={busy} onClick={() => void pullAll()}><ArrowDownToLine size={15} aria-hidden="true" />{working === "*" ? t("sync.pulling") : t("pcs.pullAll", { count: here.length })}</button>}
        </div>
      </header>
      {found === null && linked !== "" && <p className="hint">{t("common.loading")}</p>}
      {(linked === "" || found?.projects.length === 0) && <p className="hint">{t("pcs.farNone")}</p>}
      {linked !== "" && found?.problems.map(({ pc, why }) => <p key={pc} className="hint" data-far-problem={pc}>{`${pc}: ${rustText(why)}`}</p>)}
      <ul className="pcs-list">
        {[...byId.entries()].map(([id, list]) => {
          const row = list[0]!;
          const { here: path, alike } = row;
          return (
            <li key={id} data-far-project={row.name}>
              <div className="pcs-project">
                {path ? <button type="button" className="link" onClick={() => void openProject(path)}>{projectName(projects, path)}</button> : <strong>{row.name}</strong>}
                <span className="hint">{t("pcs.onPcs", { pcs: list.map((one) => one.pc.name).join(", ") })}</span>
              </div>
              {path ? (
                <button type="button" disabled={busy} onClick={() => void run(id, () => pullProject(path))}><ArrowDownToLine size={15} aria-hidden="true" />{working === id ? t("sync.pulling") : t("pcs.pull")}</button>
              ) : (
                <>
                  {alike && <button type="button" disabled={busy} title={alike} onClick={() => void run(id, () => joinProject(alike, id))}><Link2 size={15} aria-hidden="true" />{t("pcs.join")}</button>}
                  <button type="button" disabled={busy} onClick={() => void run(id, () => takeProject(row.pc.id, id))}><ArrowDownToLine size={15} aria-hidden="true" />{working === id ? t("sync.pulling") : t("pcs.take")}</button>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** The projects of this PC, ticked when the others may have them. */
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
    <section aria-labelledby="pcs-mine" className="pcs-section">
      <header className="section-head">
        <div>
          <h2 id="pcs-mine">{t("pcs.mine")}</h2>
          <p className="hint">{t("pcs.mineHint")}</p>
        </div>
      </header>
      {projects.length === 0 && <p className="hint">{t("workspace.noProject")}</p>}
      <ul className="pcs-list">
        {projects.map((project) => (
          <li key={project.path}>
            <label className="check">
              <input type="checkbox" checked={shared?.has(project.path) ?? false} disabled={shared === null} onChange={(event) => void change(project.path, event.target.checked)} />
              {projectName(projects, project.path)}
            </label>
            <span className="hint mono path" title={project.path}>{project.path}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function PcsPage() {
  const on = useStore((state) => state.pcs?.cast === "on");
  return (
    <div className="page pcs-page">
      <header className="page-head">
        <div>
          <h1>{t("pcs.title")}</h1>
          <p className="hint">{t("pcs.intro")}</p>
        </div>
      </header>
      <ThisPc />
      {on && <Linked />}
      {on && <FarProjects />}
      {on && <MyProjects />}
    </div>
  );
}
