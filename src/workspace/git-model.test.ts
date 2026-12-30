import { describe, expect, it } from "vitest";
import { changeLines } from "./git-model";

describe("a change as Git tells it", () => {
  it("begins at the first place that changed, and says on which line that is", () => {
    const change = [
      "diff --git a/index.html b/index.html", "index 1f2e3d4..5a6b7c8 100644", "--- a/index.html", "+++ b/index.html",
      "@@ -8,3 +8,4 @@ <body>", " <main>", "-  <p>Closed</p>", "+  <p>Open</p>", "+  <p>From 7:00</p>", "",
    ].join("\n");
    expect(changeLines(change)).toEqual([
      { sign: "place", text: "<body>", at: 8 },
      { sign: undefined, text: " <main>" },
      { sign: "remove", text: "-  <p>Closed</p>" },
      { sign: "add", text: "+  <p>Open</p>" },
      { sign: "add", text: "+  <p>From 7:00</p>" },
    ]);
  });

  it("knows a place of one line, and one with nothing written behind it", () => {
    expect(changeLines("@@ -0,0 +1 @@\n+one")).toEqual([{ sign: "place", text: "", at: 1 }, { sign: "add", text: "+one" }]);
  });

  it("leaves what has no places as it is, also when a line begins with a sign", () => {
    expect(changeLines("Binary files a/logo.png and b/logo.png differ\n")).toEqual([{ sign: undefined, text: "Binary files a/logo.png and b/logo.png differ" }]);
    expect(changeLines("- not a change")).toEqual([{ sign: undefined, text: "- not a change" }]);
  });
});
