// An account's control flag: the subledger the account belongs to (CLS-11).
//
// A line on a control account must name the open item it moves, and a line on
// any other account must name none. Both stores and the database check that
// against the flag as it stands when the line is written. So the flag can't
// change, in either direction or to another subledger, once the account has
// posted lines or open items (#119): switched off, a line with no item would
// post to what is really receivables or payables, and switched back on, the
// account would hold a line no open item explains.

import type { Account, CommandError } from "./model";

/** Whether an account change names a control flag other than the one the account has. A change that leaves it out, or restates it, doesn't. */
export function changesControlFlag(old: Pick<Account, "controlSubledger">, changes: object): boolean {
  if (!("controlSubledger" in changes)) return false;
  const next = (changes as { controlSubledger?: unknown }).controlSubledger ?? undefined;
  return next !== old.controlSubledger;
}

/** The command's refusal. */
export function controlFlagLocked(a: Pick<Account, "code">): CommandError {
  return {
    code: "CONTROL_FLAG_LOCKED", field: "controlSubledger",
    message: `Account ${a.code} has posted lines or open items, so the subledger it belongs to can't change`,
  };
}

/** What a store throws for a writer that skips the command, as the database's trigger does (migration 0071). */
export function controlFlagLockedError(a: Pick<Account, "code">): Error {
  return new Error(`CONTROL_FLAG_LOCKED: account ${a.code} has posted lines or open items; the subledger it belongs to can't change`);
}
