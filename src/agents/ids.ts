/** Ids of agents and teams, made from their names. */

/** Lower case, a-z, 0-9 and dashes, as an id is written. Accents come off their letters; Thai and other letters drop out. */
export function slug(name: string): string {
  return name.toLowerCase().normalize("NFKD").replace(/\p{M}+/gu, "").replace(/[^a-z0-9]+/g, "-").slice(0, 60).replace(/^-+|-+$/g, "");
}

/** An id that nothing in `taken` has. A name without any letter of an id gets a made-up one. */
export function freeId(name: string, kind: "agent" | "team", taken: readonly string[]): string {
  const base = slug(name) || `${kind}-${Math.random().toString(36).slice(2, 8)}`;
  let id = base;
  for (let n = 2; taken.includes(id); n += 1) id = `${base}-${n}`;
  return id;
}
