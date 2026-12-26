/** Who made AI Workspace, under which licence, and whose work is in it. */
import { About } from "@noah/ui";
import licence from "../../LICENSE?raw";
import { language } from "../i18n";
import { useStore } from "../state/store";

// Long, so it is read only when it is asked for.
const notices = () => import("../../THIRD_PARTY_NOTICES.txt?raw").then((file) => file.default);

export function AboutSection() {
  const version = useStore((state) => state.overview?.version ?? "");
  return <About of="workspace" name="AI Workspace" version={version} language={language()} licence={licence} parts={notices} />;
}
