// Derived IDs, shared by the services and the tax helpers without import cycles.

import { sha256Hex } from "@flexy/ledger";

/** A stable UUID-shaped ID from a name (version 8, the custom variant). */
export function derivedUuid(name: string): string {
  const h = sha256Hex(name);
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
