// A dialog that holds the keyboard (QA round 4, M-12), like the phone menu
// drawer (QA round 3, L-11): on opening, focus moves into it; Tab and
// Shift+Tab go round its own controls instead of walking the page behind the
// overlay; Escape closes it; on closing, focus goes back to what opened it.

import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/** What can take focus inside the element, in order, leaving out anything hidden. */
function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);
}

export function useModal(ref: RefObject<HTMLElement | null>, onClose: () => void): void {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const root = ref.current;
    // The first field if there is one, else the first control (Close).
    const first = root && (root.querySelector<HTMLElement>("input:not([disabled]), select:not([disabled]), textarea:not([disabled])") ?? focusables(root)[0]);
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { close.current(); return; }
      if (e.key !== "Tab" || !ref.current) return;
      const items = focusables(ref.current);
      if (!items.length) { e.preventDefault(); return; }
      const at = items.indexOf(document.activeElement as HTMLElement);
      // From outside the dialog, or past either end, wrap round.
      if (e.shiftKey && at <= 0) { e.preventDefault(); items.at(-1)!.focus(); }
      else if (!e.shiftKey && (at === -1 || at === items.length - 1)) { e.preventDefault(); items[0]!.focus(); }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (opener && document.contains(opener)) opener.focus();
    };
  }, [ref]);
}
