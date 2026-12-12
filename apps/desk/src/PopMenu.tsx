// A button that opens a small menu (the account menu, "+ New", Overview's
// Create): arrow keys move between items, Escape closes it and gives focus back.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";

/** The gap a menu keeps from the screen's edges. */
const EDGE = 8;

export function PopMenu({ label, button, className, align, children }: {
  label: string; button: ReactNode; className: string; align: "up" | "down"; children: (close: (refocus?: boolean) => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const close = useCallback((refocus = true) => { setOpen(false); if (refocus) trigger.current?.focus(); }, []);
  // Kept inside the screen (QA round 6, R6-06): a menu anchored to a button's right edge opened off the
  // left of a phone when the button sat at the left. Measured as drawn, then nudged back by what spills.
  useLayoutEffect(() => {
    if (!open) return undefined;
    const place = () => {
      const el = box.current;
      if (!el) return;
      el.style.translate = "";
      const r = el.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const dx = r.left < EDGE ? EDGE - r.left : r.right > vw - EDGE ? Math.max(EDGE - r.left, vw - EDGE - r.right) : 0;
      el.style.translate = dx ? `${Math.round(dx)}px 0` : "";
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);
  useEffect(() => {
    if (!open) return undefined;
    box.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const outside = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !trigger.current?.contains(t)) setOpen(false);
    };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);
  function keys(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") { e.stopPropagation(); close(); return; }
    if (e.key === "Tab") { setOpen(false); return; }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const items = [...(box.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
      : (at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  }
  return (
    <div className={`popmenu ${className}`}>
      <button ref={trigger} type="button" className="popmenu-button" aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>{button}</button>
      {open && <div ref={box} role="menu" aria-label={label} className={`popmenu-list ${align}`} onKeyDown={keys}>{children(close)}</div>}
    </div>
  );
}
