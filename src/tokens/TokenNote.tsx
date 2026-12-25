/** How many tokens an answer or a task used, in a few words. */
import type { TokenUse } from "../bindings/TokenUse";
import { language, t } from "../i18n";
import { used } from "./tokens-model";

export function short(count: number): string {
  return new Intl.NumberFormat(language() === "th" ? "th-TH" : "en-GB", { notation: count < 10_000 ? "standard" : "compact", maximumFractionDigits: 1 }).format(count);
}

export function TokenNote({ use }: { use: TokenUse }) {
  const title = t("tokens.noteTitle", { input: short(use.input + use.cacheWrite), output: short(use.output), cache: short(use.cacheRead) });
  return <span className="hint" title={title}>{t("tokens.note", { count: short(used(use)) })}</span>;
}
