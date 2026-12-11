// The canvas's icon set (B4 slice 0): 24 x 24 stroke drawings, 1.8 wide, in
// the text colour. Every icon is decoration beside a word, so it is hidden from
// screen readers; a button that shows only an icon must carry its own label.

import type { ReactNode } from "react";

const P = (d: string) => <path d={d} />;

export const ICONS = {
  overview: P("M3 11l9-8 9 8M5 10v10h14V10"),
  check: P("M5 12l4 4 10-10"),
  board: <><rect x="3" y="3" width="5" height="18" rx="1.5" /><rect x="10" y="3" width="5" height="12" rx="1.5" /><rect x="17" y="3" width="4" height="8" rx="1.5" /></>,
  list: P("M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"),
  map: P("M9 4L3 6v14l6-2 6 2 6-2V4l-6 2zM9 4v14M15 6v14"),
  bulb: P("M9 18h6M10 21h4M12 3a6 6 0 0 0-4 10.5c.7.7 1 1.5 1 2.5h6c0-1 .3-1.8 1-2.5A6 6 0 0 0 12 3z"),
  people: P("M16 20v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1M9.5 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7M21 20v-1a4 4 0 0 0-3-3.9M16 4.1a3.5 3.5 0 0 1 0 6.8"),
  ticket: P("M3 9a2 2 0 0 0 0 6v3h18v-3a2 2 0 0 1 0-6V6H3zM13 6v12"),
  chart: P("M4 20V4M4 20h16M8 16v-5M12 16V8M16 16v-3"),
  shield: P("M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"),
  globe: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18" /></>,
  folder: P("M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"),
  calendar: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M16 3v4M8 3v4M3 10h18" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  doc: P("M6 3h9l3 3v15H6zM9 11h6M9 15h6"),
  book: P("M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11"),
  invoice: P("M7 3h8l4 4v14H7zM14 3v5h5M10 13h6M10 17h6"),
  receipt: P("M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6"),
  table: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 10h18M3 15h18M10 4v16" /></>,
  mail: <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 7l9 6 9-6" /></>,
  plus: P("M12 5v14M5 12h14"),
  chevronDown: P("M6 9l6 6 6-6"),
  chevronRight: P("M9 6l6 6-6 6"),
  download: P("M12 4v11M7 10l5 5 5-5M5 20h14"),
  sparkle: P("M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z"),
  lock: <><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></>,
  key: <><circle cx="8" cy="15" r="4" /><path d="M11 12l9-9M17 6l3 3" /></>,
  signOut: P("M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"),
  menu: P("M4 6h16M4 12h16M4 18h16"),
  close: P("M6 6l12 12M18 6L6 18"),
  undo: P("M9 14L4 9l5-5M4 9h11a5 5 0 0 1 0 10h-3"),
  alert: P("M12 4L2.5 20h19zM12 10v4.5M12 17.5h.01"),
  // B4 slice 3: Help tickets' Views button and the priority arrows.
  filter: P("M4 5h16l-6 7v6l-4 2v-8z"),
  arrowUp: P("M12 19V5M6 11l6-6 6 6"),
  arrowDown: P("M12 5v14M6 13l6 6 6-6"),
} as const satisfies Record<string, ReactNode>;

export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 18, color }: { name: IconName; size?: number; color?: string }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color ?? "currentColor"} strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {ICONS[name]}
    </svg>
  );
}

/** Logo 7: the indigo triangle, point down, on a pale indigo tile. */
export function LogoMark({ size = 32 }: { size?: number }) {
  const w = Math.round(size * 0.56);
  return (
    <span className="logo-mark" style={{ width: size, height: size }} aria-hidden="true">
      <svg width={w} height={Math.round(w * 21 / 26)} viewBox="0 0 26 21"><path d="M0 0h26L13 21z" fill="#4F46E5" /></svg>
    </span>
  );
}
