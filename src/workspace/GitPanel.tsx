/**
 * The Git tab: every project in the folder on the left; what the chosen one changed, and committing it, on
 * the right. Commits are made in the user's own name. Nothing is ever pushed.
 */
import { FolderGit2, GitBranch, GitCommitHorizontal, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "../api";
import type { ProjectInfo } from "../bindings/ProjectInfo";
import type { RepoState } from "../bindings/RepoState";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { attempt, notify, useStore } from "../state/store";
import { lineSign } from "./git-model";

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
  const stopped = state.busy ? rustText(state.busy) : running ? t("git.waitRun") : "";
  return (
    <>
      <p className="git-facts">
        <span className="inline-icon"><GitBranch size={14} aria-hidden="true" />{state.branch ?? t("git.noBranch")}</span>
        {state.ahead > 0 && <span>{t("git.ahead", { count: state.ahead })}</span>}
        {state.behind > 0 && <span>{t("git.behind", { count: state.behind })}</span>}
        {state.lastCommit && <span className="hint">{t("git.last", { subject: state.lastCommit })}</span>}
      </p>
      {state.changes.length === 0 ? <p className="hint">{t("git.clean")}</p> : (
        <div className="git-work" data-open={open !== null || undefined}>
          <div className="git-files">
            <label className="check">
              <input
                type="checkbox"
                checked={chosen.length === state.changes.length}
                onChange={(event) => setOut(new Set(event.target.checked ? [] : state.changes.map((file) => file.path)))}
              />
              {t("git.chosen", { count: chosen.length, total: state.changes.length })}
            </label>
            <ul>
              {state.changes.map((file) => (
                <li key={file.path} data-open={open === file.path || undefined}>
                  <input type="checkbox" aria-label={t("git.include", { file: file.path })} checked={!out.has(file.path)} onChange={() => toggle(file.path)} />
                  <button type="button" className="link mono" aria-expanded={open === file.path} onClick={() => setShown(open === file.path ? null : file.path)}>{file.path}</button>
                  <span className="git-kind" data-kind={file.kind}>{t(`git.${file.kind}`)}</span>
                </li>
              ))}
            </ul>
            {state.more > 0 && <p className="hint">{t("git.more", { count: state.more })}</p>}
          </div>
          {open !== null && (
            <pre className="git-change" tabIndex={0} aria-label={t("git.changeOf", { file: open })}>
              {change.split("\n").map((line, index) => <span key={index} data-sign={lineSign(line)}>{line}{"\n"}</span>)}
            </pre>
          )}
        </div>
      )}
      {state.changes.length > 0 && (
        <form className="git-commit" onSubmit={(event) => { event.preventDefault(); void commit(); }}>
          <label htmlFor="commit-message" className="visually-hidden">{t("git.message")}</label>
          <textarea id="commit-message" rows={2} maxLength={5000} value={message} placeholder={t("git.message")} onChange={(event) => setMessage(event.target.value)} />
          <div className="form-actions">
            <span className="hint">{stopped || t("git.commitHint")}</span>
            <button type="submit" className="button-primary" disabled={busy || stopped !== "" || chosen.length === 0 || message.trim() === ""}>
              <GitCommitHorizontal size={15} aria-hidden="true" />
              {busy ? t("git.committing") : t("git.commit", { count: chosen.length })}
            </button>
          </div>
        </form>
      )}
    </>
  );
}

export function GitPanel({ visible }: { visible: boolean }) {
  const project = useStore((state) => state.project);
  const running = useStore((state) => state.detail?.running ?? false);
  const pulling = useStore((state) => state.pulling);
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
  // Read when the tab opens and after something that changes files: a run, a pull, or work in another program.
  useEffect(() => {
    if (!visible || pulling) return;
    void load();
    const again = () => void load();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [visible, load, running, pulling]);

  if (!project || !projects) return <p className="hint panel-empty">{t("common.loading")}</p>;
  // First the one that needs a look: the first with changes, else the first there is.
  const chosen = projects.find((one) => one.path === path) ?? projects.find((one) => (one.state?.changes.length ?? 0) > 0) ?? projects[0];
  const startGit = async (one: ProjectInfo) => {
    await attempt(() => api.startProjectGit(project, one.path));
    await load();
  };
  const name = (one: ProjectInfo) => (one.path === "" ? one.name : one.path);
  return (
    <div className="git-panel" data-single={projects.length === 1 || undefined}>
      {projects.length > 1 && (
        <nav className="git-projects" aria-label={t("git.projects")}>
          <h2>{t("git.projectsCount", { count: projects.length })}</h2>
          <ul>
            {projects.map((one) => {
              const changed = (one.state?.changes.length ?? 0) + (one.state?.more ?? 0);
              return (
                <li key={one.path}>
                  <button type="button" aria-current={chosen?.path === one.path || undefined} onClick={() => setPath(one.path)}>
                    <FolderGit2 size={15} aria-hidden="true" />
                    <span className="git-name" title={one.path}>{name(one)}</span>
                    {one.problem ? <span className="git-count" data-tone="danger">!</span> : changed > 0 ? <span className="git-count" title={t("git.changedFiles", { count: changed })}>{changed}</span> : null}
                    <span className="hint">{one.state?.branch ?? (one.repo ? "" : t("git.none"))}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
      )}
      {chosen && (
        <section className="git-project" aria-labelledby="git-project-name">
          <header className="section-head">
            <h2 id="git-project-name">{name(chosen)}</h2>
            <button type="button" disabled={looking} onClick={() => void load()}><RefreshCw size={15} aria-hidden="true" />{t("git.refresh")}</button>
          </header>
          {chosen.problem && <p className="inline-alert">{rustText(chosen.problem)}</p>}
          {!chosen.repo && !chosen.problem && (
            chosen.heldBy !== null ? <p className="hint">{t("git.heldBy", { project: chosen.heldBy || t("git.folderItself") })}</p> : (
              <div className="git-start">
                <p>{t("git.noneYet")}</p>
                <button type="button" className="button-primary" disabled={running} onClick={() => void startGit(chosen)}>{t("git.start")}</button>
              </div>
            )
          )}
          {chosen.state && <Repo key={chosen.path} project={project} info={chosen} state={chosen.state} running={running || pulling} onDone={load} />}
        </section>
      )}
    </div>
  );
}
