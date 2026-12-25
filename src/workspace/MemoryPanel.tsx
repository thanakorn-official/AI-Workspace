/**
 * Project memory: notes the user keeps for the project. Agents set to use project memory get them
 * in every call of a run started after they are saved.
 */
import { Save } from "lucide-react";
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

  if (!project) return <p className="hint panel-empty">{t("memory.noProject")}</p>;
  if (saved === null) return <p className="hint panel-empty">{t("common.loading")}</p>;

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
      <p className="hint" id="project-memory-hint">{t("memory.hint")}</p>
      <textarea
        id="project-memory"
        value={draft}
        rows={14}
        aria-describedby="project-memory-hint project-memory-count"
        placeholder={t("memory.placeholder")}
        onChange={(event) => setDraft(event.target.value)}
      />
      <div className="form-actions">
        <span id="project-memory-count" className="hint" data-over={length > LIMIT || undefined}>
          {t("memory.count", { count: length.toLocaleString(), limit: LIMIT.toLocaleString() })}
        </span>
        <button type="submit" className="button-primary" disabled={saving || draft === saved || length > LIMIT}>
          <Save size={15} aria-hidden="true" />
          {saving ? t("common.saving") : t("common.save")}
        </button>
      </div>
    </form>
  );
}
