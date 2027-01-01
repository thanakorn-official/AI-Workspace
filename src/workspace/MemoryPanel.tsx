/**
 * Project memory: notes the user keeps for the project. Agents set to use project memory get them
 * in every call of a run started after they are saved.
 */
import { Button } from "@noah/ui";
import { Save } from "@noah/ui/signs";
import { useEffect, useState } from "react";
import { api } from "../api";
import { t } from "../i18n";
import { attempt, notify, useStore } from "../state/store";

const LIMIT = 20_000;

export function MemoryPanel() {
  const project = useStore((state) => state.project);
  const [saved, setSaved] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setSaved(null);
    if (!project) return;
    let current = true;
    void attempt(() => api.projectMemory(project)).then((found) => {
      if (current && found !== undefined) {
        setSaved(found);
        setDraft(found);
      }
    });
    return () => {
      current = false;
    };
  }, [project]);

  if (!project || saved === null) return <p className="nothing" role="status">{t("common.loading")}</p>;

  const length = [...draft].length;
  const save = async () => {
    setSaving(true);
    const result = await attempt(() => api.saveProjectMemory(project, draft));
    setSaving(false);
    if (result !== undefined) {
      setSaved(result);
      setDraft(result);
      notify("info", t("memory.saved"));
    }
  };

  return (
    <form className="memory" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <label htmlFor="project-memory">{t("memory.label")}</label>
      <p id="project-memory-hint">{t("memory.hint")}</p>
      <textarea id="project-memory" value={draft} aria-describedby="project-memory-hint project-memory-count" placeholder={t("memory.placeholder")} onChange={(event) => setDraft(event.target.value)} />
      <footer>
        <span id="project-memory-count" data-over={length > LIMIT ? "" : undefined}>{t("memory.count", { count: length.toLocaleString(), limit: LIMIT.toLocaleString() })}</span>
        <Button type="submit" kind="primary" icon={Save} disabled={saving || draft === saved || length > LIMIT}>{saving ? t("common.saving") : t("common.save")}</Button>
      </footer>
    </form>
  );
}
