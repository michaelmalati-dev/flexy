// Free text that both stores keep exactly as given (#99).

/**
 * Whether text can be kept as given in both stores: not blank, at most `max`
 * UTF-16 code units, on one line, with no control characters and no unpaired
 * surrogates, which Postgres text and JSON can't hold.
 */
export function isStorableText(text: unknown, max: number): text is string {
  if (typeof text !== "string" || text.length > max || text.trim() === "") return false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || (c >= 0xdc00 && c <= 0xdfff)) return false;
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    }
  }
  return true;
}
