import { describe, expect, it } from "vitest";
import { appsToShow } from "./programs-model";

const apps = ["Blender", "Edge", "Notepad"].map((name) => ({ name, path: name.toLowerCase() }));
const names = (query: string, chosen: string[]) => appsToShow(apps, query, chosen).map(({ name }) => name);

describe("appsToShow", () => {
  it("puts the ones chosen before first", () => expect(names("", ["notepad"])).toEqual(["Notepad", "Blender", "Edge"]));
  it("finds by any letters of the name", () => expect(names(" ED ", [])).toEqual(["Edge"]));
  it("says nothing fits", () => expect(names("zzz", ["edge"])).toEqual([]));
});
