// Free text (#99; LED-2, LED-12). Postgres can't keep NUL in text or jsonb,
// can't keep an unpaired UTF-16 surrogate in jsonb, and turns one into U+FFFD
// in text, so the text kept would differ from the text hashed. Nothing is
// ever cleaned up: the hash chain hashes exactly the text that is stored.
//
// Two rules, each the same whatever the store:
//   - What no store can keep (NUL, unpaired surrogates) is refused anywhere
//     in a posting (`storableTextErrors`). Stored text never holds it, so text
//     a service copies from a stored record (a reversal's lines, a party's
//     name, a filed return's reference) always passes.
//   - Where new text arrives (commands, documents, payments, tax returns),
//     more is refused by choice: other control characters (C0 but tab, line
//     feed and carriage return; DEL; C1) and Unicode noncharacters (U+FDD0 to
//     U+FDEF, and the last two code points of every plane). Free-text fields
//     also have a length cap each, by the field's name (TEXT_CAPS); any other
//     string may hold up to TEXT_MAX (`textErrors`).
// Either way the code is TEXT_INVALID, or TEXT_TOO_LONG past a cap.
//
// A field with a text rule of its own keeps that rule and its code: contacts
// and addresses (`checkPartyDetails`, `checkPostalAddress`), receipt references
// and mileage-rate reasons (`isStorableText`, #107), and a journal's source and
// a line's unit (SOURCE_INVALID, QUANTITY_INVALID, #108). Their callers name
// them, and the walk leaves them to their rules.

export type TextErrorCode = "TEXT_INVALID" | "TEXT_TOO_LONG";

export interface TextError {
  code: TextErrorCode;
  message: string;
  /** Where the string is in what was checked, such as "journals.0.lines.1.description". */
  field: string;
}

/** Postgres text and jsonb can't keep NUL; jsonb can't keep an unpaired surrogate, and text turns one into U+FFFD. */
// eslint-disable-next-line no-control-regex
const UNSTORABLE = /[\u0000\ud800-\udfff]/u;
const NONCHARACTERS = Array.from({ length: 17 }, (_, plane) =>
  `\\u{${(plane * 0x10000 + 0xfffe).toString(16)}}\\u{${(plane * 0x10000 + 0xffff).toString(16)}}`).join("");
/** What new text may not hold. With the u flag a surrogate pair is one code point, so the surrogate range matches only unpaired ones. */
const NOT_ALLOWED = new RegExp(`[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f\\ud800-\\udfff\\ufdd0-\\ufdef${NONCHARACTERS}]`, "u");

/**
 * The longest each free-text field may be, by the field's name wherever it
 * appears, in UTF-16 code units (JavaScript's string length). The elements of
 * a list take the list's cap.
 */
export const TEXT_CAPS: Readonly<Record<string, number>> = {
  // Request keys sit in a unique index.
  key: 200,
  // Codes and other short labels.
  code: 100, unit: 100, authority: 100, authorities: 100, roles: 100, module: 100, otherModules: 100, detailType: 100, taxId: 100,
  // Names and references.
  name: 200, reference: 200, source: 200,
  email: 254,
  // What a person writes: reasons (as a mileage rate's, #107), descriptions and memos.
  reason: 500,
  description: 4000, memo: 4000,
};

/** The most any other string may hold. */
export const TEXT_MAX = 10_000;

/** How deep a request may nest. Anything deeper is refused, not left unchecked. */
const MAX_DEPTH = 32;

const codePoint = (m: RegExpExecArray | null) => (m ? `U+${m[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}` : undefined);

/** The first character of `text` that no store can keep (NUL, an unpaired surrogate), as U+XXXX, or undefined. */
export function unstorableCharacter(text: string): string | undefined {
  return codePoint(UNSTORABLE.exec(text));
}

/** The first character of `text` that new text may not hold, as U+XXXX, or undefined: what no store can keep, other control characters and noncharacters. */
export function disallowedCharacter(text: string): string | undefined {
  return codePoint(NOT_ALLOWED.exec(text));
}

/** One string's problem under the rule for new text, if it has one: a character it may not hold, or more than `max` code units. */
export function textError(text: string, field: string, max: number | undefined): TextError | undefined {
  const bad = disallowedCharacter(text);
  if (bad) return characterError(text, bad, field);
  if (max !== undefined && text.length > max) {
    return { code: "TEXT_TOO_LONG", field, message: `The text is ${text.length} characters long; the most it can be is ${max}` };
  }
  return undefined;
}

function characterError(text: string, bad: string, field: string): TextError {
  return unstorableCharacter(text)
    ? { code: "TEXT_INVALID", field, message: `The text holds a character no store can keep (${bad}): a NUL or an unpaired surrogate` }
    : { code: "TEXT_INVALID", field, message: `The text holds a character that isn't allowed (${bad}): control characters other than tab and line breaks, and noncharacters, are refused` };
}

const NONE: ReadonlySet<string> = new Set();

/**
 * New text, checked: every string in `value`, the keys of its objects
 * included, for the characters new text may not hold, and against the cap of
 * its field's name (TEXT_CAPS) or TEXT_MAX. `field` names `value` itself when
 * it is a single field, such as "key". Fields named in `own` have rules of
 * their own, and are left to them. Nothing is changed: a problem is reported,
 * never fixed.
 */
export function textErrors(value: unknown, field = "", own: ReadonlySet<string> = NONE): TextError[] {
  const nameOf = (path: string) => path.split(".").filter((p) => !/^\d+$/.test(p)).at(-1) ?? "";
  return walk(value, field, (k) => own.has(k), (text, path) => textError(text, path, TEXT_CAPS[nameOf(path)] ?? TEXT_MAX));
}

/**
 * Any text, checked for what no store can keep, and nothing else: no caps,
 * and no character a store keeps is refused. Text copied from a stored record
 * always passes, so a reversal, a void or a remittance of an old record never
 * fails here. Paths `skip` names have rules of their own.
 */
export function storableTextErrors(value: unknown, skip: (path: string) => boolean = () => false): TextError[] {
  return walk(value, "", () => false, (text, path) => {
    if (skip(path)) return undefined;
    const bad = unstorableCharacter(text);
    return bad ? characterError(text, bad, path) : undefined;
  });
}

function walk(value: unknown, field: string, ownKey: (key: string) => boolean, check: (text: string, path: string) => TextError | undefined): TextError[] {
  const out: TextError[] = [];
  const visit = (x: unknown, path: string, depth: number): void => {
    if (typeof x === "string") {
      const e = check(x, path);
      if (e) out.push(e);
      return;
    }
    if (x === null || typeof x !== "object") return;
    if (depth >= MAX_DEPTH) {
      out.push({ code: "TEXT_INVALID", field: path, message: `This part is nested more than ${MAX_DEPTH} levels deep, too deep for its text to be checked` });
      return;
    }
    const entries: [string, unknown][] = Array.isArray(x) ? x.map((v, i) => [String(i), v]) : Object.entries(x);
    for (const [k, v] of entries) {
      const next = path ? `${path}.${k}` : k;
      if (!Array.isArray(x)) {
        if (ownKey(k)) continue;
        const bad = check(k, next);
        if (bad) out.push({ ...bad, message: `A field name: ${bad.message}` });
      }
      visit(v, next, depth + 1);
    }
  };
  visit(value, field, 0);
  return out;
}

/**
 * Whether text can be kept as given in both stores: not blank, at most `max`
 * UTF-16 code units, on one line, with no control characters and no unpaired
 * surrogates, which Postgres text and JSON can't hold, and none of what new
 * text may not hold (noncharacters), so a posting never refuses what a save
 * took.
 */
export function isStorableText(text: unknown, max: number): text is string {
  if (typeof text !== "string" || text.length > max || text.trim() === "" || disallowedCharacter(text)) return false;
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
