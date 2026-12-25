/**
 * Every visible string goes through t(). The Thai table must have exactly the English keys; the type
 * check fails when one is missing, so nothing can ship untranslated.
 */
import { en, type MessageKey } from "./en";
import { th } from "./th";

export type { MessageKey };
export type Language = "en" | "th";
type Dictionary = Record<MessageKey, string>;

const dictionaries: Record<Language, Dictionary> = { en, th };

const saved = typeof localStorage === "undefined" ? null : localStorage.getItem("noah.language");
let current: Language = saved === "th" ? "th" : "en";

export function language(): Language {
  return current;
}

export function setLanguage(next: Language): void {
  current = next;
  localStorage.setItem("noah.language", next);
  document.documentElement.lang = next;
}

export function t(key: MessageKey, values: Record<string, string | number> = {}): string {
  return dictionaries[current][key].replace(/\{(\w+)\}/g, (match, name: string) => (name in values ? String(values[name]) : match));
}

/** A status from Rust (or from NOAH 1) in words; an unknown one is shown as it is. */
export function statusLabel(status: string): string {
  const key = `status.${status}`;
  return key in en ? t(key as MessageKey) : status.replace(/_/g, " ");
}

export const messageKeys = Object.keys(en) as MessageKey[];
export const dictionariesForTest = dictionaries;
