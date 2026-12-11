// Names are one line of text (QA round 4, M-7). A carriage return, line feed,
// tab or other control character in a customer's, supplier's or company's name
// has no place on screen or in an email, and in a CSV a bare carriage return
// starts a new row, where what follows can be read as a formula.

import { DeskAuthError } from "./auth";

// eslint-disable-next-line no-control-regex -- finding control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** The name as given, or a refusal if it holds a control character. Empty and missing pass through. */
export function oneLine<T extends string | null | undefined>(name: T, what: string): T {
  if (typeof name === "string" && CONTROL.test(name)) throw new DeskAuthError("BAD_INPUT", `The ${what} can't contain line breaks, tabs or other control characters.`);
  return name;
}
