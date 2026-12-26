/** Which of the first three steps is done and which comes next. */
export type StepState = "done" | "now" | "later";

/** `accounts` is null while it is being looked up: then nobody is sent to step 1 for nothing. */
export function startSteps(accounts: number | null, projects: number, runs: number): [StepState, StepState, StepState] {
  const done = [accounts !== null && accounts > 0, projects > 0, runs > 0];
  const now = done.findIndex((step, index) => !step && !(index === 0 && accounts === null));
  const state = (index: number): StepState => (done[index] ? "done" : index === now ? "now" : "later");
  return [state(0), state(1), state(2)];
}
