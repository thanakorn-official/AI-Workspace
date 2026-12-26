/** What a line of a Git change is: added, removed, a place in the file, or text around it. */
export function lineSign(line: string): "add" | "remove" | "place" | undefined {
  if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@") || line.startsWith("diff ") || line.startsWith("index ")) return "place";
  if (line.startsWith("+")) return "add";
  return line.startsWith("-") ? "remove" : undefined;
}
