// Whether the screen is phone-narrow (B4 slice 7: Bills takes the phone
// approval layout there, decision 43). Follows the window as it is resized.

import { useEffect, useState } from "react";

export const PHONE_WIDTH = 600;

export function useNarrow(max = PHONE_WIDTH): boolean {
  const query = `(max-width: ${max}px)`;
  const [narrow, setNarrow] = useState(() => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return undefined;
    const m = window.matchMedia(query);
    const on = () => setNarrow(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, [query]);
  return narrow;
}
