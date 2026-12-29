/** A button with a small panel under it; a click elsewhere, Escape or a choice closes it. */
import { useEffect, useRef, useState, type ReactNode } from "react";

interface PopoverProps {
  id?: string;
  className?: string;
  /** What the button is called when its face is only an icon. */
  label: string;
  face: ReactNode;
  /** Which edge of the button the panel lines up with. */
  side?: "left" | "right";
  children: (close: () => void) => ReactNode;
}

export function Popover({ id, className = "icon-button", label, face, side = "right", children }: PopoverProps) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  return (
    <div className="popover" ref={box}>
      <button ref={button} type="button" id={id} className={className} aria-expanded={open} aria-label={label} title={label} onClick={() => setOpen(!open)}>{face}</button>
      {open && <div className="popover-panel" data-side={side}>{children(() => setOpen(false))}</div>}
    </div>
  );
}
