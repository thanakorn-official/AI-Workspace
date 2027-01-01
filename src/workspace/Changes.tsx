/**
 * Files and Git: every project in the folder, what the chosen one changed, and keeping it with a commit.
 * Commits are made in the user's own name. Nothing is ever pushed.
 */
import { Badge, Button, Check, IconButton, Problem, Select, useMedia } from "@noah/ui";
import { ArrowLeft, FolderGit2, GitBranch, GitCommitHorizontal, RefreshCw } from "@noah/ui/signs";
import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "../api";
import type { ProjectInfo } from "../bindings/ProjectInfo";
import type { RepoState } from "../bindings/RepoState";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { attempt, notify, useStore } from "../state/store";
import { changeLines } from "./git-model";

const nameOf = (one: ProjectInfo) => (one.path === "" ? one.name : one.path);
const changedOf = (one: ProjectInfo) => (one.state?.changes.length ?? 0) + (one.state?.more ?? 0);

function Repo({ project, info, state, running, onDone }: { project: string; info: ProjectInfo; state: RepoState; running: boolean; onDone: () => Promise<void> }) {
  /** Files left out of the commit; what is new since the last look is in. */
  const [out, setOut] = useState<ReadonlySet<string>>(new Set());
  const [message, setMessage] = useState("");
  const [shown, setShown] = useState<string | null>(null);
  const [change, setChange] = useState("");
  const [busy, setBusy] = useState(false);
  const chosen = state.changes.map((file) => file.path).filter((path) => !out.has(path));
  const open = shown !== null && state.changes.some((file) => file.path === shown) ? shown : null;

  useEffect(() => {
    if (open === null) return;
    let current = true;
    setChange(t("common.loading"));
    void api.fileChange(project, info.path, open).then(
      (text) => current && setChange(text.trim() === "" ? t("git.noText") : text),
      (cause: unknown) => current && setChange(errorText(cause)),
    );
    return () => {
      current = false;
    };
  }, [project, info.path, open, state]);

  const toggle = (path: string) => {
    const next = new Set(out);
    if (!next.delete(path)) next.add(path);
    setOut(next);
  };
  const commit = async () => {
    setBusy(true);
    const done = await attempt(() => api.commitProject(project, info.path, chosen, message));
    if (done !== undefined) {
      setMessage("");
      notify("info", t("git.committed", { count: chosen.length, project: info.name }));
      await onDone();
    }
    setBusy(false);
  };
  if (state.changes.length === 0) return <p className="nothing">{t("git.clean")}</p>;
  const stopped = state.busy ? rustText(state.busy) : running ? t("git.waitRun") : "";
  return (
    <div className="repo" data-open={open !== null ? "" : undefined}>
      <div className="repo-files">
        <Check id="git-all" checked={chosen.length === state.changes.length} onChange={(event) => setOut(new Set(event.target.checked ? [] : state.changes.map((file) => file.path)))}>{t("git.chosen", { count: chosen.length, total: state.changes.length })}</Check>
        <ul id="git-files">
          {state.changes.map((file) => (
            <li key={file.path} data-file={file.path} data-open={open === file.path ? "" : undefined}>
              <Check aria-label={t("git.include", { file: file.path })} checked={!out.has(file.path)} onChange={() => toggle(file.path)}>{null}</Check>
              <button type="button" aria-expanded={open === file.path} onClick={() => setShown(open === file.path ? null : file.path)}><span className="path">{file.path}</span><small data-kind={file.kind}>{t(`git.${file.kind}`)}</small></button>
            </li>
          ))}
        </ul>
        {state.more > 0 && <p className="nothing">{t("git.more", { count: state.more })}</p>}
        <form id="git-commit" className="commit" onSubmit={(event) => { event.preventDefault(); void commit(); }}>
          <textarea id="commit-message" rows={2} maxLength={5000} value={message} aria-label={t("git.message")} placeholder={t("git.message")} onChange={(event) => setMessage(event.target.value)} />
          <p>{stopped || t("git.commitHint")}</p>
          <Button type="submit" kind="primary" icon={GitCommitHorizontal} disabled={busy || stopped !== "" || chosen.length === 0 || message.trim() === ""}>{busy ? t("git.committing") : t("git.commit", { count: chosen.length })}</Button>
        </form>
      </div>
      <div className="repo-change">
        {open === null ? <p className="nothing">{t("git.pickFile")}</p> : <>
          <header><IconButton small kind="quiet" icon={ArrowLeft} name={t("git.backToFiles")} onClick={() => setShown(null)} /><span className="path">{open}</span></header>
          <pre id="git-change" className="code" tabIndex={0} aria-label={t("git.changeOf", { file: open })}>{changeLines(change).map(({ sign, text, at }, index) => <span key={index} data-sign={sign}>{at === undefined ? text : `${t("git.place", { line: at })} ${text}`}{"\n"}</span>)}</pre>
        </>}
      </div>
    </div>
  );
}

export function Changes({ visible }: { visible: boolean }) {
  const project = useStore((state) => state.project);
  const running = useStore((state) => state.detail?.running ?? false);
  const pulling = useStore((state) => state.pulling);
  const narrow = useMedia("(max-width: 1120px)");
  const [projects, setProjects] = useState<ProjectInfo[] | null>(null);
  const [path, setPath] = useState<string | null>(null);
  const [looking, setLooking] = useState(false);
  const load = useCallback(async () => {
    if (!project) return;
    setLooking(true);
    const found = await attempt(() => api.folderProjects(project));
    if (found) setProjects(found);
    setLooking(false);
  }, [project]);
  useEffect(() => {
    setProjects(null);
    setPath(null);
  }, [project]);
  // Read when the page opens and after something that changes files: a run, a pull, or work in another program.
  useEffect(() => {
    if (!visible || pulling) return;
    void load();
    const again = () => void load();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [visible, load, running, pulling]);

  if (!project || !projects) return <p className="nothing" role="status">{t("common.loading")}</p>;
  // First the one that needs a look: the first with changes, else the first there is.
  const chosen = projects.find((one) => one.path === path) ?? projects.find((one) => (one.state?.changes.length ?? 0) > 0) ?? projects[0];
  if (!chosen) return null;
  const { state } = chosen;
  const startGit = async () => {
    await attempt(() => api.startProjectGit(project, chosen.path));
    await load();
  };
  const several = projects.length > 1;
  return (
    <div className="changes" data-several={several && !narrow ? "" : undefined}>
      {several && !narrow && (
        <nav aria-label={t("git.projects")}>
          <h2>{t("git.projectsCount", { count: projects.length })}</h2>
          <ul>
            {projects.map((one) => {
              const changed = changedOf(one);
              return (
                <li key={one.path}>
                  <button type="button" aria-current={chosen.path === one.path || undefined} title={one.path || undefined} onClick={() => setPath(one.path)}>
                    <FolderGit2 size={16} aria-hidden="true" />
                    <span>{nameOf(one)}<small>{one.state?.branch ?? (one.repo ? "" : t("git.none"))}</small></span>
                    {one.problem ? <Badge tone="danger">!</Badge> : changed > 0 && <Badge>{changed}</Badge>}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
      )}
      <section aria-label={nameOf(chosen)}>
        <header>
          {several && narrow ? <Select name="git-project" bare label={t("git.projects")} value={chosen.path} options={projects.map((one) => [one.path, changedOf(one) > 0 ? t("git.nameChanged", { name: nameOf(one), count: changedOf(one) }) : nameOf(one)] as const)} onPick={setPath} /> : <h2>{nameOf(chosen)}</h2>}
          {state && <p>
            <span className="with-logo"><GitBranch size={15} aria-hidden="true" />{state.branch ?? t("git.noBranch")}</span>
            {state.ahead > 0 && <span>{t("git.ahead", { count: state.ahead })}</span>}
            {state.behind > 0 && <span>{t("git.behind", { count: state.behind })}</span>}
            {state.lastCommit && <span className="last-commit" title={state.lastCommit}>{t("git.last", { subject: state.lastCommit })}</span>}
          </p>}
          <IconButton id="git-refresh" kind="quiet" icon={RefreshCw} turning={looking} disabled={looking} name={t("git.refresh")} onClick={() => void load()} />
        </header>
        {chosen.problem && <Problem>{rustText(chosen.problem)}</Problem>}
        {!chosen.repo && !chosen.problem && (
          chosen.heldBy !== null ? <p className="nothing">{t("git.heldBy", { project: chosen.heldBy || t("git.folderItself") })}</p> : (
            <div className="no-git"><p>{t("git.noneYet")}</p><Button id="git-start" kind="primary" disabled={running} onClick={() => void startGit()}>{t("git.start")}</Button></div>
          )
        )}
        {state && <Repo key={chosen.path} project={project} info={chosen} state={state} running={running || pulling} onDone={load} />}
      </section>
    </div>
  );
}
