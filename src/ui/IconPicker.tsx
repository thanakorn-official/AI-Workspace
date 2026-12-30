/** A button that wears the chosen icon and opens all of them to pick from. */
import { Popover } from "@noah/ui";
import { ICON_KEYS, NamedIcon } from "./icons";

export function IconPicker({ value, label, onChange }: { value: string; label: string; onChange: (icon: string) => void }) {
  return (
    <Popover name={label} bare face={<NamedIcon name={value} size={20} />}>
      {(close) => (
        <div className="icons">
          {ICON_KEYS.map((key) => (
            <button key={key} type="button" aria-pressed={key === value} title={key} aria-label={key} onClick={() => { close(); onChange(key); }}><NamedIcon name={key} size={19} /></button>
          ))}
        </div>
      )}
    </Popover>
  );
}
