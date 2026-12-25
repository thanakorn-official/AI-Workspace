/** Small controls shared by pages: an on/off switch and an icon picker. */
import { useEffect, useId, useState } from "react";
import { t } from "../i18n";
import { ICON_KEYS, NamedIcon } from "./icons";

export function Switch({ checked, label, onChange }: { checked: boolean; label: string; onChange: (value: boolean) => void }) {
  return (
    <label className="switch">
      <input type="checkbox" role="switch" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span className="visually-hidden">{label}</span>
    </label>
  );
}

/** A button showing the chosen icon; it opens a grid of icons to pick from. */
export function IconPicker({ value, onChange, label = t("team.pickIcon") }: { value: string; onChange: (icon: string) => void; label?: string }) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  useEffect(() => {
    if (!open) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); setOpen(false); }
    };
    document.addEventListener("keydown", close, true);
    return () => document.removeEventListener("keydown", close, true);
  }, [open]);
  return (
    <div className="icon-picker">
      <button type="button" className="icon-pick-button" aria-expanded={open} aria-controls={panel} title={label} aria-label={label} onClick={() => setOpen(!open)}>
        <NamedIcon name={value} size={20} />
      </button>
      {open && (
        <div className="icon-grid" id={panel} role="group" aria-label={label}>
          {ICON_KEYS.map((key) => (
            <button key={key} type="button" aria-pressed={key === value} title={key} aria-label={key} onClick={() => { onChange(key); setOpen(false); }}>
              <NamedIcon name={key} size={18} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
