/** What a project shows before its first run: the question, and under the box some tasks to begin with. */
import { Moai } from "@noah/ui";
import { setDraft } from "../state/store";
import { t, type MessageKey } from "../i18n";

const EXAMPLES: MessageKey[] = ["first.explain", "first.fix", "first.phone", "first.page"];
const STEPS: ReadonlyArray<readonly [title: MessageKey, text: MessageKey]> = [
  ["first.step1", "first.step1Hint"],
  ["first.step2", "first.step2Hint"],
  ["first.step3", "first.step3Hint"],
];

export function FirstQuestion({ name }: { name: string }) {
  return (
    <div className="first-question">
      <Moai of="workspace" size={72} />
      <div>
        <h2>{t("first.title", { name })}</h2>
        <p>{t("first.lead")}</p>
      </div>
    </div>
  );
}

export function FirstHelp() {
  return (
    <div className="first-help">
      <h3 id="first-examples">{t("first.examples")}</h3>
      <ul className="first-examples" aria-labelledby="first-examples">
        {EXAMPLES.map((key) => <li key={key}><button type="button" onClick={() => setDraft(t(key))}>{t(key)}</button></li>)}
      </ul>
      <ol className="first-steps">
        {STEPS.map(([title, text], index) => (
          <li key={title}><b aria-hidden="true">{index + 1}</b><div><h3>{t(title)}</h3><p>{t(text)}</p></div></li>
        ))}
      </ol>
    </div>
  );
}
