/** A text field with a dropdown of suggestions in the shared style. Any text is allowed; the list only helps. */
import { useEffect, useId, useRef, useState } from "react";
import { Burger, CheckMark } from "./Select";

export interface Suggestion {
  value: string;
  label: string;
}

interface Props {
  id: string;
  title: string;
  value: string;
  suggestions: readonly Suggestion[];
  maxLength: number;
  required?: boolean;
  onChange: (value: string) => void;
}

export function Suggest({ id, title, value, suggestions, maxLength, required = false, onChange }: Props) {
  const [open, setOpen] = useState(false);
  // The list narrows only while typing; opening it shows everything.
  const [typed, setTyped] = useState(false);
  const [active, setActive] = useState(-1);
  const box = useRef<HTMLDivElement>(null);
  const listId = useId();
  const words = value.trim().toLowerCase();
  const shown = typed && words !== "" ? suggestions.filter((item) => `${item.value} ${item.label}`.toLowerCase().includes(words)) : suggestions;

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  useEffect(() => {
    if (open && active >= 0) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [open, active, listId]);

  const show = () => { setTyped(false); setActive(-1); setOpen(true); };
  const pick = (item: Suggestion) => { onChange(item.value); setOpen(false); };

  return (
    <div
      ref={box}
      className="ui-select ui-suggest"
      data-open={(open && shown.length > 0) || undefined}
      onBlur={(event) => { if (!box.current?.contains(event.relatedTarget as Node | null)) setOpen(false); }}
    >
      <input
        id={id}
        role="combobox"
        aria-expanded={open && shown.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
        autoComplete="off"
        required={required}
        maxLength={maxLength}
        value={value}
        onChange={(event) => { onChange(event.target.value); setTyped(true); setActive(-1); setOpen(true); }}
        onKeyDown={(event) => {
          const item = shown[active];
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (!open) show();
            else if (shown.length > 0) setActive(event.key === "ArrowDown" ? (active + 1) % shown.length : (active <= 0 ? shown.length : active) - 1);
          } else if (event.key === "Enter" && open && item) {
            event.preventDefault();
            pick(item);
          } else if (event.key === "Escape" && open) {
            // Only the list closes, not the panel the field is in.
            event.stopPropagation();
            setOpen(false);
          }
        }}
      />
      <button type="button" className="ui-suggest-button" tabIndex={-1} aria-hidden="true" onClick={() => (open ? setOpen(false) : show())}><Burger /></button>
      <div id={listId} className="ui-select-options" role="listbox" aria-label={title}>
        <p className="ui-select-title" aria-hidden="true">{title}</p>
        {shown.map((item, index) => (
          <div key={item.value} id={`${listId}-${index}`} role="option" aria-selected={item.value === value} className="ui-select-option" data-selected={item.value === value || undefined} data-active={index === active || undefined} title={item.label} onClick={() => pick(item)}>
            <span className="ui-select-icon" aria-hidden="true">{item.value === value && <CheckMark />}</span>
            <span className="ui-select-option-label">{item.label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
