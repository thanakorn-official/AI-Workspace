/**
 * Turns what a CLI printed during a call into text a person can read. CLIs stream their final answer
 * as JSON (often half-written while it arrives); this keeps the agent's own words, and from the
 * answer shows only what matters: the summary or reply, the plan's goal and task titles, a review's
 * verdict and findings.
 */

interface Container {
  kind: "object" | "array";
  /** The key this container sits under, or for an array item, the array's key. */
  key: string | null;
  expectKey: boolean;
  currentKey: string | null;
}

/** How a string value is shown, by its key and the list it sits in; `null` hides it. */
function shown(key: string | null, list: string | null, value: string): string | null {
  if (value.trim() === "") return null;
  if (list === null && (key === "summary" || key === "reply" || key === "goal")) return value;
  if (list === null && key === "verdict") return value;
  if (list === "tasks" && key === "title") return `• ${value}`;
  if (list === "findings" && key === "description") return `• ${value}`;
  return null;
}

function startsAnswer(text: string, at: number): boolean {
  const rest = text.slice(at + 1).trimStart();
  return rest === "" || rest.startsWith('"');
}

export function readableLive(raw: string): string {
  const lines: string[] = [];
  let words = "";
  const flushWords = () => {
    const trimmed = words.trim();
    if (trimmed) lines.push(trimmed);
    words = "";
  };
  const stack: Container[] = [];
  const listOf = () => {
    for (let index = stack.length - 1; index >= 0; index--) {
      const container = stack[index];
      if (container?.kind === "array") return container.key;
    }
    return null;
  };

  let index = 0;
  while (index < raw.length) {
    const char = raw.charAt(index);
    if (stack.length === 0) {
      if (char === "{" && startsAnswer(raw, index)) {
        flushWords();
        stack.push({ kind: "object", key: null, expectKey: true, currentKey: null });
      } else {
        words += char;
      }
      index++;
      continue;
    }

    const top = stack[stack.length - 1];
    if (!top) break;
    if (char === '"') {
      // Read the string, which may stop half-way at the end of what has arrived.
      let value = "";
      let cursor = index + 1;
      let closed = false;
      while (cursor < raw.length) {
        const next = raw.charAt(cursor);
        if (next === '"') {
          closed = true;
          cursor++;
          break;
        }
        if (next === "\\") {
          const escaped = raw.charAt(cursor + 1);
          if (escaped === "") break;
          if (escaped === "n") value += "\n";
          else if (escaped === "t") value += "\t";
          else if (escaped === "u") {
            const code = raw.slice(cursor + 2, cursor + 6);
            if (code.length < 4) break;
            value += String.fromCharCode(Number.parseInt(code, 16));
            cursor += 4;
          } else if (escaped !== "r") value += escaped;
          cursor += 2;
          continue;
        }
        value += next;
        cursor++;
      }
      if (top.kind === "object" && top.expectKey) {
        top.currentKey = value;
        top.expectKey = false;
      } else {
        const key = top.kind === "object" ? top.currentKey : null;
        const line = shown(key, listOf(), value);
        if (line !== null) lines.push(line);
      }
      index = closed ? cursor : raw.length;
      continue;
    }
    if (char === "{" || char === "[") {
      const key = top.kind === "object" ? top.currentKey : top.key;
      stack.push(char === "{" ? { kind: "object", key, expectKey: true, currentKey: null } : { kind: "array", key, expectKey: false, currentKey: null });
    } else if (char === "}" || char === "]") {
      stack.pop();
    } else if (char === "," && top.kind === "object") {
      top.expectKey = true;
      top.currentKey = null;
    }
    index++;
  }
  flushWords();
  return lines.join("\n");
}
