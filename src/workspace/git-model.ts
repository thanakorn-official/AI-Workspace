/** A line of a Git change: added, removed, text around it, or where in the file the next ones are. */
export interface ChangeLine { sign: "add" | "remove" | "place" | undefined; text: string; at?: number }

const PLACE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/;

/** The change without its head, which only says for Git what the page says already. What has no such places in it,
 *  such as a file that is not text, stays as it is. */
export function changeLines(change: string): ChangeLine[] {
  const lines = change.replace(/\n$/, "").split("\n");
  const first = lines.findIndex((line) => PLACE.test(line));
  return (first < 0 ? lines : lines.slice(first)).map((line) => {
    const place = PLACE.exec(line);
    if (place) return { sign: "place", text: place[2] ?? "", at: Number(place[1]) };
    return { sign: first < 0 ? undefined : line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : undefined, text: line };
  });
}
