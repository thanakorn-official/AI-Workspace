/** What was changed and not saved is not lost without a word. */
import { useEffect } from "react";
import { t } from "../i18n";
import { answerLeave, setUnsaved, useStore } from "../state/store";
import { Confirm } from "./common";

/** While `dirty`, `leave()` asks before it goes: every way out of the page, and out of what is open on it, uses that. */
export function useUnsaved(dirty: boolean): void {
  useEffect(() => {
    setUnsaved(dirty);
    return () => setUnsaved(false);
  }, [dirty]);
}

export function LeaveDialog() {
  const asked = useStore((state) => state.leaving !== null);
  return asked ? <Confirm danger title={t("leave.title")} does={t("leave.do")} onConfirm={() => answerLeave(true)} onCancel={() => answerLeave(false)}>{t("leave.body")}</Confirm> : null;
}
