/*
 * From Uiverse.io by 3bdel3ziz-T - https://uiverse.io/3bdel3ziz-T/gentle-vampirebat-46
 * MIT License, Copyright (c) 3bdel3ziz-T (3bdel3zizT)
 *
 * NOAH's dropdown began as that one, adapted to React. Its look now follows a popup menu the product
 * owner supplied (a snippet that names mockapi.io as its inspiration): a round button whose three
 * lines turn into a cross, and a menu that grows into place with a small title, a mark in front of
 * each entry and lines between groups. The list opens on hover. The chosen entry stays in the list,
 * marked, and clicking it again can take it off. A native <select> stays underneath, out of sight, so the keyboard, screen readers,
 * labels (htmlFor) and the end-to-end tests keep working; choosing from the list changes it and
 * sends the usual change event, so callers keep their ordinary onChange.
 */
import {
  Children,
  Fragment,
  isValidElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type SelectHTMLAttributes,
} from "react";
import type { ProviderId } from "../bindings/ProviderId";
import { ProviderIcon } from "./common";

const PROVIDERS: readonly string[] = ["claude_code", "codex_cli", "antigravity"] satisfies ProviderId[];
/** First entries that stand for "no choice made"; a line sets them apart from the real choices. */
const DEFAULTS: readonly string[] = ["", "auto", "keep"];

interface Choice {
  value: string;
  label: string;
  disabled: boolean;
}

function textOf(node: ReactNode): string {
  return Children.toArray(node)
    .map((part) => (typeof part === "string" || typeof part === "number" ? String(part) : ""))
    .join("");
}

function readChoices(children: ReactNode): Choice[] {
  const found: Choice[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    const element = child as ReactElement<{ value?: string | number; children?: ReactNode; disabled?: boolean }>;
    if (element.type === Fragment) {
      found.push(...readChoices(element.props.children));
    } else if (element.type === "option") {
      const label = textOf(element.props.children);
      found.push({ value: String(element.props.value ?? label), label, disabled: element.props.disabled === true });
    }
  });
  return found;
}

/** The button of every dropdown: three lines that turn into a cross while the list is open. */
export function Burger() {
  return <span className="burger" aria-hidden="true"><span /><span /><span /></span>;
}

export function CheckMark() {
  return <svg className="ui-select-check" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3.2L13 4.8" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

/** What the field is called on the page, for the title of its list. */
function nameOf(element: HTMLSelectElement): string {
  const own = element.getAttribute("aria-label");
  if (own) return own;
  const label = element.labels?.[0]?.cloneNode(true) as HTMLElement | undefined;
  label?.querySelectorAll(".ui-select, svg, .hint").forEach((part) => part.remove());
  return label?.textContent?.trim() ?? "";
}

const setNativeValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;

interface Props extends SelectHTMLAttributes<HTMLSelectElement> {
  /** Clicking the chosen entry again takes the choice off: the first entry (the default) is chosen. For filters. */
  resettable?: boolean;
}

export function Select({ className = "", children, value, disabled = false, resettable = false, ...rest }: Props) {
  const native = useRef<HTMLSelectElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const [end, setEnd] = useState(false);
  const [title, setTitle] = useState("");
  // As wide as it was when it opened, until it closes: a longer choice could wrap the row it is in, and
  // the list would jump away from the pointer and close.
  const [width, setWidth] = useState<number>();
  // A click on the trigger closes the list; it does not open again until the pointer has left.
  const closedByClick = useRef(false);
  const choices = readChoices(children);
  const current = String(value ?? "");
  const shown = choices.find((choice) => choice.value === current) ?? choices[0];

  // Near the bottom of the window the list opens upwards, so it is never cut off.
  useLayoutEffect(() => {
    if (!open || !wrap.current) {
      setWidth(undefined);
      return;
    }
    setWidth(wrap.current.getBoundingClientRect().width);
    if (native.current) setTitle(nameOf(native.current));
    const box = wrap.current.getBoundingClientRect();
    const below = window.innerHeight - box.bottom;
    setUp(below < 260 && box.top > below);
  }, [open]);

  // Near the right edge the list lines up with the trigger's right side, so it never widens the page.
  useLayoutEffect(() => {
    const place = () => {
      if (!wrap.current) return;
      setEnd(wrap.current.getBoundingClientRect().left + 360 > window.innerWidth - 8);
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  // The list stays open after a choice, so several can be made in a row; it closes when the pointer
  // leaves, on a click outside, or on Escape.
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closedByClick.current = true;
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  const choose = (picked: string) => {
    const element = native.current;
    // The chosen entry again: with `resettable`, it is taken off and the default comes back.
    const next = picked === current && resettable ? (choices[0]?.value ?? picked) : picked;
    if (!element || next === current) return;
    setNativeValue?.call(element, next);
    element.dispatchEvent(new Event("change", { bubbles: true }));
  };

  return (
    <div
      ref={wrap}
      className="ui-select"
      style={width === undefined ? undefined : { width, flex: "none" }}
      data-open={open || undefined}
      data-up={up || undefined}
      data-end={end || undefined}
      data-disabled={disabled || undefined}
      onMouseEnter={() => !disabled && !closedByClick.current && setOpen(true)}
      onMouseMove={() => !disabled && !closedByClick.current && !open && setOpen(true)}
      onMouseLeave={() => {
        closedByClick.current = false;
        setOpen(false);
      }}
    >
      <select ref={native} {...rest} className={`ui-select-native ${className}`} value={value} disabled={disabled}>
        {children}
      </select>
      <div
        className="ui-select-trigger"
        aria-hidden="true"
        onClick={(event) => {
          event.preventDefault();
          if (disabled) return;
          closedByClick.current = open;
          setOpen(!open);
        }}
      >
        <span className="ui-select-label">{shown?.label ?? ""}</span>
        <Burger />
      </div>
      <div className="ui-select-options" aria-hidden="true">
        {title !== "" && <p className="ui-select-title">{title}</p>}
        {choices.map((choice, index) => (
          <div
            key={choice.value}
            data-apart={(index === 0 && choices.length > 1 && (resettable || DEFAULTS.includes(choice.value))) || undefined}
            className="ui-select-option"
            title={choice.label}
            data-selected={choice.value === current || undefined}
            data-resettable={(resettable && choice.value === current && index > 0) || undefined}
            data-disabled={choice.disabled || undefined}
            onClick={(event) => {
              // Inside a <label>, a click would also go to the hidden <select> and focus it.
              event.preventDefault();
              if (!choice.disabled) choose(choice.value);
            }}
          >
            <span className="ui-select-icon">
              {choice.value === current ? <CheckMark /> : PROVIDERS.includes(choice.value) ? <ProviderIcon provider={choice.value as ProviderId} size={14} /> : null}
            </span>
            <span className="ui-select-option-label">{choice.label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
