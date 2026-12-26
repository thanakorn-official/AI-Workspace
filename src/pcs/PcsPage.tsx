/** The user's PCs: connect them with one key, and bring projects over from each other. */
import { ArrowDownToLine, Copy, Eye, KeyRound, Laptop, Link2, Plus, RefreshCw, X } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../api";
import type { FarProjectRow } from "../bindings/FarProjectRow";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { attempt, changePcs, joinProject, notify, openProject, pullProject, shareProject, takeProject, useStore, NONE } from "../state/store";
import { projectName } from "../workspace/Home";

/** The three ways to get a key. A key that is there already on this PC is the shortest. */
function GetKey({ again, onDone }: { again: boolean; onDone: () => void }) {
  const multiDesk = useStore((state) => state.pcs?.multiDesk ?? false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (work: () => ReturnType<typeof api.pcs>) => {
    setBusy(true);
    if (await changePcs(work)) onDone();
    setBusy(false);
  };
  const enter = (event: FormEvent) => {
    event.preventDefault();
    void run(() => api.enterPcsKey(typed));
  };
  return (
    <div className="key-ways">
      {multiDesk && (
        <button type="button" className="button-primary" disabled={busy} onClick={() => void run(() => api.useMultiDeskKey())}><KeyRound size={15} aria-hidden="true" />{t("pcs.useMultiDesk")}</button>
      )}
      <button type="button" className={multiDesk || again ? undefined : "button-primary"} disabled={busy} onClick={() => void run(() => api.newPcsKey())}><Plus size={15} aria-hidden="true" />{t("pcs.newKey")}</button>
      <form onSubmit={enter}>
        <input value={typed} aria-label={t("pcs.enterKey")} placeholder={t("pcs.enterKey")} spellCheck={false} autoComplete="off" onChange={(event) => setTyped(event.target.value)} />
        <button type="submit" disabled={busy || typed.trim() === ""}>{t("pcs.useKey")}</button>
      </form>
      {again && <button type="button" onClick={onDone}>{t("common.cancel")}</button>}
    </div>
  );
}

function ThisPc() {
  const pcs = useStore((state) => state.pcs);
  const [key, setKey] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!pcs) return <p className="hint">{t("common.loading")}</p>;
  const connect = async (on: boolean) => {
    setBusy(true);
    await changePcs(() => api.connectPcs(on));
    setBusy(false);
  };
  const copy = async () => {
    const text = key ?? (await attempt(() => api.showPcsKey()));
    if (!text) return;
    await navigator.clipboard.writeText(text);
    notify("info", t("pcs.copied"));
  };
  return (
    <section aria-labelledby="pcs-this" className="pcs-section">
      <header className="section-head">
        <div>
          <h2 id="pcs-this">{t("pcs.this", { name: pcs.name })}</h2>
          <p className="hint">{t(pcs.hasKey ? "pcs.keyHint" : "pcs.start")}</p>
        </div>
        {pcs.hasKey && (
          <label className="check">
            <input type="checkbox" checked={pcs.on} disabled={busy} onChange={(event) => void connect(event.target.checked)} />
            {t("pcs.on")}
          </label>
        )}
      </header>
      {pcs.problem && <p className="inline-alert" role="alert">{rustText(pcs.problem)}</p>}
      {pcs.hasKey && !changing && (
        <div className="cli-actions">
          {key && <code className="pcs-key">{key}</code>}
          <button type="button" onClick={() => void copy()}><Copy size={15} aria-hidden="true" />{t("pcs.copyKey")}</button>
          {!key && <button type="button" onClick={() => void attempt(() => api.showPcsKey()).then((text) => text && setKey(text))}><Eye size={15} aria-hidden="true" />{t("pcs.showKey")}</button>}
          <button type="button" onClick={() => { setKey(null); setChanging(true); }}><KeyRound size={15} aria-hidden="true" />{t("pcs.changeKey")}</button>
        </div>
      )}
      {(!pcs.hasKey || changing) && <GetKey again={changing} onDone={() => setChanging(false)} />}
    </section>
  );
}

/** PCs behind a VPN are not found by themselves; one of the two needs the other's address. */
function Addresses() {
  const saved = useStore((state) => state.pcs?.addresses ?? NONE);
  const [typed, setTyped] = useState("");
  const save = (addresses: string[]) => changePcs(() => api.savePcAddresses(addresses));
  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (typed.trim() !== "" && (await save([...saved, typed]))) setTyped("");
  };
  return (
    <details className="pcs-addresses" open={saved.length > 0 || undefined}>
      <summary>{t("pcs.addresses")}</summary>
      <p className="hint">{t("pcs.addressesHint")}</p>
      <ul>
        {saved.map((address) => (
          <li key={address} className="tag">
            {address}
            <button type="button" className="link" aria-label={t("pcs.removeAddress", { address })} onClick={() => void save(saved.filter((other) => other !== address))}><X size={12} aria-hidden="true" /></button>
          </li>
        ))}
      </ul>
      <form onSubmit={(event) => void add(event)}>
        <input value={typed} aria-label={t("pcs.address")} placeholder={t("pcs.address")} spellCheck={false} onChange={(event) => setTyped(event.target.value)} />
        <button type="submit" disabled={typed.trim() === ""}>{t("pcs.addAddress")}</button>
      </form>
    </details>
  );
}

function Linked() {
  const linked = useStore((state) => state.pcs?.linked ?? NONE);
  return (
    <section aria-labelledby="pcs-linked" className="pcs-section">
      <header className="section-head"><h2 id="pcs-linked">{t("pcs.linked")}</h2></header>
      {linked.length === 0 && <p className="hint">{t("pcs.nobody")}</p>}
      <ul className="pcs-list">
        {linked.map((pc) => (
          <li key={pc.id}>
            <Laptop size={18} aria-hidden="true" />
            <strong>{pc.name}</strong>
            <span className="hint mono">{pc.address}</span>
          </li>
        ))}
      </ul>
      <Addresses />
    </section>
  );
}

/** What the other PCs share: each project once, whichever PCs have it. */
function FarProjects() {
  const linked = useStore((state) => state.pcs?.linked.map((pc) => pc.id).join() ?? "");
  const projects = useStore((state) => state.overview?.projects ?? NONE);
  const pulling = useStore((state) => state.pulling);
  const [rows, setRows] = useState<FarProjectRow[] | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const load = async () => {
    const found = await attempt(() => api.farProjects());
    if (found) setRows(found);
  };
  useEffect(() => {
    void load();
  }, [linked]);
  const byId = new Map<string, FarProjectRow[]>();
  for (const row of rows ?? []) byId.set(row.id, [...(byId.get(row.id) ?? []), row]);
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
      {rows === null && linked !== "" && <p className="hint">{t("common.loading")}</p>}
      {(linked === "" || rows?.length === 0) && <p className="hint">{t("pcs.farNone")}</p>}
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
  const on = useStore((state) => state.pcs?.on ?? false);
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
