// Suggestion cards on every screen the canvas draws them (change request B3,
// B4 slice 2).
//
// B3 cards 1, 2, 3, 4, 8, 11 and 12, and the eleven data-ready cards beyond
// B3's twelve (decision 38). Card 6 is in time-cards.ts (slice 1). Every card
// is worked out on read from what Desk and the ledger already hold, and says
// what it comes from in its "Because" line (B3 rules 1 and 2). None gives a
// percent sure (rule 3). Dismissing is DeskCards' (rule 4): the fingerprint is
// the data behind the card, so a card comes back when that data changes. Only
// roles that can act on a card see it (rule 5, CARD_NEEDS).
//
// A card never changes anything by itself. Its buttons open the screen where
// the person acts, or (Workload's "Move it") send the same request the person
// could send from the board, under their own login.
//
// Each card is built by a pure function from the services' own answers, so
// the tests check its words without a database; DeskSuggestions gathers the
// answers for one screen and asks DeskCards which cards this person hasn't
// dismissed.

import { fingerprintOf, type CardBase, type DeskCards } from "./cards";
import { DeskAuthError, type DeskAuth, type DeskUser, type DeskUserRow } from "./auth";
import { deskTimeZone, localDay } from "./clock";
import { can, type Action } from "./permissions";
import { QUIET_AFTER_DAYS, type Deal, type DeskCrm } from "./crm";
import type { BillDetail, BillRow, DeskBills, Supplier } from "./bills";
import type { DeskExpenses, Expense } from "./expenses";
import type { CollectionRow, DeskCollections } from "./collections";
import type { DeskStatements, ProfitAndLoss } from "./statements";
import type { DeskBooks, InvoiceRow } from "./books";
import { skillMatches, type DeskWorkload, type Workload } from "./workload";
import type { DeskRoadmap, RoadmapProject } from "./roadmap";
import type { DeskSchedule, ProjectSchedule } from "./schedule";
import type { DeskTickets, StaffTicket } from "./tickets";
import type { DeskWork, WorkItem } from "./work";
import type { DeskTime, ApprovalRow } from "./time";
import { weekStartOf } from "./time";
import type { DeskReports, Delivery } from "./reports";
import type { DeskIdeas, Idea } from "./ideas";

// ---------------------------------------------------------------- the shape

export type SuggestionKind =
  | "collections-call" | "duplicate-bill" | "card-receipt" | "spending-up" | "deal-quiet" | "overloaded" | "target-missed"
  | "bill-coding" | "late-payer" | "client-quiet" | "ticket-surge" | "start-with" | "usual-day" | "review-slow"
  | "no-slack" | "late-replies" | "over-hours" | "clients-asking";

/** A button: open a screen (and maybe one thing on it), or send one request as the person pressing it. */
export type SuggestionAction =
  | { label: string; go: string; id?: string }
  | { label: string; post: string; body: Record<string, unknown>; done: string };

export interface Suggestion extends CardBase {
  kind: SuggestionKind;
  title: string;
  body: string;
  /** The data it comes from (B3 rule 2), shown after "Because". */
  because: string;
  actions: SuggestionAction[];
  /** The canvas draws it on the phone screen only (Phone timer, Phone tasks). */
  phoneOnly?: boolean;
  /** Workload's "Ways to fix" (B4 slice 12): the over-capacity week, the item and up to two people to give it to. */
  fix?: OverloadFix;
}

/** One way to fix an over-capacity week: move the item to someone (Move it), or look at giving it to them (See details). */
export interface FixOption { kind: "move" | "details"; toId: string; toName: string; hours: number; skill: string | null; title: string; body: string }
export interface OverloadFix {
  week: string; weekLabel: string; personId: string; personName: string;
  itemId: string; itemNumber: number; itemTitle: string; options: FixOption[];
}

/** What a login needs to see each card: the action its buttons lead to (B3 rule 5). */
export const CARD_NEEDS: Record<SuggestionKind, Action> = {
  "collections-call": "books:draft", // logs a collection step
  "duplicate-bill": "books:draft", // approves or sends back a bill
  "card-receipt": "books:draft", // approves an expense
  "spending-up": "books:view", // reads the journals behind a line
  "deal-quiet": "plan:edit", // logs contact on a deal
  overloaded: "work:edit", // reassigns work
  "target-missed": "plan:edit", // changes the plan
  "bill-coding": "books:draft", // edits a bill's coding
  "late-payer": "books:draft", // sends a reminder
  "client-quiet": "access:manage", // manages client logins
  "ticket-surge": "tickets:reply", // writes to the client
  "start-with": "work:edit", // works the item
  "usual-day": "time:track", // logs time
  "review-slow": "work:edit", // moves work on the board
  "no-slack": "plan:edit", // changes the plan
  "late-replies": "tickets:reply", // replies to tickets
  "over-hours": "time:approve", // approves timesheets
  "clients-asking": "ideas:decide", // decides ideas
};

/** Which cards each screen shows, in the order they are drawn. */
export const SCREEN_CARDS: Record<string, readonly SuggestionKind[]> = {
  overview: ["duplicate-bill", "clients-asking", "late-payer", "target-missed"],
  collections: ["collections-call"],
  bills: ["duplicate-bill", "bill-coding"],
  books: ["duplicate-bill", "spending-up", "late-payer"],
  invoices: ["late-payer"],
  expenses: ["card-receipt"],
  statements: ["spending-up"],
  pipeline: ["deal-quiet"],
  workload: ["overloaded"],
  roadmap: ["target-missed"],
  projects: ["target-missed"],
  "client-access": ["client-quiet"],
  customers: ["ticket-surge"],
  tickets: ["ticket-surge"],
  "my-tasks": ["start-with"],
  time: ["usual-day"],
  reports: ["review-slow"],
  schedule: ["no-slack"],
  targets: ["late-replies"],
  timesheets: ["over-hours"],
};

/** A screen shows at most this many cards; the canvas never draws more. */
export const CARDS_PER_SCREEN = 3;

// ---------------------------------------------------------------- words

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const DAY_MS = 86_400_000;
const at = (d: string) => Date.parse(`${d.slice(0, 10)}T00:00:00Z`);
/** Whole days from a to b (b later is positive). */
export const daysFrom = (a: string, b: string) => Math.round((at(b) - at(a)) / DAY_MS);
const addDays = (d: string, n: number) => new Date(at(d) + n * DAY_MS).toISOString().slice(0, 10);
/** "Nov 30". */
export const shortDate = (d: string) => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
/** "$2,400" for whole dollars, "$62.50" otherwise. */
export function money(cents: number): string {
  const neg = cents < 0;
  const abs = Math.abs(Math.round(cents));
  const whole = Math.floor(abs / 100).toLocaleString("en-US");
  const rest = abs % 100;
  return `${neg ? "-" : ""}$${whole}${rest ? `.${String(rest).padStart(2, "0")}` : ""}`;
}
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "A", "A and B", "A, B and C", "A, B, C and 2 more". */
export function listOf(names: readonly string[], max = 3): string {
  if (names.length <= 1) return names[0] ?? "";
  const shown = names.slice(0, max);
  const rest = names.length - shown.length;
  if (rest > 0) return `${shown.join(", ")} and ${rest} more`;
  return `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}
const hoursText = (h: number) => `${Math.round(h * 10) / 10}`;
const key = (n: number) => `TD-${n}`;
const upper = (s: string) => s.replace(/^./, (c) => c.toUpperCase());
const billName = (b: { number: string | null; reference: string | null }) => b.number ?? (b.reference ? `bill ${b.reference}` : "A bill");

// ---------------------------------------------------------------- B3 card 1: Collections

/** Invoices whose next step is the 30-day call, with no hold: call before the notice goes. */
export function collectionsCallCards(rows: readonly CollectionRow[], openTickets: ReadonlyMap<string, number>): Suggestion[] {
  return rows.filter((r) => r.next.kind === "due" && r.next.step === "day_30" && !r.hold).map((r) => {
    const name = r.customerName ?? "This customer";
    const tickets = r.customerId ? openTickets.get(r.customerId) ?? 0 : 0;
    const last = r.stepsDone.at(-1);
    const why = [`${name}: ${plural(r.daysLate, "day")} late on ${r.number ?? "the invoice"}`];
    if (tickets > 0) why.push(`${plural(tickets, "open ticket")}`);
    if (last) why.push(`last reminder logged ${shortDate(last.on)}`);
    const actions: SuggestionAction[] = [{ label: "See the invoice", go: "invoices", id: r.invoiceId }];
    if (tickets > 0) actions.push({ label: "Open their tickets", go: "tickets" });
    return {
      kind: "collections-call" as const, key: `collections-call:${r.invoiceId}`,
      fingerprint: fingerprintOf({ invoice: r.invoiceId, owed: r.owedCents, tickets, steps: r.stepsDone.map((s) => s.step) }),
      title: `Call ${name} before sending the 30-day notice`,
      body: `${name} is ${plural(r.daysLate, "day")} late with ${money(r.owedCents)} owed. A call may save the account; a form letter may not.`,
      because: `${why.join(", ")}.`,
      actions,
    };
  });
}

// ---------------------------------------------------------------- B3 card 2: possible duplicate bill

export function duplicateBillCards(bills: readonly BillRow[]): Suggestion[] {
  return bills.filter((b) => b.status === "needs_approval" && b.duplicates.length > 0).map((b) => {
    const d = b.duplicates[0]!;
    const dState = d.status === "paid" ? "already paid" : d.status === "needs_approval" ? "also waiting for approval" : "already approved";
    return {
      kind: "duplicate-bill" as const, key: `duplicate-bill:${b.id}`,
      fingerprint: fingerprintOf({ bill: b.id, total: b.totalCents, matches: b.duplicates.map((x) => x.id).sort() }),
      title: "Possible duplicate bill",
      body: `${upper(billName(b))} for ${money(b.totalCents)} from ${b.supplierName ?? "this supplier"} looks like ${billName(d)}, dated ${shortDate(d.billDate)}, which is ${dState}.`,
      because: d.reason.replace(/\.$/, "").replace(/^./, (c) => c.toLowerCase()) + ".",
      actions: [{ label: "Compare the two", go: "bills", id: b.id }],
    };
  });
}

// ---------------------------------------------------------------- B3 card 3: card charge without a receipt

/** The same charges the Expenses screen counts as "Card charges without a receipt". */
export function cardReceiptCards(expenses: readonly Expense[]): Suggestion[] {
  const missing = expenses.filter((e) => e.paidWith === "card" && !e.receipt && e.status !== "voided")
    .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
  if (!missing.length) return [];
  const first = missing[0]!;
  const total = missing.reduce((t, e) => t + e.amountCents, 0);
  return [{
    kind: "card-receipt", key: "card-receipt",
    fingerprint: fingerprintOf({ expenses: missing.map((e) => e.id).sort() }),
    title: missing.length === 1 ? "One card charge has no receipt" : `${missing.length} card charges have no receipt`,
    body: missing.length === 1
      ? `The ${money(first.amountCents)} ${first.description} charge on ${shortDate(first.date)} has no receipt. Charges without one are hard to defend later.`
      : `${money(total)} in all, the latest ${money(first.amountCents)} for ${first.description} on ${shortDate(first.date)}. Charges without a receipt are hard to defend later.`,
    because: `company card ${missing.length === 1 ? "charge" : "charges"} with no receipt attached.`,
    actions: [{ label: missing.length === 1 ? "Open the charge" : "Open the first one", go: "expenses", id: first.id }],
  }];
}

// ---------------------------------------------------------------- B3 card 4: spending is higher

/** "last month" when the statement compares a month (or part of one) with the month before. */
export function periodWord(pl: Pick<ProfitAndLoss, "from" | "to" | "priorFrom">): string {
  if (pl.from.endsWith("-01") && pl.from.slice(0, 7) === pl.to.slice(0, 7) && pl.priorFrom.endsWith("-01")) return "last month";
  return "the period before";
}
export function spendingUpCards(pl: ProfitAndLoss, variant: "statements" | "books"): Suggestion[] {
  const diff = pl.expenseCents - pl.priorExpenseCents;
  if (diff <= 0 || pl.priorExpenseCents <= 0) return [];
  const moves = pl.expenses.map((l) => ({ ...l, move: l.cents - l.priorCents })).sort((a, b) => b.move - a.move || a.code.localeCompare(b.code));
  const top = moves[0];
  if (!top || top.move <= 0) return [];
  const others = moves.slice(1).reduce((m, l) => Math.max(m, Math.abs(l.move)), 0);
  const word = periodWord(pl);
  const pct = top.priorCents > 0 ? Math.round((top.move / top.priorCents) * 100) : null;
  const fingerprint = fingerprintOf({ from: pl.from, to: pl.to, account: top.accountId, diff, move: top.move });
  const go: SuggestionAction = { label: `See the ${top.name} journals`, go: "statements", id: top.accountId };
  if (variant === "books") {
    return [{
      kind: "spending-up", key: `spending-up:${pl.from}`, fingerprint,
      title: pct === null ? `${top.name} is new this period` : `${top.name} is up ${pct}%`,
      body: `${money(top.cents)} so far against ${money(top.priorCents)} ${word}. Spending in all is ${money(diff)} higher.`,
      because: `${top.name} moved most of any spending line; everything else moved by ${money(others)} or less.`,
      actions: [{ label: "See the journals", go: "statements", id: top.accountId }],
    }];
  }
  return [{
    kind: "spending-up", key: `spending-up:${pl.from}`, fingerprint,
    title: `Spending is ${money(diff)} higher than ${word}`,
    body: moves.length === 1 || others === 0
      ? `All of it is ${top.name}.`
      : `${money(top.move)} of it is ${top.name}. Everything else moved by ${money(others)} or less.`,
    because: pct === null
      ? `${top.name} had nothing ${word} and ${money(top.cents)} now.`
      : `${top.name} is up ${pct}% on ${word}, from ${money(top.priorCents)} to ${money(top.cents)}.`,
    actions: [go],
  }];
}

// ---------------------------------------------------------------- B3 card 8: a deal has gone quiet

export function dealQuietCards(deals: readonly Deal[]): Suggestion[] {
  return deals.filter((d) => d.quietDays !== null && d.quietDays >= QUIET_AFTER_DAYS && ["lead", "demo", "trial", "proposal"].includes(d.stage))
    .sort((a, b) => b.quietDays! - a.quietDays! || a.company.localeCompare(b.company)).map((d) => ({
      kind: "deal-quiet" as const, key: `deal-quiet:${d.id}`,
      fingerprint: fingerprintOf({ deal: d.id, lastContactOn: d.lastContactOn, stage: d.stage }),
      title: `${d.company} has gone quiet`,
      body: d.stage === "proposal"
        ? `No contact for ${plural(d.quietDays!, "day")} since the proposal.`
        : `No contact for ${plural(d.quietDays!, "day")}, in the ${d.stage} stage.`,
      because: `${d.lastContactOn ? `last contact ${shortDate(d.lastContactOn)}` : "no contact logged since it was added"}; a deal is quiet after ${QUIET_AFTER_DAYS} days with no contact.`,
      actions: [{ label: "Log contact", go: "pipeline", id: d.id }],
    }));
}

// ---------------------------------------------------------------- B3 card 11: someone is overloaded

/** Roles that take work: a viewer reads the plan but is never given work. */
const TAKES_WORK = new Set(["owner", "partner", "member"]);

/**
 * The first week someone is over capacity, and the largest item that week
 * someone else has the free hours for. Whoever has a skill (decision 41) the
 * item's title or project names comes first, then whoever has the most free
 * hours. The card carries up to two ways to fix it, as the canvas's "Ways to
 * fix Dec 20" draws them: move it to the first person (Move it, sent under the
 * person's own login), or look at giving it to the second (See details).
 */
export function overloadedCards(w: Workload): Suggestion[] {
  for (let i = 0; i < w.weeks.length; i++) {
    const over = w.people.map((p) => ({ p, cell: p.cells[i]! })).filter((x) => x.cell && x.cell.band === "over")
      .sort((a, b) => (b.cell.assignedHours - b.cell.capacityHours) - (a.cell.assignedHours - a.cell.capacityHours) || a.p.name.localeCompare(b.p.name));
    for (const { p, cell } of over) {
      const others = w.people.filter((q) => q.id !== p.id && (q.role === undefined || TAKES_WORK.has(q.role)))
        .map((q) => ({ q, cell: q.cells[i]! })).filter((x) => x.cell && x.cell.capacityHours > 0)
        .map((x) => ({ ...x, free: Math.round((x.cell.capacityHours - x.cell.assignedHours) * 10) / 10 }));
      for (const item of [...cell.items].sort((a, b) => b.hours - a.hours || a.number - b.number)) {
        const fits = others.filter((x) => x.free >= item.hours)
          .map((x) => ({ ...x, skill: (x.q.skills ?? []).find((sk) => skillMatches(sk, { title: item.title, project: item.project ?? null })) ?? null }))
          .sort((a, b) => Number(b.skill !== null) - Number(a.skill !== null) || b.free - a.free || a.q.name.localeCompare(b.q.name));
        const cand = fits[0];
        if (!cand) continue;
        const week = w.weeks[i]!;
        const skillWord = (sk: string) => sk.toLowerCase();
        const moveBody = `${hoursText(item.hours)} hours. ${cand.q.name} has ${hoursText(cand.free)} free${cand.skill ? ` and lists ${skillWord(cand.skill)} in their skills` : " that week"}.`;
        const options: FixOption[] = [{
          kind: "move", toId: cand.q.id, toName: cand.q.name, hours: item.hours, skill: cand.skill,
          title: `Move ${item.title} to ${cand.q.name}`, body: moveBody,
        }];
        const second = fits[1];
        if (second) {
          const missing = cand.skill && !second.skill ? cand.skill : null;
          options.push({
            kind: "details", toId: second.q.id, toName: second.q.name, hours: item.hours, skill: second.skill,
            title: `Give ${hoursText(item.hours)} hours to ${second.q.name}`,
            body: missing
              ? `${second.q.name} is at ${second.cell.percent ?? 0}% but doesn't list ${skillWord(missing)} in their skills.`
              : `${second.q.name} is at ${second.cell.percent ?? 0}%, with ${hoursText(second.free)} free that week.`,
          });
        }
        return [{
          kind: "overloaded", key: `overloaded:${p.id}:${week}`,
          fingerprint: fingerprintOf({ person: p.id, week, assigned: cell.assignedHours, capacity: cell.capacityHours, item: item.id, to: cand.q.id, free: cand.free, skill: cand.skill, second: second?.q.id ?? null }),
          title: `Move ${item.title} to ${cand.q.name}`,
          body: `${hoursText(item.hours)} hours the week of ${shortDate(week)}. ${cand.q.name} has ${hoursText(cand.free)} free that week${cand.skill ? ` and lists ${skillWord(cand.skill)} in their skills` : ""}; ${p.name} is at ${cell.percent ?? 0}%.`,
          because: `the workload bands: ${p.name} has ${hoursText(cell.assignedHours)} of ${hoursText(cell.capacityHours)} hours assigned the week of ${shortDate(week)}.`,
          actions: [
            { label: "Move it", post: `/api/work/items/${item.id}`, body: { assigneeId: cand.q.id }, done: `Moved. ${key(item.number)} is with ${cand.q.name} now.` },
            { label: "Open the board", go: "board" },
          ],
          fix: { week, weekLabel: shortDate(week), personId: p.id, personName: p.name, itemId: item.id, itemNumber: item.number, itemTitle: item.title, options },
        }];
      }
    }
  }
  return [];
}

// ---------------------------------------------------------------- B3 card 12: a target will be missed

export function targetMissedCards(projects: readonly RoadmapProject[], variant: "roadmap" | "projects"): Suggestion[] {
  return projects.filter((p) => p.daysLate !== null && p.daysLate > 0 && p.forecastOn && p.targetOn && p.status !== "done")
    .sort((a, b) => b.daysLate! - a.daysLate! || a.name.localeCompare(b.name)).map((p) => ({
      kind: "target-missed" as const, key: `target-missed:${p.id}`,
      fingerprint: fingerprintOf({ project: p.id, forecastOn: p.forecastOn, targetOn: p.targetOn }),
      title: variant === "projects"
        ? `${p.name} is forecast for ${shortDate(p.forecastOn!)}, ${plural(p.daysLate!, "day")} after the target`
        : `${p.name} lands ${plural(p.daysLate!, "day")} late as things stand`,
      body: `The schedule forecasts ${shortDate(p.forecastOn!)} against the ${shortDate(p.targetOn!)} target.`,
      because: p.because ? p.because.replace(/^./, (c) => c.toLowerCase()) : `the schedule's forecast finish against the target date.`,
      actions: [{ label: "Open the schedule", go: "schedule", id: p.id }, { label: "Rebalance workload", go: "workload" }],
    }));
}

// ---------------------------------------------------------------- extra: Bills suggested coding

/** A bill waiting for approval coded to an account other than its supplier's usual one. */
export function billCodingCards(bills: readonly BillDetail[], suppliers: readonly Supplier[]): Suggestion[] {
  const out: Suggestion[] = [];
  for (const b of bills) {
    if (b.status !== "needs_approval") continue;
    const s = suppliers.find((x) => x.id === b.supplierId);
    if (!s?.defaultAccountId || !s.defaultAccountName) continue;
    const off = b.lines.filter((l) => l.accountId && l.accountId !== s.defaultAccountId);
    if (!off.length) continue;
    const coded = [...new Set(off.map((l) => l.accountName ?? "another account"))];
    out.push({
      kind: "bill-coding", key: `bill-coding:${b.id}`,
      fingerprint: fingerprintOf({ bill: b.id, version: b.version, usual: s.defaultAccountId }),
      title: "Suggested coding",
      body: `${s.defaultAccountName} for ${billName(b)}. It is coded to ${listOf(coded)}.`,
      because: `${s.defaultAccountName} is the usual account set for ${s.name}.`,
      actions: [{ label: "Change the coding", go: "bills", id: b.id }],
    });
  }
  return out;
}

// ---------------------------------------------------------------- extra: will likely pay late

/** Least number of paid invoices behind a "pays late" card, and how late they must have been on average. */
export const LATE_PAYER_MIN_INVOICES = 3;
export const LATE_PAYER_MIN_DAYS = 7;
const LATE_PAYER_HISTORY = 6;

export interface LatePayer { customerId: string; customerName: string; avgDaysLate: number; paidCount: number; invoice: InvoiceRow }
/** Customers who paid their last invoices late on average, with their open invoice that falls due first. */
export function latePayers(invoices: readonly InvoiceRow[]): LatePayer[] {
  const by = new Map<string, InvoiceRow[]>();
  for (const i of invoices) if (i.customerId) by.set(i.customerId, [...(by.get(i.customerId) ?? []), i]);
  const out: LatePayer[] = [];
  for (const [customerId, list] of by) {
    const paid = list.filter((i) => i.status === "paid" && i.paidOn && i.dueOn).sort((a, b) => b.paidOn!.localeCompare(a.paidOn!)).slice(0, LATE_PAYER_HISTORY);
    if (paid.length < LATE_PAYER_MIN_INVOICES) continue;
    const avg = Math.round(paid.reduce((t, i) => t + Math.max(0, daysFrom(i.dueOn!, i.paidOn!)), 0) / paid.length);
    if (avg < LATE_PAYER_MIN_DAYS) continue;
    const open = list.filter((i) => (i.status === "owed" || i.status === "late" || i.status === "part_paid") && i.dueOn)
      .sort((a, b) => a.dueOn!.localeCompare(b.dueOn!))[0];
    if (!open) continue;
    out.push({ customerId, customerName: open.customerName ?? "This customer", avgDaysLate: avg, paidCount: paid.length, invoice: open });
  }
  return out.sort((a, b) => a.invoice.dueOn!.localeCompare(b.invoice.dueOn!) || a.customerName.localeCompare(b.customerName));
}
export function latePayerCards(invoices: readonly InvoiceRow[], today: string, variant: "books" | "invoices" | "overview"): Suggestion[] {
  return latePayers(invoices).map((lp) => {
    const inv = lp.invoice;
    const num = inv.number ?? "Their invoice";
    const overdue = daysFrom(inv.dueOn!, today);
    const base = {
      kind: "late-payer" as const, key: `late-payer:${inv.id}`,
      fingerprint: fingerprintOf({ invoice: inv.id, avg: lp.avgDaysLate, paid: lp.paidCount, open: inv.openCents }),
      because: `the last ${lp.paidCount} invoices they paid averaged ${plural(lp.avgDaysLate, "day")} late.`,
      actions: [{ label: "Send a reminder", go: "collections" }] as SuggestionAction[],
    };
    if (variant === "invoices" && overdue > 0) {
      return { ...base, title: `Remind ${lp.customerName} about ${num} today`, body: `It is ${plural(overdue, "day")} overdue. They usually pay ${plural(lp.avgDaysLate, "day")} late.` };
    }
    return {
      ...base,
      title: `${lp.customerName} will ${variant === "overview" ? "probably" : "likely"} pay late`,
      body: overdue > 0
        ? `${num} is ${plural(overdue, "day")} overdue. Their usual is ${plural(lp.avgDaysLate, "day")} late.`
        : `${num} is due ${shortDate(inv.dueOn!)}. They usually pay ${plural(lp.avgDaysLate, "day")} after the due date.`,
    };
  });
}

// ---------------------------------------------------------------- extra: Client access, not signed in

export const QUIET_LOGIN_DAYS = 30;
export const NEVER_SIGNED_IN_DAYS = 14;
export function clientQuietCards(users: readonly DeskUserRow[], today: string): Suggestion[] {
  const clients = users.filter((u) => u.kind === "client" && u.status === "active");
  const out: Suggestion[] = [];
  for (const u of clients) {
    const company = u.companyName ?? "their company";
    const admins = clients.filter((x) => x.partyId === u.partyId && x.role === "client_admin");
    const only = u.role === "client_admin" && admins.length === 1 ? ` They are ${company}'s only admin login.` : "";
    const actions: SuggestionAction[] = [{ label: `Open ${company}`, go: "customers" }];
    if (u.lastSignIn) {
      const days = daysFrom(localDay(u.lastSignIn), today);
      if (days < QUIET_LOGIN_DAYS) continue;
      out.push({
        kind: "client-quiet", key: `client-quiet:${u.id}`, fingerprint: fingerprintOf({ user: u.id, last: u.lastSignIn }),
        title: `${u.name} at ${company} has not signed in for ${days} days`,
        body: `Their last sign-in was ${shortDate(localDay(u.lastSignIn))}.${only}`,
        because: `the last sign-in date in the sign-in log.`, actions,
      });
    } else if (u.createdAt) {
      const days = daysFrom(localDay(u.createdAt), today);
      if (days < NEVER_SIGNED_IN_DAYS) continue;
      out.push({
        kind: "client-quiet", key: `client-quiet:${u.id}`, fingerprint: fingerprintOf({ user: u.id, last: null }),
        title: `${u.name} at ${company} has never signed in`,
        body: `Their login was made ${shortDate(localDay(u.createdAt))}, ${days} days ago.${only}`,
        because: `no sign-in for this login in the sign-in log.`, actions,
      });
    }
  }
  return out.sort((a, b) => a.title.localeCompare(b.title));
}

// ---------------------------------------------------------------- extra: a company opened many tickets

export const SURGE_MIN_TICKETS = 3;
const SURGE_BEFORE_WEEKS = 12;
export function ticketSurgeCards(tickets: readonly StaffTicket[], late: readonly CollectionRow[], today: string): Suggestion[] {
  const weekFrom = addDays(today, -6);
  const beforeFrom = addDays(weekFrom, -SURGE_BEFORE_WEEKS * 7);
  const by = new Map<string, { name: string; week: number; before: number }>();
  for (const t of tickets) {
    const d = localDay(t.createdAt);
    const row = by.get(t.partyId) ?? { name: t.companyName, week: 0, before: 0 };
    if (d >= weekFrom && d <= today) row.week++;
    else if (d >= beforeFrom && d < weekFrom) row.before++;
    by.set(t.partyId, row);
  }
  const out: Suggestion[] = [];
  for (const [partyId, r] of by) {
    const weekly = r.before / SURGE_BEFORE_WEEKS;
    if (r.week < SURGE_MIN_TICKETS || r.week < 2 * Math.max(weekly, 0.5)) continue;
    const perMonth = Math.round((r.before / (SURGE_BEFORE_WEEKS * 7)) * 30);
    const owed = late.filter((x) => x.customerId === partyId && x.daysLate > 0).sort((a, b) => b.daysLate - a.daysLate)[0];
    const usual = r.before === 0 ? "They opened none in the 12 weeks before." : perMonth <= 1 ? "Their usual is about one a month." : `Their usual is about ${perMonth} a month.`;
    out.push({
      kind: "ticket-surge", key: `ticket-surge:${partyId}`,
      fingerprint: fingerprintOf({ party: partyId, week: r.week, before: r.before, late: owed?.invoiceId ?? null }),
      title: `${r.name} opened ${r.week} tickets this week`,
      body: `${usual}${owed ? ` ${owed.number ?? "An invoice"} is ${plural(owed.daysLate, "day")} late.` : ""}`,
      because: `tickets opened in the last 7 days against the 12 weeks before${owed ? ", and what they owe" : ""}.`,
      actions: [{ label: "Open their tickets", go: "tickets" }],
    });
  }
  return out.sort((a, b) => a.title.localeCompare(b.title));
}

// ---------------------------------------------------------------- extra: Phone tasks, start with

/** The person's open item on a critical path that holds up the most other open tasks. */
export function startWithCards(mine: readonly WorkItem[], schedules: readonly ProjectSchedule[]): Suggestion[] {
  let best: { item: WorkItem; blocks: number; s: ProjectSchedule; startsOn: string } | null = null;
  for (const s of schedules) {
    for (const t of s.tasks) {
      const item = mine.find((i) => i.id === t.id);
      if (!item || !t.critical || t.done) continue;
      const blocks = s.tasks.filter((o) => !o.done && o.dependsOn.includes(t.id)).length;
      if (blocks === 0) continue;
      if (!best || blocks > best.blocks || (blocks === best.blocks && t.startsOn < best.startsOn)) best = { item, blocks, s, startsOn: t.startsOn };
    }
  }
  if (!best) return [];
  const { item, blocks, s } = best;
  return [{
    kind: "start-with", key: `start-with:${item.id}`, phoneOnly: true,
    fingerprint: fingerprintOf({ item: item.id, blocks, release: s.releaseOn }),
    title: `Start with ${item.title}`,
    body: `It holds up ${plural(blocks, "other task")}, and ${s.projectName} slips a day for every day it waits.`,
    because: `${key(item.number)} is on the critical path.`,
    actions: [{ label: "Open the board", go: "board" }],
  }];
}

// ---------------------------------------------------------------- extra: Phone timer, you usually log

export const USUAL_WEEKS = 6;
const USUAL_MIN_WEEKS = 4;
/** `pastDays[w]` is the minutes logged on today's weekday, w+1 weeks ago. */
export function usualDayCards(today: string, todayMinutes: number, pastDays: readonly number[]): Suggestion[] {
  const dow = (new Date(at(today)).getUTCDay() + 6) % 7;
  if (dow > 4) return [];
  const logged = pastDays.filter((m) => m > 0);
  if (logged.length < USUAL_MIN_WEEKS) return [];
  const usual = Math.round(logged.reduce((a, b) => a + b, 0) / logged.length);
  const missing = usual - todayMinutes;
  if (missing < 60) return [];
  const day = WEEKDAYS[dow]!;
  return [{
    kind: "usual-day", key: `usual-day:${today}`, phoneOnly: true,
    fingerprint: fingerprintOf({ today, usual }),
    title: `You usually log ${day}s`,
    body: `${hoursText(missing / 60)} h are missing for ${day} so far.`,
    because: `your last ${USUAL_WEEKS} weeks: ${day}s averaged ${hoursText(usual / 60)} h in the ${logged.length} weeks you logged them.`,
    actions: [],
  }];
}

// ---------------------------------------------------------------- extra: Reports, review is slow

export function reviewSlowCards(d: Delivery, days: number): Suggestion[] {
  const { cycleDays: c, priorCycleDays: pc, reviewDays: r, priorReviewDays: pr } = d;
  if (c === null || pc === null || r === null || pr === null) return [];
  if (c <= pc || r - pr < 0.5) return [];
  const f = (n: number) => `${Math.round(n * 10) / 10}`;
  return [{
    kind: "review-slow", key: `review-slow:${days}`,
    fingerprint: fingerprintOf({ days, c, pc, r, pr }),
    title: "Cycle time is up because review is slow",
    body: `Cards wait ${f(r)} days in review, up from ${f(pr)}. Median cycle time is ${f(c)} days, up from ${f(pc)}.`,
    because: `time in review grew by ${f(r - pr)} days while cycle time grew by ${f(c - pc)}, last ${days} days against the ${days} before.`,
    actions: [{ label: "Open the board", go: "board" }],
  }];
}

// ---------------------------------------------------------------- extra: Schedule, no slack

export function noSlackCards(s: ProjectSchedule): Suggestion[] {
  const path = s.tasks.filter((t) => t.critical && !t.done).sort((a, b) => a.startsOn.localeCompare(b.startsOn) || a.number - b.number);
  if (path.length < 2 || !s.releaseOn) return [];
  return [{
    kind: "no-slack", key: `no-slack:${s.projectId}`,
    fingerprint: fingerprintOf({ project: s.projectId, path: path.map((t) => t.id), release: s.releaseOn }),
    title: "No slack on the orange path",
    body: `${listOf(path.map((t) => t.title))} run back to back. Release is ${shortDate(s.releaseOn)}.`,
    because: "each task starts the day the one before ends.",
    actions: [{ label: "Open Workload", go: "workload" }],
  }];
}

// ---------------------------------------------------------------- extra: Targets, when replies are missed

/** "12 and 2 pm", "9 and 11 am", "11 am and 1 pm". */
export function hourSpan(h: number): string {
  const name = (x: number) => { const n = ((x + 11) % 12) + 1; return { n, half: x % 24 < 12 ? "am" : "pm" }; };
  const a = name(h), b = name(h + 2);
  return a.half === b.half ? `${a.n} and ${b.n} ${b.half}` : `${a.n} ${a.half} and ${b.n} ${b.half}`;
}
/** The hour (0 to 23, company time) a moment falls in. */
export function hourOf(t: string, tz: string): number {
  const h = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", hourCycle: "h23" }).format(new Date(t));
  return Number(h) % 24;
}
export function lateRepliesCards(tickets: readonly StaffTicket[], now: Date, tz: string): Suggestion[] {
  const since = now.getTime() - 30 * DAY_MS;
  const late = tickets.filter((t) => Date.parse(t.createdAt) >= since
    && (t.firstResponseAt ? Date.parse(t.firstResponseAt) > Date.parse(t.replyDueAt) : now.getTime() > Date.parse(t.replyDueAt)));
  if (late.length < 3) return [];
  const hours = late.map((t) => hourOf(t.createdAt, tz));
  let best = { h: 0, n: 0 };
  for (let h = 0; h < 24; h++) {
    const n = hours.filter((x) => x === h || x === (h + 1) % 24).length;
    if (n > best.n) best = { h, n };
  }
  if (best.n < 2 || best.n * 2 < late.length) return [];
  return [{
    kind: "late-replies", key: "late-replies",
    fingerprint: fingerprintOf({ late: late.map((t) => t.id).sort(), h: best.h }),
    title: `Most missed replies happen between ${hourSpan(best.h)}`,
    body: `${best.n} of the ${late.length} late first replies in the last 30 days were on tickets that came in then.`,
    because: "first replies past their target, by the hour the ticket came in, last 30 days.",
    actions: [{ label: "See open tickets", go: "tickets" }],
  }];
}

// ---------------------------------------------------------------- extra: Timesheets, over weekly hours

export function overHoursCards(rows: readonly ApprovalRow[], weekStart: string): Suggestion[] {
  return rows.filter((r) => r.status === "submitted" && !r.mine && r.minutes > r.weeklyHours * 60).map((r) => ({
    kind: "over-hours" as const, key: `over-hours:${r.userId}:${weekStart}`,
    fingerprint: fingerprintOf({ user: r.userId, week: weekStart, minutes: r.minutes, weekly: r.weeklyHours }),
    title: `${r.userName} logged ${hoursText((r.minutes - r.weeklyHours * 60) / 60)} hours over ${r.weeklyHours}`,
    body: `${hoursText(r.minutes / 60)} h in the week of ${shortDate(weekStart)}. Look at the week before approving it.`,
    because: `their submitted timesheet against the ${r.weeklyHours} weekly hours set in Workload.`,
    actions: [{ label: "Review", go: "timesheets", id: r.userId }],
  }));
}

// ---------------------------------------------------------------- extra: Overview, clients keep asking

export function clientsAskingCards(ideas: readonly Idea[]): Suggestion[] {
  return ideas.filter((i) => i.status === "needs_decision" && i.demand.clients >= 2)
    .sort((a, b) => b.demand.tickets - a.demand.tickets || b.score - a.score || a.title.localeCompare(b.title)).slice(0, 1).map((i) => ({
      kind: "clients-asking" as const, key: `clients-asking:${i.id}`,
      fingerprint: fingerprintOf({ idea: i.id, tickets: i.demand.tickets, clients: i.demand.clients }),
      title: `Clients keep asking for “${i.title}”`,
      body: `${plural(i.demand.tickets, "ticket")} from ${i.demand.clients} clients are linked to it, and it waits for a decision.`,
      because: "tickets the team linked to the idea, each client counted once.",
      actions: [{ label: "Open the idea", go: "ideas", id: i.id }],
    }));
}

// ---------------------------------------------------------------- gathering, per screen

export interface SuggestionServices {
  cards: DeskCards;
  auth?: DeskAuth;
  bills?: DeskBills; expenses?: DeskExpenses; collections?: DeskCollections; statements?: DeskStatements; books?: DeskBooks;
  crm?: DeskCrm; workload?: DeskWorkload; roadmap?: DeskRoadmap; schedule?: DeskSchedule; tickets?: DeskTickets;
  work?: DeskWork; time?: DeskTime; reports?: DeskReports; ideas?: DeskIdeas;
}

/** The screen's own choices the cards follow: the project on Schedule, the week on Timesheets, the dates on Statements, the days on Reports. */
export interface ScreenQuery { project?: string; week?: string; from?: string; to?: string; days?: string }

export class DeskSuggestions {
  constructor(private readonly s: SuggestionServices, private readonly now: () => Date = () => new Date(), private readonly tz: () => string = deskTimeZone) {}

  private today(): string { return localDay(this.now(), this.tz()); }

  /** The cards one screen shows this person: those their role can act on, not dismissed, at most CARDS_PER_SCREEN. */
  async forScreen(by: DeskUser, screen: string, q: ScreenQuery = {}): Promise<Suggestion[]> {
    if (by.kind !== "staff") throw new DeskAuthError("ROLE_NOT_ALLOWED", "Suggestions are for the team.");
    const kinds = SCREEN_CARDS[screen];
    if (!kinds) throw new DeskAuthError("BAD_INPUT", "That screen has no suggestions.");
    const all: Suggestion[] = [];
    for (const kind of kinds) {
      if (!can(by, CARD_NEEDS[kind])) continue;
      all.push(...await this.build(by, kind, screen, q));
    }
    const shown = await this.s.cards.visible(by, all);
    return shown.slice(0, CARDS_PER_SCREEN);
  }

  private memo = new WeakMap<DeskUser, Map<string, Promise<unknown>>>();
  private once<T>(by: DeskUser, name: string, load: () => Promise<T>): Promise<T> {
    let m = this.memo.get(by);
    if (!m) { m = new Map(); this.memo.set(by, m); }
    if (!m.has(name)) m.set(name, load());
    return m.get(name) as Promise<T>;
  }

  private async build(by: DeskUser, kind: SuggestionKind, screen: string, q: ScreenQuery): Promise<Suggestion[]> {
    const s = this.s;
    switch (kind) {
      case "collections-call": {
        if (!s.collections) return [];
        const c = await s.collections.get(by);
        const open = new Map<string, number>();
        if (s.tickets && can(by, "tickets:view_all")) {
          for (const t of await s.tickets.list(by, { view: "open" }) as StaffTicket[]) open.set(t.partyId, (open.get(t.partyId) ?? 0) + 1);
        }
        return collectionsCallCards(c.rows, open);
      }
      case "duplicate-bill":
        return s.bills ? duplicateBillCards((await s.bills.list(by, { view: "all" })).bills) : [];
      case "card-receipt":
        return s.expenses ? cardReceiptCards((await s.expenses.list(by, { view: "all" })).expenses) : [];
      case "spending-up": {
        if (!s.statements) return [];
        const st = await s.statements.get(by, screen === "statements" ? { from: q.from, to: q.to } : {});
        return spendingUpCards(st.profitAndLoss, screen === "books" ? "books" : "statements");
      }
      case "deal-quiet":
        return s.crm ? dealQuietCards((await s.crm.pipeline(by)).deals) : [];
      case "overloaded":
        return s.workload ? overloadedCards(await s.workload.get(by)) : [];
      case "target-missed":
        return s.roadmap ? targetMissedCards((await this.once(by, "roadmap", () => s.roadmap!.get(by))).projects, screen === "projects" ? "projects" : "roadmap") : [];
      case "bill-coding": {
        if (!s.bills) return [];
        const waiting = (await s.bills.list(by, { view: "all" })).bills.filter((b) => b.status === "needs_approval").slice(0, 10);
        if (!waiting.length) return [];
        const details = await Promise.all(waiting.map((b) => s.bills!.get(by, b.id)));
        return billCodingCards(details, await s.bills.suppliers(by));
      }
      case "late-payer":
        return s.books ? latePayerCards((await s.books.listInvoices(by)).invoices, this.today(), screen === "invoices" ? "invoices" : screen === "overview" ? "overview" : "books") : [];
      case "client-quiet":
        return s.auth ? clientQuietCards(await s.auth.listUsers(by), this.today()) : [];
      case "ticket-surge": {
        if (!s.tickets) return [];
        const all = await s.tickets.list(by, { view: "all" }) as StaffTicket[];
        const late = s.collections && can(by, "books:view") ? (await s.collections.get(by)).rows : [];
        return ticketSurgeCards(all, late, this.today());
      }
      case "start-with": {
        if (!s.work || !s.schedule) return [];
        const mine = (await s.work.list(by, { mine: true })).filter((i) => i.status !== "done");
        const projects = [...new Set(mine.map((i) => i.projectId).filter((x): x is string => !!x))];
        const schedules = await Promise.all(projects.map((p) => s.schedule!.get(p, by)));
        return startWithCards(mine, schedules);
      }
      case "usual-day": {
        if (!s.time) return [];
        const today = this.today();
        const ws = weekStartOf(today);
        const dow = daysFrom(ws, today);
        const thisWeek = await s.time.week(by, ws);
        const past: number[] = [];
        for (let w = 1; w <= USUAL_WEEKS; w++) past.push((await s.time.week(by, addDays(ws, -7 * w))).days[dow] ?? 0);
        return usualDayCards(today, thisWeek.days[dow] ?? 0, past);
      }
      case "review-slow": {
        if (!s.reports) return [];
        const r = await s.reports.get(by, { days: q.days });
        return reviewSlowCards(r.delivery, r.window.days);
      }
      case "no-slack": {
        if (!s.schedule || !q.project) return [];
        return noSlackCards(await s.schedule.get(q.project, by));
      }
      case "late-replies":
        return s.tickets ? lateRepliesCards(await s.tickets.list(by, { view: "all" }) as StaffTicket[], this.now(), this.tz()) : [];
      case "over-hours": {
        if (!s.time) return [];
        const a = await s.time.approvals(by, q.week);
        return overHoursCards(a.rows, a.weekStart);
      }
      case "clients-asking":
        return s.ideas ? clientsAskingCards(await s.ideas.list(by, { status: "needs_decision" })) : [];
    }
  }
}
