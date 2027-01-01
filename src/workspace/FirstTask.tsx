/** What a project shows before its first run: the question, and under the box some tasks to begin with. */
import { Button, Moai } from "@noah/ui";
import { workspace as statue } from "@noah/ui/statues/workspace";
import { t, type MessageKey } from "../i18n";
import { setDraft } from "../state/store";

const EXAMPLES: MessageKey[] = ["first.explain", "first.fix", "first.phone", "first.page"];
const STEPS: ReadonlyArray<readonly [title: MessageKey, text: MessageKey]> = [
  ["first.step1", "first.step1Hint"],
  ["first.step2", "first.step2Hint"],
  ["first.step3", "first.step3Hint"],
];

export function FirstQuestion({ name }: { name: string }) {
  return (
    <div id="first-question" className="first-question">
      <div><h2>{t("first.title", { name })}</h2><p>{t("first.lead")}</p></div>
      <Moai of={statue} unit="clamp(34px, 7cqi, 54px)" />
    </div>
  );
}

export function FirstHelp() {
  return (
    <div className="first-help">
      <h3 id="first-examples">{t("first.examples")}</h3>
      <ul aria-labelledby="first-examples" className="first-examples">
        {EXAMPLES.map((key) => <li key={key}><Button onClick={() => setDraft(t(key))}>{t(key)}</Button></li>)}
      </ul>
      <ol className="steps3">
        {STEPS.map(([title, text], index) => <li key={title}><b aria-hidden="true">{index + 1}</b><div><h3>{t(title)}</h3><p>{t(text)}</p></div></li>)}
      </ol>
    </div>
  );
}
