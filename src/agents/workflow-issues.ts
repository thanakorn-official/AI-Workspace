import type { WorkflowIssue } from "../bindings/WorkflowIssue";
import { t, type MessageKey } from "../i18n";

/** A problem Rust found in a workflow, in the window's language. */
export function issueText(issue: WorkflowIssue): string {
  const { kind, ...values } = issue;
  const key: MessageKey = `wfIssue.${kind}`;
  return t(key, values);
}
