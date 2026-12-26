/** The Go strip under the run: one look tells where the work is. */
import { Check, Pause, X } from "lucide-react";
import { t } from "../i18n";
import { selectNames, useStore, NONE } from "../state/store";
import { flowOf, goOf } from "./go-model";

function Titles({ titles }: { titles: string[] }) {
  const [first, ...rest] = titles;
  return <span className="go-titles" title={titles.join("\n")}>{first}{rest.length > 0 && <span className="hint"> {t("go.more", { count: rest.length })}</span>}</span>;
}

export function GoStrip({ onOpen }: { onOpen: () => void }) {
  const tasks = useStore((state) => state.detail?.tasks ?? NONE);
  const status = useStore((state) => state.detail?.session?.status ?? null);
  const accounts = useStore(selectNames);
  const go = goOf(status, tasks);
  if (go.total === 0 && go.stage === null) return null;
  const flow = flowOf(status, go.total);
  const share = go.total === 0 ? 0 : go.done / go.total;
  return (
    <button type="button" className="go-strip" onClick={onOpen} title={t("go.open")}>
      <span className="go-name">{t("go.name")}</span>
      <span className="go-flow">
        {(["plan", "do", "check"] as const).map((part, index) => {
          const state = flow[index];
          return (
            <span key={part} className="go-step" data-state={state}>
              <span className="go-dot" aria-hidden="true">{state === "done" ? <Check size={12} /> : state === "failed" ? <X size={12} /> : state === "stopped" ? <Pause size={10} /> : index + 1}</span>
              {t(`go.${part}`)}
              {part === "do" && go.total > 0 && <span className="go-bar" aria-hidden="true"><span style={{ width: `${share * 100}%` }} /></span>}
            </span>
          );
        })}
      </span>
      <span className="go-count">{t("go.count", { done: go.done, total: go.total })}</span>
      {go.failed > 0 && <span className="go-count" data-tone="danger">{t("go.failed", { count: go.failed })}</span>}
      {go.stage && <span className="go-part"><b>{t("go.now")}</b> {t(`go.${go.stage}`)}</span>}
      {!go.stage && go.working.length > 0 && <span className="go-part"><b>{t("go.now")}</b> <Titles titles={go.working} /></span>}
      {go.next.length > 0 && <span className="go-part"><b>{t("go.next")}</b> <Titles titles={go.next} /></span>}
      {accounts !== "" && <span className="go-part go-accounts"><b>{t("go.accounts")}</b> <span className="go-titles" title={accounts}>{accounts}</span></span>}
    </button>
  );
}
