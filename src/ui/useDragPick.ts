/**
 * Picking several items at once: drag a box over them, or Ctrl/Shift + click one. While something is
 * picked, a plain click on any item, or on empty space, lets go of all. Ctrl+A picks all, Esc clears. Items carry `attr` (for example `data-agent="id"`) inside the zone element.
 */
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function useDragPick(ids: string[], attr: string) {
  const zone = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [box, setBox] = useState<Box | null>(null);
  const dragged = useRef(false);

  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest("input, textarea, select, dialog")) return;
      if (event.key === "Escape") setPicked(new Set());
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
        event.preventDefault();
        setPicked(new Set(ids));
      }
    };
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  }, [ids]);

  // Items that are gone (deleted, filtered out of the data) do not stay picked.
  useEffect(() => {
    setPicked((current) => {
      const kept = [...current].filter((id) => ids.includes(id));
      return kept.length === current.size ? current : new Set(kept);
    });
  }, [ids]);

  const startDrag = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest(".switch, input, select, textarea, .ui-select, .project-actions")) return;
    const scroller = zone.current?.closest<HTMLElement>(".page-main, .home") ?? null;
    // The box is fixed to the content, not to the window: the start point moves with the scrolling,
    // so scrolling down grows the box and what it already holds stays picked.
    const origin = { x: event.clientX, y: event.clientY, scroll: scroller?.scrollTop ?? 0 };
    window.getSelection()?.removeAllRanges();
    const keep = event.ctrlKey || event.metaKey || event.shiftKey ? new Set(picked) : new Set<string>();
    const pointer = { x: event.clientX, y: event.clientY };
    let moved = false;
    let frame = 0;

    const update = () => {
      if (!moved) return;
      const startY = origin.y - ((scroller?.scrollTop ?? 0) - origin.scroll);
      const left = Math.min(origin.x, pointer.x);
      const right = Math.max(origin.x, pointer.x);
      const top = Math.min(startY, pointer.y);
      const bottom = Math.max(startY, pointer.y);
      const view = scroller?.getBoundingClientRect();
      // Drawn only where the list is visible; counted over the whole box.
      const shownTop = Math.max(top, view?.top ?? top);
      const shownBottom = Math.min(bottom, view?.bottom ?? bottom);
      setBox({ left, top: shownTop, width: right - left, height: Math.max(0, shownBottom - shownTop) });
      const next = new Set(keep);
      zone.current?.querySelectorAll<HTMLElement>(`[${attr}]`).forEach((item) => {
        const rect = item.getBoundingClientRect();
        const id = item.getAttribute(attr);
        if (id && rect.left < right && rect.right > left && rect.top < bottom && rect.bottom > top) next.add(id);
      });
      setPicked(next);
    };

    // Near the top or bottom edge the list keeps scrolling while the pointer rests there.
    const autoScroll = () => {
      if (scroller && moved) {
        const edge = scroller.getBoundingClientRect();
        const before = scroller.scrollTop;
        if (pointer.y > edge.bottom - 40) scroller.scrollTop += 14;
        else if (pointer.y < edge.top + 40) scroller.scrollTop -= 14;
        if (scroller.scrollTop !== before) update();
      }
      frame = window.requestAnimationFrame(autoScroll);
    };

    const move = (at: PointerEvent) => {
      pointer.x = at.clientX;
      pointer.y = at.clientY;
      if (!moved && Math.hypot(at.clientX - origin.x, at.clientY - origin.y) < 6) return;
      moved = true;
      dragged.current = true;
      update();
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      scroller?.removeEventListener("scroll", update);
      window.cancelAnimationFrame(frame);
      setBox(null);
      if (moved) window.setTimeout(() => { dragged.current = false; }, 0);
      // A click on empty space, not on an item, lets go of everything that was picked.
      else if (!(event.target as HTMLElement).closest(`[${attr}]`) && keep.size === 0) setPicked(new Set());
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    scroller?.addEventListener("scroll", update);
    frame = window.requestAnimationFrame(autoScroll);
  };

  // A press that starts a drag must not start selecting text.
  const keepTextUnselected = (event: ReactMouseEvent) => {
    if (event.button === 0 && event.target instanceof Element && !event.target.closest(".switch, input, select, textarea")) event.preventDefault();
  };

  /**
   * For an item's click: true when the click was only about picking. Ctrl/Shift + click picks or lets
   * go of that one; with something picked, a plain click lets go of everything and opens nothing.
   */
  const handledClick = (id: string, event: ReactMouseEvent): boolean => {
    if (dragged.current) return true;
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      setPicked((current) => {
        const next = new Set(current);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
      return true;
    }
    if (picked.size > 0) {
      setPicked(new Set());
      return true;
    }
    return false;
  };

  return { zone, picked, setPicked, box, dragged, startDrag, keepTextUnselected, handledClick };
}
