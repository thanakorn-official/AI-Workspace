/** What a project is called. */
import type { ProjectRow } from "../bindings/ProjectRow";

export function folderName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** The name the user gave it, else its folder's. */
export function projectName(projects: readonly ProjectRow[], path: string): string {
  return projects.find((project) => project.path === path)?.name || folderName(path);
}
