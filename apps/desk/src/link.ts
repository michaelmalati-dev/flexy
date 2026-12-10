// Email links (QA round 2, Low): each email opens the screen, and the ticket
// or update, it is about, as /?go=<screen>&id=<uuid>. Only a screen this login
// has, and only a well-formed id, is taken from the address.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The screen (and item) an email's link asks for, when this login has that screen. */
export function readLink(visible: ReadonlySet<string>, search = typeof window === "undefined" ? "" : window.location.search): { page: string; id: string | null } | null {
  const q = new URLSearchParams(search);
  const go = q.get("go");
  if (!go) return null;
  if (!visible.has(go)) return null;
  const id = q.get("id");
  return { page: go, id: id && UUID.test(id) ? id.toLowerCase() : null };
}
