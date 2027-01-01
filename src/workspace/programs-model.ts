import type { StartApp } from "../bindings/StartApp";

/** The programs with these letters in their name, the ones chosen before first. Each keeps its place while it is ticked. */
export function appsToShow(apps: readonly StartApp[], query: string, chosen: readonly string[]): StartApp[] {
  const wanted = query.trim().toLowerCase();
  const fit = wanted ? apps.filter(({ name }) => name.toLowerCase().includes(wanted)) : apps;
  const first = new Set(chosen);
  return [...fit.filter(({ path }) => first.has(path)), ...fit.filter(({ path }) => !first.has(path))];
}
