/** A button that wears the chosen icon and opens all of them to pick from. */
import { Popover } from "@noah/ui";
import { LEAD_ICON, LeadIcon } from "./common";
import { ICON_KEYS, NamedIcon } from "./icons";

export function IconPicker({ value, label, lead, onChange }: {
  value: string; label: string;
  /** For the one that leads the agents, whose first icon is a picture. */
  lead?: boolean; onChange: (icon: string) => void;
}) {
  const picture = (name: string, size: number) => (lead && name === LEAD_ICON ? <LeadIcon of={name} size={size * 0.72} /> : <NamedIcon name={name} size={size} />);
  return (
    <Popover name={label} bare face={picture(value, 20)}>
      {(close) => (
        <div className="icons">
          {(lead ? [LEAD_ICON, ...ICON_KEYS.filter((key) => key !== LEAD_ICON)] : ICON_KEYS).map((key) => (
            <button key={key} type="button" aria-pressed={key === value} title={key} aria-label={key} onClick={() => { close(); onChange(key); }}>{picture(key, 19)}</button>
          ))}
        </div>
      )}
    </Popover>
  );
}
