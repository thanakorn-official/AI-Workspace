/** A request in two lines: people paste whole documents, and a heading full of # and ** says little. */

const plain = (line: string) =>
  line
    .replace(/^\s*(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+[.)]\s+)/, "")
    .replace(/(\*\*|__|`)(.+?)\1/g, "$2")
    .trim();

/** The first line with words, and the start of what follows it. */
export function runTitle(requirement: string): { title: string; more: string } {
  const lines = requirement.split(/\r?\n/).map(plain).filter((line) => /[\p{L}\p{N}]/u.test(line));
  const [title = requirement.trim(), ...rest] = lines;
  return { title, more: rest.join(" ").slice(0, 300) };
}
