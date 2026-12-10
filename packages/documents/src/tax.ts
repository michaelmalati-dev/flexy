// Tax on documents (LED-15, LED-16; documents design, "Tax on documents";
// engine design, "Tax on every line"). Tax is worked out per document and
// component, then spread to the lines, so the document shows exactly the tax
// the journal posts. Each component makes a tax entry in the same commit.
//
//   Sales, taxable       base lines, one tax line per component, control = base + tax
//   Purchase, taxable    the recoverable share to the tax account; the rest joins
//                        the cost of the lines; control = base + tax
//   Self-assessed        the buyer owes it: output to the tax account, input
//                        recovered or added to cost; control = base only
//   Zero-rated, exempt   base lines, and an entry with no tax that still reports
//   Out of scope         base lines, no entry
//   To an exempt party   a component whose authority the party is exempt from on the
//                        tax date charges nothing; its entry names the exemption and
//                        reports the base to that authority as exempt (DOC-22)

import {
  convert, exemptionFor, parseDecimal, pow10, ratio, registrationFor, registrationGap, roundDiv,
  type DraftLine, type Id, type IsoDate, type LedgerSetup, type PostedJournal, type TaxCode, type TaxComponent, type TaxEntry, type TaxEntryDraft, type TaxExemption,
} from "@flexy/ledger";
import type { DocumentError, DocumentVersion } from "./model";
import { derivedUuid } from "./ids";
import { postedDistance } from "./mileage";

const SCALE = 12;
const ONE = pow10(SCALE);

export interface TaxResult {
  /** One base line per document line, in order, then one tax line per component. */
  lines: DraftLine[];
  /** The amount the control account takes, signed as posted. */
  control: bigint;
  /** Tax entries. lineNo counts from 1 within `lines`; the caller offsets it and sets the journal. */
  entries: TaxEntryDraft[];
  /** Tax charged on the document, the total a person sees. */
  taxTotal: bigint;
  errors: DocumentError[];
}

/**
 * The lines a document posts, with tax. `sign` is the control account's
 * sign: +1 when it debits receivables or payables, -1 when it credits them.
 */
export function taxLines(
  s: LedgerSetup, v: DocumentVersion, direction: "sales" | "purchase", sign: 1n | -1n, seed: string, documentId?: Id, exemptOn?: IsoDate,
): TaxResult {
  const errors: DocumentError[] = [];
  const currency = v.header.currency;
  const date = v.header.documentDate;
  const mode = v.header.taxMode;
  const lines: DraftLine[] = v.lines.map((l) => ({
    accountId: l.accountId!, amount: -sign * l.amount, currency, dimensions: l.dimensions,
    taxCode: mode === "none" ? "OUT_OF_SCOPE" : l.taxCode ?? "OUT_OF_SCOPE", description: l.description || undefined,
    // A mileage line carries its distance as its quantity, in its unit (REP-4, DOC-15).
    ...(l.mileage ? { quantity: postedDistance(l) } : {}),
  }));
  const taxLines: DraftLine[] = [];
  const pending: (Omit<TaxEntryDraft, "lineNo"> & { taxLine?: number | undefined })[] = [];
  let control = 0n;
  let taxTotal = 0n;

  // Group the lines by tax code: tax is worked out per document and component.
  const groups = new Map<string, number[]>();
  v.lines.forEach((l, i) => {
    const code = mode === "none" ? "OUT_OF_SCOPE" : l.taxCode ?? "OUT_OF_SCOPE";
    groups.set(code, [...(groups.get(code) ?? []), i]);
  });

  for (const [code, idx] of groups) {
    const tc = s.taxCode(code);
    if (!tc) {
      for (const i of idx) errors.push({ code: "TAX_CODE_UNKNOWN", message: `Unknown tax code ${code}`, line: v.lines[i]!.lineNo, field: "taxCode" });
      continue;
    }
    const gross = idx.reduce((t, i) => t + v.lines[i]!.amount, 0n);
    const charges = tc.kind === "taxable" || tc.kind === "self_assessed";
    if (tc.kind === "self_assessed" && direction === "sales") {
      errors.push({ code: "TAX_CODE_INVALID", message: `${tc.name} is self-assessed by a buyer; it can't go on a sale`, line: v.lines[idx[0]!]!.lineNo, field: "taxCode" });
      continue;
    }
    if (!charges) {
      control += gross;
      if (tc.kind !== "out_of_scope") {
        pending.push({
          id: entryId(seed, code, "", "base"), entityId: v.header.entityId, documentId, taxCode: code, direction: direction === "sales" ? "sales" : "purchase",
          kind: tc.kind, currency, base: -sign * gross, tax: 0n, taxDate: date, baseGroup: `${seed}:${code}`,
        });
      }
      continue;
    }

    // The rate in force on the tax date, per component.
    const rates: { c: TaxComponent; rate: string; r: bigint }[] = [];
    for (const c of tc.components) {
      const rate = rateOn(c, date);
      if (rate === undefined) {
        errors.push({ code: "TAX_RATE_MISSING", message: `${tc.name}: ${c.name} has no rate on ${date}`, line: v.lines[idx[0]!]!.lineNo, field: "taxCode" });
        continue;
      }
      rates.push({ c, rate, r: scaled(rate) });
    }
    if (rates.length !== tc.components.length) continue;

    // A code charges only an authority the entity is registered with on the tax date, unless it is
    // self-assessed; and the registration says whether its tax falls due on the invoice or on payment.
    // Due on payment, the tax waits in the component's own not-yet-due account, or the registration's (LED-15).
    // Purchase tax nobody recovers joins the cost and goes on no return: it needs no registration.
    const waitsIn = new Map<Id, Id>();
    if (tc.kind === "taxable") {
      let registered = true;
      for (const c of tc.components) {
        if (direction === "purchase" && scaled(c.recoverable ?? "1") === 0n) continue;
        const at = { line: v.lines[idx[0]!]!.lineNo, field: "taxCode" };
        const reg = registrationFor(s, v.header.entityId, c.authority, date);
        if (!reg) {
          registered = false;
          const gap = registrationGap(s, v.header.entityId, c.authority, date);
          errors.push({ code: "TAX_NOT_REGISTERED", message: `${s.entity(v.header.entityId)?.name ?? "The entity"} isn't registered with ${s.taxAuthority(c.authority)?.name ?? c.authority} on ${date}, so ${tc.name} can't charge its tax${gap ? `; ${gap}` : ""}`, ...at });
        } else if (reg.dueOn === "payment") {
          const account = c.notYetDueAccountId ?? reg.notYetDueAccountId;
          if (account === undefined) {
            registered = false;
            errors.push({ code: "TAX_CODE_INVALID", message: `${tc.name}: ${c.name}'s tax falls due on payment, and neither it nor its registration has a not-yet-due account`, ...at });
          } else waitsIn.set(c.id, account);
        }
      }
      if (!registered) continue;
    }

    // A sale to a party exempt from a component's authority on the tax date charges that component
    // nothing; its base is reported to the authority as exempt (DOC-22). A credit note that names the
    // invoice it credits reads the certificates on that invoice's date, so it takes the sale's treatment.
    const exempt = new Map<Id, TaxExemption>();
    if (tc.kind === "taxable" && direction === "sales" && v.header.partyId) {
      for (const c of tc.components) {
        const x = exemptionFor(s, v.header.partyId, v.header.entityId, c.authority, exemptOn ?? date);
        if (x) exempt.set(c.id, x);
      }
    }

    // Inclusive prices hold the tax already: split the total so base + tax = what was typed.
    const inclusive = mode === "inclusive" && tc.kind === "taxable";
    const sumR = rates.reduce((t, x) => t + (exempt.has(x.c.id) ? 0n : x.r), 0n);
    const base = inclusive ? roundDiv(gross * ONE, ONE + sumR) : gross;
    const taxes = rates.map((x) => (exempt.has(x.c.id) ? 0n : roundDiv(base * x.r, ONE)));
    // The rounding goes on the last component that charges anything.
    const last = rates.map((x) => !exempt.has(x.c.id)).lastIndexOf(true);
    if (inclusive && last >= 0) taxes[last]! += gross - base - taxes.reduce((t, x) => t + x, 0n);
    const lineBases = inclusive ? allocate(base, idx.map((i) => v.lines[i]!.amount)) : idx.map((i) => v.lines[i]!.amount);
    idx.forEach((i, k) => { lines[i]!.amount = -sign * lineBases[k]!; });

    rates.forEach(({ c, rate }, k) => {
      const tax = taxes[k]!;
      const recoverable = direction === "purchase" ? roundDiv(tax * scaled(c.recoverable ?? "1"), ONE) : tax;
      const nonRecoverable = tax - recoverable;
      // Tax nobody can recover joins the cost of the lines it was charged on.
      if (nonRecoverable !== 0n) {
        allocate(nonRecoverable, lineBases).forEach((share, n) => { lines[idx[n]!]!.amount += -sign * share; });
      }
      const common = { entityId: v.header.entityId, documentId, taxCode: code, componentId: c.id, authority: c.authority, kind: tc.kind, rate, currency, taxDate: date, boxes: c.boxes };
      const x = exempt.get(c.id);
      if (x) {
        // Exempt: no tax line. The entry names the certificate, and its base is a base of its own, reported to
        // this authority as exempt while the code's charged components report theirs as taxable.
        // Its base goes to the component's exempt box, if it names one, not the box for its taxed base.
        const { rate: _none, boxes: _boxes, ...rest } = common;
        pending.push({
          ...rest, id: entryId(seed, code, c.id, "exempt"), direction: "sales", kind: "exempt", base: -sign * base, tax: 0n, exemptionId: x.id,
          baseGroup: `${seed}:${code}:exempt`, ...(c.boxes?.exempt ? { boxes: { base: c.boxes.exempt } } : {}),
        });
      } else if (tc.kind === "taxable") {
        taxTotal += tax;
        // Due on payment: the tax waits in not-yet-due until a settlement moves it (LED-15).
        const onPayment = waitsIn.has(c.id);
        const account = waitsIn.get(c.id) ?? c.accountId;
        const at = recoverable !== 0n ? taxLines.push({ accountId: account, amount: -sign * recoverable, currency, taxCode: code, description: onPayment ? `${c.name} (due on payment)` : c.name }) - 1 : undefined;
        pending.push({
          ...common, id: entryId(seed, code, c.id, direction), direction: direction === "sales" ? "sales" : "purchase",
          base: -sign * base, tax: -sign * recoverable, nonRecoverable: nonRecoverable || undefined, taxLine: at, notYetDue: onPayment || undefined,
          baseGroup: `${seed}:${code}`,
        });
      } else {
        // Self-assessed: the output is owed to the authority; the input is recovered or joins cost.
        const out = taxLines.push({ accountId: c.accountId, amount: sign * tax, currency, taxCode: code, description: `${c.name} (owed)` }) - 1;
        pending.push({ ...common, id: entryId(seed, code, c.id, "output"), direction: "self_assessed_output", base: -sign * base, tax: sign * tax, taxLine: out, baseGroup: `${seed}:${code}` });
        const input = recoverable !== 0n ? taxLines.push({ accountId: c.accountId, amount: -sign * recoverable, currency, taxCode: code, description: `${c.name} (recovered)` }) - 1 : undefined;
        pending.push({
          ...common, id: entryId(seed, code, c.id, "input"), baseGroup: `${seed}:${code}`, direction: "self_assessed_input", base: -sign * base, tax: -sign * recoverable,
          nonRecoverable: nonRecoverable || undefined, taxLine: input,
        });
      }
    });
    control += base + (tc.kind === "taxable" ? taxes.reduce((t, x) => t + x, 0n) : 0n);
  }

  // Line numbers: the caller puts the control line first, then these base lines, then the tax lines.
  const entries = pending.map(({ taxLine, ...e }): TaxEntryDraft => ({
    ...e, lineNo: taxLine === undefined ? undefined : 1 + lines.length + taxLine + 1,
  }));
  return { lines: [...lines, ...taxLines], control: sign * control, entries, taxTotal, errors };
}

/** The rate in force on a date: the latest dated on or before it. */
export function rateOn(c: TaxComponent, date: IsoDate): string | undefined {
  let found: string | undefined;
  for (const r of c.rates) if (r.from <= date) found = r.rate;
  return found;
}

/**
 * Splits a total across weights so the parts add up exactly (largest
 * remainder). Each part is its exact share rounded down or up, and the parts
 * rounded up are those with the largest fractions, whatever the signs: a
 * negative weight is never pushed a unit past its share.
 */
export function allocate(total: bigint, weights: readonly bigint[]): bigint[] {
  const sum = weights.reduce((t, w) => t + w, 0n);
  if (sum === 0n) return weights.map((_, i) => (i === weights.length - 1 ? total : 0n));
  // A negative total is split as its opposite, so ties fall to the same parts.
  if (total < 0n) return allocate(-total, weights).map((p) => -p);
  // Share i is nums[i] / den exactly, with den > 0.
  const den = sum < 0n ? -sum : sum;
  const nums = weights.map((w) => (sum < 0n ? -total * w : total * w));
  const parts = nums.map((n) => (n % den < 0n ? n / den - 1n : n / den));
  let left = total - parts.reduce((t, p) => t + p, 0n);
  const order = nums.map((n, i) => ({ i, rem: n - parts[i]! * den })).sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.i - b.i));
  for (const { i } of order) {
    if (left === 0n) break;
    parts[i]! += 1n;
    left -= 1n;
  }
  return parts;
}

/**
 * Tax entries that undo earlier ones, for a reversal journal at `journal` (same
 * line numbers). One event's reversals share a base group per tax code and
 * direction, named from `groupSeed`, so they count the base once, whether
 * they follow a journal or undo entries that have none.
 */
export function reversingEntries(entries: readonly TaxEntryDraft[], journal: number, seed: string, groupSeed = seed): TaxEntryDraft[] {
  return entries.map((e) => ({
    ...e, id: entryId(seed, e.taxCode, e.componentId ?? "", `${e.direction}:${e.id}`), base: -e.base, tax: -e.tax,
    // The engine takes the negation of what the undone entries stored, whatever the rate is now
    // (#36 M5). The base stated here matters only for entries stored before 0024 (`withFunctionalBases`).
    functionalBase: e.functionalBase === undefined ? undefined : -e.functionalBase,
    reverses: e.reverses ?? [e.id],
    baseGroup: e.baseGroup === undefined ? undefined : `${e.baseGroup.startsWith("due:") ? "due:" : ""}${groupSeed}>${e.taxCode}:${e.direction}`,
    nonRecoverable: e.nonRecoverable === undefined ? undefined : -e.nonRecoverable, journal: e.lineNo === undefined ? undefined : journal,
  }));
}

/**
 * The tax entries with no tax line that a document still has standing: what
 * its approvals and corrections wrote, less what its reversals undid. These
 * are zero-rated and exempt sales and purchases, and components that post no
 * tax (a 0% rate, or tax nobody can recover, which joins the cost instead).
 * They have no journal to follow, so a reversal undoes what is left of their
 * base and unrecoverable tax, once per posting.
 */
export function standingUntaxed(entries: readonly TaxEntry[]): TaxEntryDraft[] {
  // `functional` is left out once any entry of the group has none: callers fill old rows in first (`withFunctionalBases`).
  const groups = new Map<string, { first: TaxEntry; ids: Id[]; base: bigint; functional: bigint | undefined; nonRecoverable: bigint }>();
  for (const e of entries) {
    if (e.journalId !== undefined || e.tax !== 0n) continue;
    // By certificate too, so a reversal names the certificate of the entries it undoes (DOC-22).
    const k = JSON.stringify([e.taxCode, e.componentId, e.authority, e.direction, e.kind, e.currency, e.taxDate, e.boxes, e.exemptionId]);
    const g = groups.get(k);
    if (g) {
      g.ids.push(e.id);
      g.base += e.base;
      g.functional = g.functional === undefined || e.functionalBase === undefined ? undefined : g.functional + e.functionalBase;
      g.nonRecoverable += e.nonRecoverable ?? 0n;
    } else groups.set(k, { first: e, ids: [e.id], base: e.base, functional: e.functionalBase, nonRecoverable: e.nonRecoverable ?? 0n });
  }
  return [...groups.values()].filter((g) => g.base !== 0n || g.nonRecoverable !== 0n).map(({ first, ids, base, functional, nonRecoverable }) => {
    const { postingId: _p, journalId: _j, ...rest } = first;
    // The reversal undoes everything still standing in the group, so it names every entry of it.
    return { ...rest, base, functionalBase: functional, reverses: ids, nonRecoverable: nonRecoverable || undefined, lineNo: undefined };
  });
}

/** Entries undoing a document's standing zero-rated and exempt entries, with IDs derived from `seed`. */
export function untaxedReversals(entries: readonly TaxEntry[], seed: string): TaxEntryDraft[] {
  return reversingEntries(standingUntaxed(entries), 0, `${seed}:untaxed`, seed).map((e) => ({ ...e, id: derivedUuid(e.id), journal: undefined }));
}

/** Tax setup a document line can use, for the screen. */
export function describeTaxCode(tc: TaxCode, date: IsoDate): string {
  const parts = tc.components.map((c) => `${c.name} ${pct(rateOn(c, date))}`);
  return parts.length ? `${tc.name}: ${parts.join(" + ")}` : tc.name;
}

function pct(rate: string | undefined): string {
  if (rate === undefined) return "no rate";
  const d = parseDecimal(rate);
  const p = d.digits * 100n;
  const scale = d.scale;
  const whole = p / pow10(scale);
  const frac = (p % pow10(scale)).toString().padStart(scale, "0").replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""}%`;
}

function scaled(rate: string): bigint {
  const d = parseDecimal(rate);
  return d.digits * pow10(SCALE - d.scale);
}

function entryId(seed: string, code: string, component: string, what: string): string {
  return `${seed}:tax:${code}:${component}:${what}`;
}

/** What `functionalBaseOf` reads: journals by ID and by posting. */
export interface BaseSource {
  loadJournal(id: Id): Promise<PostedJournal | undefined>;
  postingJournals(postingId: Id): Promise<PostedJournal[]>;
}

/**
 * A stored entry's base in the entity's currency (LED-16, #36 M5): what the
 * engine stored with it. An entry from before that was stored (migration
 * 0024) is worked out from the rate its own posting used, never from today's
 * rate table, so it can't move later:
 *   - with a tax line, that line's rate. A reversal's lines state their
 *     amounts and carry no rate, so the rate is on the same line of the
 *     journal it reverses: a reversal then comes to exactly the negation of
 *     its original. A line with stated amounts and nothing to follow gives
 *     the rate its amounts imply;
 *   - with no tax line (zero-rated, exempt, a 0% component), the first rate
 *     in the entry's currency among its posting's journals: the reversal
 *     journals' originals for an entry that undoes others, the other
 *     journals for one that doesn't. A row from before base groups (0017)
 *     doesn't say which it is; its base has the sign of its own journal's
 *     lines in its code, so that journal is tried first.
 * Undefined when no rate can be found.
 */
export async function functionalBaseOf(src: BaseSource, s: LedgerSetup, e: TaxEntry): Promise<bigint | undefined> {
  if (e.functionalBase !== undefined) return e.functionalBase;
  const home = s.entity(e.entityId)?.functionalCurrency;
  if (!home || e.currency === home) return e.base;
  const at = (rate: string) => convert(e.base, s.currency(e.currency)?.minorScale ?? 2, rate, s.currency(home)?.minorScale ?? 2);
  /** The rate a line posted at: its own, or that of the line it mirrors in the journal its journal reverses. */
  const rateOf = async (journal: PostedJournal | undefined, lineNo: number | undefined): Promise<string | undefined> => {
    for (let j = journal, hops = 0; j && hops < 64; hops++) {
      const line = j.lines.find((l) => l.lineNo === lineNo);
      if (line?.functionalRate) return line.functionalRate.rate;
      j = j.reversesJournalId ? await src.loadJournal(j.reversesJournalId) : undefined;
    }
    return undefined;
  };
  if (e.journalId) {
    const journal = await src.loadJournal(e.journalId);
    const rate = await rateOf(journal, e.lineNo);
    if (rate) return at(rate);
    const line = journal?.lines.find((l) => l.lineNo === e.lineNo);
    return line && line.txAmount !== 0n ? ratio(e.base, line.functionalAmount, line.txAmount) : undefined;
  }
  const journals = (await src.postingJournals(e.postingId)).filter((j) => j.entityId === e.entityId);
  // Reversal entries carry a group named "<event>><code>:<direction>" (`reversingEntries`).
  // A row from before base groups (migration 0017) has none: its own journal
  // is the one whose lines in its code and currency have its base's sign.
  const own = e.baseGroup !== undefined
    ? (j: PostedJournal) => (j.reversesJournalId !== undefined) === e.baseGroup!.includes(">")
    : (j: PostedJournal) => j.lines.some((l) => l.txCurrency === e.currency && l.taxCode === e.taxCode && l.txAmount !== 0n && (l.txAmount > 0n) === (e.base > 0n));
  for (const j of [...journals.filter(own), ...journals]) {
    for (const l of j.lines) {
      if (l.txCurrency !== e.currency) continue;
      const rate = await rateOf(j, l.lineNo);
      if (rate) return at(rate);
    }
  }
  return undefined;
}

/**
 * Entries read back to be undone, each with its functional base: old rows
 * get what they are worked out to stand at, so their reversal states exactly
 * the negation of what a return shows for them.
 */
export async function withFunctionalBases(src: BaseSource, s: LedgerSetup, entries: readonly TaxEntry[]): Promise<TaxEntry[]> {
  const out: TaxEntry[] = [];
  for (const e of entries) out.push(e.functionalBase !== undefined ? e : { ...e, functionalBase: await functionalBaseOf(src, s, e) });
  return out;
}
