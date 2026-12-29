import { describe, expect, it } from "vitest";
import { find, type Findable } from "./finder-model";

const item = (kind: Findable["kind"], title: string, hint = ""): Findable => ({ id: `${kind}:${title}`, kind, title, hint });
const items = [item("page", "งาน"), item("page", "ไฟล์และ Git"), item("task", "Style the menu", "Designer"), item("task", "Menu page", "Writer"), item("project", "shop", "C:/work/menu")];

describe("finder", () => {
  it("shows something before a word is typed", () => {
    expect(find(items, " ")).toHaveLength(5);
  });

  it("keeps kinds together and puts names that start with the word first", () => {
    expect(find(items, "MENU").map((found) => found.title)).toEqual(["Menu page", "Style the menu", "shop"]);
    expect(find(items, "menu writer").map((found) => found.title)).toEqual(["Menu page"]);
    expect(find(items, "git").map((found) => found.title)).toEqual(["ไฟล์และ Git"]);
    expect(find(items, "zzz")).toEqual([]);
  });

  it("shows at most eight of a kind", () => {
    expect(find(Array.from({ length: 20 }, (_, index) => item("run", `run ${index}`)), "run")).toHaveLength(8);
  });
});
