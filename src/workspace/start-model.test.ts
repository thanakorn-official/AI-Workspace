import { describe, expect, it } from "vitest";
import { startSteps } from "./start-model";

describe("the first steps", () => {
  it("lead from an account to a folder to a task", () => {
    expect(startSteps(0, 0, 0)).toEqual(["now", "later", "later"]);
    expect(startSteps(1, 0, 0)).toEqual(["done", "now", "later"]);
    expect(startSteps(1, 2, 0)).toEqual(["done", "done", "now"]);
    expect(startSteps(1, 2, 3)).toEqual(["done", "done", "done"]);
  });

  it("send back to the account when it is the one missing", () => {
    expect(startSteps(0, 1, 0)).toEqual(["now", "done", "later"]);
  });

  it("ask for a folder again when the last one was taken off the list", () => {
    expect(startSteps(1, 0, 6)).toEqual(["done", "now", "later"]);
  });

  it("do not point at the account before it is known", () => {
    expect(startSteps(null, 0, 0)).toEqual(["later", "now", "later"]);
  });
});
