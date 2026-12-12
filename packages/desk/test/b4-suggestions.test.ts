// B4 slice 2: the data-ready suggestion cards (B3 cards 1, 2, 3, 4, 8, 11 and
// 12, and the eleven extra cards of decision 38). For each card: what it shows
// (its words, from the data behind it), dismissing it (hidden for that person
// until the data behind it changes), and who sees it (only roles that can act
// on it, never a client).

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import {
  CARD_NEEDS, CARDS_PER_SCREEN, DeskAuth, DeskAuthError, DeskBills, DeskCards, DeskCrm, DeskExpenses, DeskSuggestions, SCREEN_CARDS,
  billCodingCards, can, cardReceiptCards, clientQuietCards, clientsAskingCards, collectionsCallCards, createApi, dealQuietCards, duplicateBillCards,
  ensureBooks, ensureDeskApp, hourOf, hourSpan, latePayerCards, lateRepliesCards, listOf, money, noSlackCards, overHoursCards, overloadedCards, parseSkills, skillMatches,
  reviewSlowCards, spendingUpCards, startWithCards, targetMissedCards, ticketSurgeCards, usualDayCards,
  type ApprovalRow, type BillDetail, type BillRow, type CollectionRow, type Deal, type Delivery, type DeskRole, type DeskUser, type DeskUserRow,
  type Expense, type Idea, type InvoiceRow, type ProfitAndLoss, type ProjectSchedule, type RoadmapProject, type StaffTicket, type Suggestion,
  type SuggestionKind, type SuggestionServices, type Supplier, type WorkItem, type Workload,
} from "../src";

const PW = "correct horse battery";
const TODAY = "2026-12-09"; // a Wednesday
const NOW = new Date("2026-12-09T21:00:00Z"); // 3 pm in Chicago
const TZ = "America/Chicago";

// ------------------------------------------------------------------ fixtures

const collectionRow = (o: Partial<CollectionRow> = {}): CollectionRow => ({
  invoiceId: "11111111-1111-4111-8111-111111111111", number: "INV-1029", customerId: "c-summit", customerName: "Summit Realty", dueOn: "2026-11-04",
  owedCents: 390_000, daysLate: 35, bucket: "31_60",
  stepsDone: [{ step: "day_14", on: "2026-11-18", byName: "Sam", note: null }], notes: [], hold: null,
  next: { kind: "due", step: "day_30", label: "Call, then a notice", on: "2026-12-04" }, ...o,
} as CollectionRow);
const billRow = (o: Partial<BillRow> = {}): BillRow => ({
  id: "b-214", number: null, supplierId: "s-dev", supplierName: "Developer 2 contracting", reference: "D2-14", billDate: "2026-12-01", dueOn: "2026-12-22",
  totalCents: 240_000, openCents: 240_000, status: "needs_approval", daysLate: null, paidOn: null, version: 1, enteredBy: "u-sam", enteredByName: "Sam",
  approvedByName: null, sentBackNote: null, approvalTier: "partner", cannotApprove: null,
  duplicates: [{ id: "b-209", number: "BILL-209", reference: "D2-09", supplierName: "Developer 2 contracting", billDate: "2026-11-15", totalCents: 240_000, status: "paid", reason: "Same supplier and amount within 45 days." }],
  ...o,
} as BillRow);
const expense = (o: Partial<Expense> = {}): Expense => ({
  id: "e-lunch", number: null, spenderId: "u-mike", spenderName: "Mike", date: "2026-12-04", description: "Lunch with Acme", accountId: "a-meals", accountName: "Meals",
  amountCents: 6_200, owedCents: 6_200, paidWith: "card", receipt: null, status: "needs_approval", version: 1, enteredByName: "Mike", approvedByName: null,
  sentBackNote: null, cannotApprove: null, miles: null, ...o,
} as Expense);
const pl = (o: Partial<ProfitAndLoss> = {}): ProfitAndLoss => ({
  from: "2026-12-01", to: "2026-12-09", priorFrom: "2026-11-01", priorTo: "2026-11-09", months: [], revenue: [],
  expenses: [
    { accountId: "a-ai", code: "6100", name: "AI usage", cents: 115_000, priorCents: 70_000, months: [] },
    { accountId: "a-host", code: "6200", name: "Hosting and database", cents: 64_000, priorCents: 60_000, months: [] },
    { accountId: "a-soft", code: "6300", name: "Software and other", cents: 111_000, priorCents: 100_000, months: [] },
  ],
  revenueCents: 0, priorRevenueCents: 0, expenseCents: 290_000, priorExpenseCents: 230_000, profitCents: -290_000, priorProfitCents: -230_000, ...o,
});
const deal = (o: Partial<Deal> = {}): Deal => ({
  id: "d-pioneer", company: "Pioneer Oilfield Services", contactName: null, contactEmail: null, source: null, industry: null, users: 4, plan: "Growth",
  monthlyCents: 75_000, currency: "USD", stage: "proposal", odds: 70, score: null, scoreNote: null, ownerId: null, ownerName: null,
  lastContactOn: "2026-11-28", quietDays: 11, lostReason: null, createdAt: "2026-11-01T00:00:00Z", closedAt: null, version: 1, customerId: null, customerName: null, ...o,
} as Deal);
const workload = (devHours = 38): Workload => ({
  today: TODAY, weeks: ["2026-12-07", "2026-12-14"],
  people: [
    { id: "u-d1", name: "Developer 1", role: "member", skills: ["Billing", "ledger"], weeklyHours: 32, unscheduledItems: 0, unscheduledHours: 0, timeOff: [], cells: [
      { weekStart: "2026-12-07", capacityHours: 32, assignedHours: 22, percent: 69, band: "under", items: [] },
      { weekStart: "2026-12-14", capacityHours: 32, assignedHours: 30, percent: 94, band: "full", items: [] }] },
    { id: "u-d2", name: "Developer 2", role: "member", skills: ["Banking"], weeklyHours: 32, unscheduledItems: 0, unscheduledHours: 0, timeOff: [], cells: [
      { weekStart: "2026-12-07", capacityHours: 32, assignedHours: devHours, percent: Math.round((devHours / 32) * 100), band: devHours > 32 ? "over" : "full",
        items: [{ id: "w-pay", number: 30, title: "Pay bills in a batch", hours: 8, project: "Banking ledger" }, { id: "w-print", number: 32, title: "Print remittance advice", hours: devHours - 8, project: null }] },
      { weekStart: "2026-12-14", capacityHours: 32, assignedHours: 12, percent: 38, band: "under", items: [] }] },
    { id: "u-d3", name: "Developer 3", role: "member", skills: ["Roles", "reports"], weeklyHours: 24, unscheduledItems: 0, unscheduledHours: 0, timeOff: [], cells: [
      { weekStart: "2026-12-07", capacityHours: 24, assignedHours: 20, percent: 83, band: "ok", items: [] },
      { weekStart: "2026-12-14", capacityHours: 24, assignedHours: 22, percent: 92, band: "full", items: [] }] },
  ],
});
const roadmapProject = (o: Partial<RoadmapProject> = {}): RoadmapProject => ({
  id: "p-bank", name: "Banking", status: "active", health: "at_risk", ownerName: null, companyName: null, startsOn: "2026-12-01", targetOn: "2027-03-03",
  forecastOn: "2027-03-17", daysLate: 14, because: "Bank feed connection decides the finish; it waits for Statement import.", milestones: [], ...o,
} as RoadmapProject);
const billDetail = (o: Partial<BillDetail> = {}): BillDetail => ({
  ...billRow({ duplicates: [] }), memo: null, posting: [], payments: [], history: [],
  lines: [{ accountId: "a-soft", accountName: "Software and other", description: "Engineering", quantity: "80", unitPrice: "30.00", amountCents: 240_000 }], ...o,
} as BillDetail);
const supplier = (o: Partial<Supplier> = {}): Supplier => ({
  id: "s-dev", name: "Developer 2 contracting", email: null, termsDays: 7, defaultAccountId: "a-dev", defaultAccountName: "Contract developers", version: 1, owedCents: 0, bills: 6, ...o,
} as Supplier);
const invoice = (o: Partial<InvoiceRow> = {}): InvoiceRow => ({
  id: randomUUID(), number: "INV-1000", customerId: "c-harbor", customerName: "Harbor Dental", issuedOn: "2026-09-01", dueOn: "2026-09-15", totalCents: 75_000,
  openCents: 0, status: "paid", daysLate: null, paidOn: "2026-10-04", version: 1, createdBy: "u", createdByName: null, ...o,
} as InvoiceRow);
const harborHistory = (lateBy: number[]) => lateBy.map((d, i) => {
  const due = `2026-0${3 + i}-15`;
  return invoice({ number: `INV-90${i}`, dueOn: due, paidOn: new Date(Date.parse(`${due}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10) });
});
const user = (o: Partial<DeskUserRow> = {}): DeskUserRow => ({
  id: "u-ed", email: "ed@summitrealty.com", name: "Ed Park", kind: "client", role: "client_admin", partyId: "c-summit", status: "active",
  companyName: "Summit Realty", lockedUntil: null, lastSignIn: "2026-11-01T15:00:00Z", createdAt: "2026-06-01T15:00:00Z", ...o,
} as DeskUserRow);
const ticket = (o: Partial<StaffTicket> = {}): StaffTicket => ({
  id: randomUUID(), number: 1, clientNumber: 1, subject: "Cannot download a statement", priority: "medium", status: "open", companyName: "Harbor Dental",
  partyId: "c-harbor", openedBy: "Ken", createdAt: "2026-12-08T15:00:00Z", updatedAt: "2026-12-08T15:00:00Z", resolvedAt: null, assigneeId: null, assigneeName: null,
  replyDueAt: "2026-12-08T23:00:00Z", fixDueAt: "2026-12-11T15:00:00Z", firstResponseAt: "2026-12-08T16:00:00Z", replyOverdue: false, fixOverdue: false, ...o,
} as StaffTicket);
const workItem = (o: Partial<WorkItem> = {}): WorkItem => ({
  id: "w-feed", number: 31, kind: "story", title: "Bank feed connection", description: null, status: "todo", priority: "high", assigneeId: "u-sam", assigneeName: "Sam",
  sprintId: null, sprintName: null, points: 5, ticketId: null, ticketNumber: null, projectId: "p-bank", projectName: "Banking", createdByName: "Mike",
  createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", doneAt: null, ...o,
} as WorkItem);
const schedule = (o: Partial<ProjectSchedule> = {}): ProjectSchedule => {
  const t = (id: string, number: number, title: string, startsOn: string, finishesOn: string, critical: boolean, dependsOn: string[] = [], done = false) =>
    ({ id, number, title, status: done ? "done" : "todo", assigneeName: null, hours: 16, dependsOn, done, estimated: true, days: 2, startsOn, finishesOn, slackDays: critical ? 0 : 3, critical });
  return {
    projectId: "p-docs", projectName: "Documents and payments", today: TODAY, startsOn: "2026-12-01", targetOn: "2027-02-02", baselineReleaseOn: null, shiftDays: 0, because: "",
    releaseOn: "2027-02-02",
    tasks: [
      t("w-done", 27, "Capture bills from email", "2026-12-01", "2026-12-03", true, [], true),
      t("w-feed", 31, "Bank feed connection", "2026-12-10", "2026-12-14", true),
      t("w-pay", 30, "Pay bills in a batch", "2026-12-15", "2026-12-18", true, ["w-feed"]),
      t("w-print", 32, "Print remittance advice", "2026-12-21", "2026-12-22", true, ["w-pay", "w-feed"]),
      t("w-notes", 33, "Write release notes", "2026-12-15", "2026-12-16", false, ["w-feed"]),
    ],
    ...o,
  } as ProjectSchedule;
};
const delivery = (o: Partial<Delivery> = {}): Delivery => ({
  itemsDone: 8, priorItemsDone: 7, pointsDone: 20, priorPointsDone: 18, cycleDays: 3.2, priorCycleDays: 2.7, reviewDays: 2.1, priorReviewDays: 0.8, sprints: [], burndown: null, ...o,
} as Delivery);
const approvalRow = (o: Partial<ApprovalRow> = {}): ApprovalRow => ({
  userId: "u-d2", userName: "Developer 2", role: "member", status: "submitted", minutes: 2_490, productMinutes: 2_100, supportMinutes: 0, internalMinutes: 390,
  costMinor: 0, weeklyHours: 40, submittedAt: "2026-12-05T00:00:00Z", decidedByName: null, mine: false, ...o,
} as ApprovalRow);
const idea = (o: Partial<Idea> = {}): Idea => ({
  id: "i-phone", title: "Approve bills from a phone", problem: "", reach: 5, impact: 4, sure: 4, weeks: 2, status: "needs_decision", score: 40, submittedBy: "u", submittedByName: "Sam",
  createdAt: "2026-11-29T00:00:00Z", decidedByName: null, decidedAt: null, decisionNote: null, workItemNumber: null, demand: { tickets: 6, clients: 3 }, version: 1, tickets: [], ...o,
} as Idea);

const one = (cards: Suggestion[]) => { expect(cards).toHaveLength(1); return cards[0]!; };
const fp = (cards: Suggestion[]) => cards.map((c) => c.fingerprint).join(",");

// ------------------------------------------------------------------ words

describe("card words", () => {
  it("writes money and lists the canvas's way", () => {
    expect(money(240_000)).toBe("$2,400");
    expect(money(6_250)).toBe("$62.50");
    expect(money(-50_000)).toBe("-$500");
    expect(listOf(["A"])).toBe("A");
    expect(listOf(["A", "B"])).toBe("A and B");
    expect(listOf(["A", "B", "C"])).toBe("A, B and C");
    expect(listOf(["A", "B", "C", "D", "E"])).toBe("A, B, C and 2 more");
    expect(hourSpan(12)).toBe("12 and 2 pm");
    expect(hourSpan(9)).toBe("9 and 11 am");
    expect(hourSpan(11)).toBe("11 am and 1 pm");
    expect(hourSpan(23)).toBe("11 pm and 1 am");
    expect(hourOf("2026-12-08T18:30:00Z", TZ)).toBe(12);
  });
});

// ------------------------------------------------------------------ each card: what it shows, and when it changes

describe("B3 card 1: call before the 30-day notice (Collections)", () => {
  it("shows for an invoice whose next step is the 30-day call, naming the days late, open tickets and last reminder", () => {
    const c = one(collectionsCallCards([collectionRow()], new Map([["c-summit", 2]])));
    expect(c.title).toBe("Call Summit Realty before sending the 30-day notice");
    expect(c.body).toBe("Summit Realty is 35 days late with $3,900 owed. A call may save the account; a form letter may not.");
    expect(c.because).toBe("Summit Realty: 35 days late on INV-1029, 2 open tickets, last reminder logged Nov 18.");
    expect(c.actions.map((a) => a.label)).toEqual(["See the invoice", "Open their tickets"]);
    expect(c.key).toBe("collections-call:11111111-1111-4111-8111-111111111111");
  });
  it("doesn't show on hold, before the call is due, or once it is logged", () => {
    expect(collectionsCallCards([collectionRow({ hold: { reason: "x", ticketNumber: 1, byName: null, since: TODAY } })], new Map())).toEqual([]);
    expect(collectionsCallCards([collectionRow({ next: { kind: "upcoming", step: "day_30", label: "", on: "2026-12-20" } })], new Map())).toEqual([]);
    expect(collectionsCallCards([collectionRow({ next: { kind: "due", step: "day_60", label: "", on: TODAY } })], new Map())).toEqual([]);
  });
  it("changes its fingerprint when the amount owed or the tickets change, not as days pass", () => {
    const a = fp(collectionsCallCards([collectionRow()], new Map()));
    expect(fp(collectionsCallCards([collectionRow({ daysLate: 36 })], new Map()))).toBe(a);
    expect(fp(collectionsCallCards([collectionRow({ owedCents: 100 })], new Map()))).not.toBe(a);
    expect(fp(collectionsCallCards([collectionRow()], new Map([["c-summit", 1]])))).not.toBe(a);
  });
});

describe("B3 card 2: possible duplicate bill (Bills, Books, Overview, phone approval)", () => {
  it("shows for a bill waiting for approval that the duplicate check flags", () => {
    const c = one(duplicateBillCards([billRow({ number: "BILL-214" })]));
    expect(c.title).toBe("Possible duplicate bill");
    expect(c.body).toBe("BILL-214 for $2,400 from Developer 2 contracting looks like BILL-209, dated Nov 15, which is already paid.");
    expect(c.because).toBe("same supplier and amount within 45 days.");
    expect(c.actions).toEqual([{ label: "Compare the two", go: "bills", id: "b-214" }]);
  });
  it("names an unnumbered bill by its reference, and skips approved or unflagged bills", () => {
    expect(one(duplicateBillCards([billRow()])).body).toMatch(/^Bill D2-14 for \$2,400/);
    expect(duplicateBillCards([billRow({ status: "to_pay" }), billRow({ id: "b-2", duplicates: [] })])).toEqual([]);
  });
  it("changes when the amount or the matches change", () => {
    const a = fp(duplicateBillCards([billRow()]));
    expect(fp(duplicateBillCards([billRow({ version: 2 })]))).toBe(a);
    expect(fp(duplicateBillCards([billRow({ totalCents: 1 })]))).not.toBe(a);
    expect(fp(duplicateBillCards([billRow({ duplicates: [{ ...billRow().duplicates[0]!, id: "b-other" }] })]))).not.toBe(a);
  });
});

describe("B3 card 3: card charge without a receipt (Expenses)", () => {
  it("names the one charge", () => {
    const c = one(cardReceiptCards([expense(), expense({ id: "e-2", receipt: "hotel.pdf" }), expense({ id: "e-3", paidWith: "own" })]));
    expect(c.title).toBe("One card charge has no receipt");
    expect(c.body).toBe("The $62 Lunch with Acme charge on Dec 4 has no receipt. Charges without one are hard to defend later.");
    expect(c.because).toBe("company card charge with no receipt attached.");
    expect(c.actions).toEqual([{ label: "Open the charge", go: "expenses", id: "e-lunch" }]);
  });
  it("counts several, newest first, and leaves voided ones out", () => {
    const c = one(cardReceiptCards([expense(), expense({ id: "e-new", date: "2026-12-08", amountCents: 1_000, description: "Taxi" }), expense({ id: "e-v", status: "voided" })]));
    expect(c.title).toBe("2 card charges have no receipt");
    expect(c.body).toMatch(/^\$72 in all, the latest \$10 for Taxi on Dec 8\./);
    expect(cardReceiptCards([expense({ status: "voided" })])).toEqual([]);
  });
  it("comes back when another charge goes without a receipt", () => {
    expect(fp(cardReceiptCards([expense()]))).not.toBe(fp(cardReceiptCards([expense(), expense({ id: "e-9" })])));
    expect(fp(cardReceiptCards([expense()]))).toBe(fp(cardReceiptCards([expense({ amountCents: 1 })])));
  });
});

describe("B3 card 4: spending is higher (Statements, Books)", () => {
  it("names the line that moved most and how little the rest moved", () => {
    const c = one(spendingUpCards(pl(), "statements"));
    expect(c.title).toBe("Spending is $600 higher than last month");
    expect(c.body).toBe("$450 of it is AI usage. Everything else moved by $110 or less.");
    expect(c.because).toBe("AI usage is up 64% on last month, from $700 to $1,150.");
    expect(c.actions).toEqual([{ label: "See the AI usage journals", go: "statements", id: "a-ai" }]);
  });
  it("has its Books wording", () => {
    const c = one(spendingUpCards(pl(), "books"));
    expect(c.title).toBe("AI usage is up 64%");
    expect(c.body).toBe("$1,150 so far against $700 last month. Spending in all is $600 higher.");
  });
  it("says 'the period before' for other ranges, and nothing when spending fell", () => {
    expect(one(spendingUpCards(pl({ from: "2026-11-10", to: "2026-12-09", priorFrom: "2026-10-11" }), "statements")).title).toBe("Spending is $600 higher than the period before");
    expect(spendingUpCards(pl({ expenseCents: 200_000 }), "statements")).toEqual([]);
    expect(spendingUpCards(pl({ priorExpenseCents: 0 }), "statements")).toEqual([]);
  });
  it("changes when the amounts change", () => {
    expect(fp(spendingUpCards(pl(), "statements"))).not.toBe(fp(spendingUpCards(pl({ expenseCents: 300_000 }), "statements")));
  });
});

describe("B3 card 8: a deal has gone quiet (Pipeline)", () => {
  it("shows a deal with no contact for 7 days or more, quietest first", () => {
    const cards = dealQuietCards([deal({ id: "d-a", company: "Tulsa Tile", stage: "demo", quietDays: 8, lastContactOn: "2026-12-01" }), deal(), deal({ id: "d-b", quietDays: 6 }), deal({ id: "d-won", stage: "won", quietDays: 30 })]);
    expect(cards.map((c) => c.title)).toEqual(["Pioneer Oilfield Services has gone quiet", "Tulsa Tile has gone quiet"]);
    expect(cards[0]!.body).toBe("No contact for 11 days since the proposal.");
    expect(cards[0]!.because).toBe("last contact Nov 28; a deal is quiet after 7 days with no contact.");
    expect(cards[1]!.body).toBe("No contact for 8 days, in the demo stage.");
    expect(cards[0]!.actions).toEqual([{ label: "Log contact", go: "pipeline", id: "d-pioneer" }]);
  });
  it("comes back after new contact goes quiet again, not as days pass", () => {
    const a = fp(dealQuietCards([deal()]));
    expect(fp(dealQuietCards([deal({ quietDays: 12 })]))).toBe(a);
    expect(fp(dealQuietCards([deal({ lastContactOn: "2026-12-01", quietDays: 8 })]))).not.toBe(a);
  });
});

/** Sets a person's hours in the first week shown, with the percent to match. */
const setWeek = (w: Workload, person: number, assigned: number) => {
  const c = w.people[person]!.cells[0]!;
  c.assignedHours = assigned; c.percent = Math.round((assigned / c.capacityHours) * 100);
  return w;
};

describe("B3 card 11: someone is overloaded (Workload)", () => {
  it("moves the largest item that fits from the first over-capacity week to whoever has the most free hours", () => {
    const c = one(overloadedCards(workload()));
    expect(c.title).toBe("Move Pay bills in a batch to Developer 1");
    expect(c.body).toBe("8 hours the week of Dec 7. Developer 1 has 10 free that week and lists ledger in their skills; Developer 2 is at 119%.");
    expect(c.because).toBe("the workload bands: Developer 2 has 38 of 32 hours assigned the week of Dec 7.");
    expect(c.actions[0]).toEqual({ label: "Move it", post: "/api/work/items/w-pay", body: { assigneeId: "u-d1" }, done: "Moved. TD-30 is with Developer 1 now." });
    expect(c.actions[1]).toEqual({ label: "Open the board", go: "board" });
  });
  it("draws two ways to fix the week (B4 slice 12): move it to the skilled person, or look at the next", () => {
    const fix = one(overloadedCards(setWeek(workload(), 2, 16))).fix!;
    expect(fix).toMatchObject({ week: "2026-12-07", weekLabel: "Dec 7", personId: "u-d2", personName: "Developer 2", itemId: "w-pay", itemNumber: 30 });
    expect(fix.options).toEqual([
      { kind: "move", toId: "u-d1", toName: "Developer 1", hours: 8, skill: "ledger", title: "Move Pay bills in a batch to Developer 1", body: "8 hours. Developer 1 has 10 free and lists ledger in their skills." },
      { kind: "details", toId: "u-d3", toName: "Developer 3", hours: 8, skill: null, title: "Give 8 hours to Developer 3", body: "Developer 3 is at 67% but doesn't list ledger in their skills." },
    ]);
  });
  it("prefers a matching skill over more free hours (decision 41)", () => {
    const w = setWeek(setWeek(workload(), 2, 14), 0, 20); // Developer 3 has 10 free, Developer 1 has 12
    w.people[0]!.skills = [];
    w.people[2]!.skills = ["Ledger"];
    const c = one(overloadedCards(w));
    expect(c.title).toBe("Move Pay bills in a batch to Developer 3");
    expect(c.fix!.options[1]).toMatchObject({ toName: "Developer 1", body: "Developer 1 is at 63% but doesn't list ledger in their skills." });
  });
  it("without skills set, words it by free hours alone", () => {
    const w = setWeek(workload(), 2, 16);
    for (const p of w.people) p.skills = [];
    const c = one(overloadedCards(w));
    expect(c.body).toBe("8 hours the week of Dec 7. Developer 1 has 10 free that week; Developer 2 is at 119%.");
    expect(c.fix!.options.map((o) => o.body)).toEqual(["8 hours. Developer 1 has 10 free that week.", "Developer 3 is at 67%, with 8 free that week."]);
  });
  it("never gives work to a viewer", () => {
    const w = setWeek(workload(), 2, 16);
    w.people[0]!.role = "viewer";
    const c = one(overloadedCards(w));
    expect(c.title).toBe("Move Pay bills in a batch to Developer 3");
    expect(c.fix!.options).toHaveLength(1);
  });
  it("shows nothing when nobody is over, or nobody has the room", () => {
    expect(overloadedCards(workload(30))).toEqual([]);
    const full = workload(38);
    full.people[0]!.cells[0]!.assignedHours = 30;
    full.people[2]!.cells[0]!.assignedHours = 24;
    expect(overloadedCards(full)).toEqual([]);
  });
  it("changes when the hours or the skills change", () => {
    expect(fp(overloadedCards(workload(38)))).not.toBe(fp(overloadedCards(workload(39))));
    const w = workload();
    w.people[0]!.skills = [];
    expect(fp(overloadedCards(workload()))).not.toBe(fp(overloadedCards(w)));
  });
});

describe("skills (decision 41)", () => {
  it("reads a comma list or an array: trimmed, repeats dropped ignoring case, at most six", () => {
    expect(parseSkills(" Billing,  ledger ,billing,, ")).toEqual(["Billing", "ledger"]);
    expect(parseSkills(["Roles", "  reports  "])).toEqual(["Roles", "reports"]);
    expect(parseSkills(null)).toEqual([]);
    expect(() => parseSkills("a,b,c,d,e,f,g")).toThrow(/At most 6 skills/);
    expect(() => parseSkills("x".repeat(31))).toThrow(/30 characters/);
    expect(() => parseSkills([1])).toThrow(/text/);
    expect(() => parseSkills(5)).toThrow(/list/);
  });
  it("matches a skill at the start of a word in the title or the project's name", () => {
    expect(skillMatches("ledger", { title: "Ledger posting", project: null })).toBe(true);
    expect(skillMatches("bank", { title: "Statement import", project: "Banking" })).toBe(true);
    expect(skillMatches("ledger", { title: "Subledger totals", project: "Docs" })).toBe(false);
    expect(skillMatches("c++", { title: "Port the c++ parser", project: null })).toBe(true);
  });
});

describe("B3 card 12: a target will be missed (Roadmap, Overview, Projects)", () => {
  it("shows each project forecast past its target, latest first", () => {
    const cards = targetMissedCards([roadmapProject({ id: "p-pilot", name: "Partner pilot", daysLate: 3, forecastOn: "2026-12-23", targetOn: "2026-12-20" }), roadmapProject(), roadmapProject({ id: "p-ok", daysLate: 0 })], "roadmap");
    expect(cards.map((c) => c.title)).toEqual(["Banking lands 14 days late as things stand", "Partner pilot lands 3 days late as things stand"]);
    expect(cards[0]!.body).toBe("The schedule forecasts Mar 17 against the Mar 3 target.");
    expect(cards[0]!.because).toBe("bank feed connection decides the finish; it waits for Statement import.");
    expect(cards[0]!.actions).toEqual([{ label: "Open the schedule", go: "schedule", id: "p-bank" }, { label: "Rebalance workload", go: "workload" }]);
  });
  it("has the Projects wording", () => {
    expect(one(targetMissedCards([roadmapProject()], "projects")).title).toBe("Banking is forecast for Mar 17, 14 days after the target");
  });
  it("changes when the forecast moves", () => {
    expect(fp(targetMissedCards([roadmapProject()], "roadmap"))).not.toBe(fp(targetMissedCards([roadmapProject({ forecastOn: "2027-03-18", daysLate: 15 })], "roadmap")));
  });
});

describe("extra: suggested coding (Bills)", () => {
  it("suggests the supplier's usual account for a bill coded elsewhere", () => {
    const c = one(billCodingCards([billDetail({ number: "BILL-214" })], [supplier()]));
    expect(c.title).toBe("Suggested coding");
    expect(c.body).toBe("Contract developers for BILL-214. It is coded to Software and other.");
    expect(c.because).toBe("Contract developers is the usual account set for Developer 2 contracting.");
    expect(c.actions).toEqual([{ label: "Change the coding", go: "bills", id: "b-214" }]);
  });
  it("says nothing when the coding matches, the supplier has no usual account, or the bill is approved", () => {
    expect(billCodingCards([billDetail({ lines: [{ ...billDetail().lines[0]!, accountId: "a-dev" }] })], [supplier()])).toEqual([]);
    expect(billCodingCards([billDetail()], [supplier({ defaultAccountId: null, defaultAccountName: null })])).toEqual([]);
    expect(billCodingCards([billDetail({ status: "to_pay" })], [supplier()])).toEqual([]);
  });
  it("comes back once the bill is edited", () => {
    expect(fp(billCodingCards([billDetail()], [supplier()]))).not.toBe(fp(billCodingCards([billDetail({ version: 2 })], [supplier()])));
  });
});

describe("extra: will likely pay late (Books, Invoices, Overview)", () => {
  const open = (o: Partial<InvoiceRow> = {}) => invoice({ number: "INV-1006", status: "late", paidOn: null, openCents: 210_000, issuedOn: "2026-11-12", dueOn: "2026-11-27", ...o });
  it("needs three paid invoices averaging a week late, and words each screen its own way", () => {
    const list = [...harborHistory([18, 20, 19]), open()];
    const books = one(latePayerCards(list, TODAY, "books"));
    expect(books.title).toBe("Harbor Dental will likely pay late");
    expect(books.body).toBe("INV-1006 is 12 days overdue. Their usual is 19 days late.");
    expect(books.because).toBe("the last 3 invoices they paid averaged 19 days late.");
    expect(books.actions).toEqual([{ label: "Send a reminder", go: "collections" }]);
    const inv = one(latePayerCards(list, TODAY, "invoices"));
    expect(inv.title).toBe("Remind Harbor Dental about INV-1006 today");
    expect(inv.body).toBe("It is 12 days overdue. They usually pay 19 days late.");
    const ov = one(latePayerCards([...harborHistory([18, 20, 19]), open({ status: "owed", dueOn: "2026-12-20" })], TODAY, "overview"));
    expect(ov.title).toBe("Harbor Dental will probably pay late");
    expect(ov.body).toBe("INV-1006 is due Dec 20. They usually pay 19 days after the due date.");
  });
  it("says nothing for prompt payers, short histories, or nothing owed", () => {
    expect(latePayerCards([...harborHistory([1, 2, 3]), open()], TODAY, "books")).toEqual([]);
    expect(latePayerCards([...harborHistory([20, 20]), open()], TODAY, "books")).toEqual([]);
    expect(latePayerCards(harborHistory([20, 20, 20]), TODAY, "books")).toEqual([]);
  });
  it("changes when another payment comes in", () => {
    const a = fp(latePayerCards([...harborHistory([18, 20, 19]), open()], TODAY, "books"));
    expect(fp(latePayerCards([...harborHistory([18, 20, 19, 30]), open()], TODAY, "books"))).not.toBe(a);
  });
});

describe("extra: a client hasn't signed in (Client access)", () => {
  it("names a login quiet for 30 days and whether it is the company's only admin", () => {
    const c = one(clientQuietCards([user(), user({ id: "u-dana", name: "Dana", partyId: "c-acme", companyName: "Acme", lastSignIn: "2026-12-08T15:00:00Z" })], TODAY));
    expect(c.title).toBe("Ed Park at Summit Realty has not signed in for 38 days");
    expect(c.body).toBe("Their last sign-in was Nov 1. They are Summit Realty's only admin login.");
    expect(c.because).toBe("the last sign-in date in the sign-in log.");
    expect(c.actions).toEqual([{ label: "Open Summit Realty", go: "customers" }]);
  });
  it("names a login never used after two weeks, and skips staff and disabled logins", () => {
    const c = one(clientQuietCards([user({ role: "client_user", lastSignIn: null, createdAt: "2026-11-20T15:00:00Z" }), user({ id: "s", kind: "staff", role: "member" }), user({ id: "d", status: "disabled" })], TODAY));
    expect(c.title).toBe("Ed Park at Summit Realty has never signed in");
    expect(c.body).toBe("Their login was made Nov 20, 19 days ago.");
    expect(clientQuietCards([user({ lastSignIn: null, createdAt: "2026-12-01T15:00:00Z" })], TODAY)).toEqual([]);
  });
  it("comes back after a new sign-in goes quiet again", () => {
    expect(fp(clientQuietCards([user()], TODAY))).not.toBe(fp(clientQuietCards([user({ lastSignIn: "2026-11-02T15:00:00Z" })], "2026-12-10")));
  });
});

describe("extra: a company opened many tickets (Customers, Tickets)", () => {
  const week = [ticket(), ticket({ createdAt: "2026-12-07T15:00:00Z" }), ticket({ createdAt: "2026-12-04T15:00:00Z" })];
  it("shows three or more this week against a quieter usual, with what they owe", () => {
    const c = one(ticketSurgeCards([...week, ticket({ createdAt: "2026-10-01T15:00:00Z" }), ticket({ createdAt: "2026-11-01T15:00:00Z" })],
      [collectionRow({ customerId: "c-harbor", number: "INV-1006", daysLate: 12 })], TODAY));
    expect(c.title).toBe("Harbor Dental opened 3 tickets this week");
    expect(c.body).toBe("Their usual is about one a month. INV-1006 is 12 days late.");
    expect(c.because).toBe("tickets opened in the last 7 days against the 12 weeks before, and what they owe.");
  });
  it("is quiet for a company that always opens that many", () => {
    const busy = Array.from({ length: 36 }, (_, i) => ticket({ createdAt: new Date(Date.parse("2026-11-30T15:00:00Z") - i * 2 * 86_400_000).toISOString() }));
    expect(ticketSurgeCards([...week, ...busy], [], TODAY)).toEqual([]);
    expect(ticketSurgeCards(week.slice(0, 2), [], TODAY)).toEqual([]);
  });
  it("changes with another ticket", () => {
    expect(fp(ticketSurgeCards(week, [], TODAY))).not.toBe(fp(ticketSurgeCards([...week, ticket()], [], TODAY)));
  });
});

describe("extra: start with (phone My tasks)", () => {
  it("picks the person's critical item that holds up the most open tasks", () => {
    const c = one(startWithCards([workItem(), workItem({ id: "w-notes", number: 33, title: "Write release notes" })], [schedule()]));
    expect(c.title).toBe("Start with Bank feed connection");
    expect(c.body).toBe("It holds up 3 other tasks, and Documents and payments slips a day for every day it waits.");
    expect(c.because).toBe("TD-31 is on the critical path.");
    expect(c.phoneOnly).toBe(true);
  });
  it("says nothing when the person holds nothing critical", () => {
    expect(startWithCards([workItem({ id: "w-notes" })], [schedule()])).toEqual([]);
  });
});

describe("extra: you usually log this day (phone timer)", () => {
  it("shows the hours missing against the usual for today's weekday", () => {
    const c = one(usualDayCards(TODAY, 120, [300, 0, 330, 300, 270, 300]));
    expect(c.title).toBe("You usually log Wednesdays");
    expect(c.body).toBe("3 h are missing for Wednesday so far.");
    expect(c.because).toBe("your last 6 weeks: Wednesdays averaged 5 h in the 5 weeks you logged them.");
    expect(c.phoneOnly).toBe(true);
  });
  it("says nothing on a weekend, with too little history, or when the day is logged", () => {
    expect(usualDayCards("2026-12-12", 0, [300, 300, 300, 300, 300, 300])).toEqual([]);
    expect(usualDayCards(TODAY, 0, [300, 300, 300, 0, 0, 0])).toEqual([]);
    expect(usualDayCards(TODAY, 270, [300, 300, 300, 300, 300, 300])).toEqual([]);
  });
  it("is dismissed for the day", () => {
    expect(fp(usualDayCards(TODAY, 0, [300, 300, 300, 300, 300, 300]))).toBe(fp(usualDayCards(TODAY, 60, [300, 300, 300, 300, 300, 300])));
    expect(fp(usualDayCards(TODAY, 0, [300, 300, 300, 300, 300, 300]))).not.toBe(fp(usualDayCards("2026-12-16", 0, [300, 300, 300, 300, 300, 300])));
  });
});

describe("extra: review is slow (Reports)", () => {
  it("shows when cycle time and time in review both grew", () => {
    const c = one(reviewSlowCards(delivery(), 30));
    expect(c.title).toBe("Cycle time is up because review is slow");
    expect(c.body).toBe("Cards wait 2.1 days in review, up from 0.8. Median cycle time is 3.2 days, up from 2.7.");
    expect(c.because).toBe("time in review grew by 1.3 days while cycle time grew by 0.5, last 30 days against the 30 before.");
  });
  it("says nothing when cycle time fell, review barely moved, or there is no data", () => {
    expect(reviewSlowCards(delivery({ cycleDays: 2 }), 30)).toEqual([]);
    expect(reviewSlowCards(delivery({ reviewDays: 1 }), 30)).toEqual([]);
    expect(reviewSlowCards(delivery({ priorReviewDays: null }), 30)).toEqual([]);
  });
  it("changes with the numbers", () => {
    expect(fp(reviewSlowCards(delivery(), 30))).not.toBe(fp(reviewSlowCards(delivery({ reviewDays: 2.5 }), 30)));
  });
});

describe("extra: no slack on the orange path (Schedule)", () => {
  it("names the open critical tasks and the release, without a percent sure", () => {
    const c = one(noSlackCards(schedule()));
    expect(c.title).toBe("No slack on the orange path");
    expect(c.body).toBe("Bank feed connection, Pay bills in a batch and Print remittance advice run back to back. Release is Feb 2.");
    expect(c.because).toBe("each task starts the day the one before ends.");
    expect(`${c.title} ${c.body} ${c.because}`).not.toMatch(/%/);
  });
  it("says nothing with one critical task left, and changes when the release moves", () => {
    const s = schedule();
    expect(noSlackCards({ ...s, tasks: s.tasks.filter((t) => t.id !== "w-pay" && t.id !== "w-print") })).toEqual([]);
    expect(fp(noSlackCards(s))).not.toBe(fp(noSlackCards({ ...s, releaseOn: "2027-02-05" })));
  });
});

describe("extra: when replies are missed (Targets)", () => {
  // 18:xx UTC is noon in Chicago in December.
  const late = (h: string, o: Partial<StaffTicket> = {}) => ticket({ createdAt: `2026-12-0${h}`, replyDueAt: "2026-12-01T00:00:00Z", firstResponseAt: "2026-12-08T00:00:00Z", ...o });
  it("names the two hours most late first replies came in", () => {
    const tickets = [late("1T18:10:00Z"), late("2T19:40:00Z"), late("3T18:30:00Z"), late("4T14:00:00Z"), ticket()];
    const c = one(lateRepliesCards(tickets, NOW, TZ));
    expect(c.title).toBe("Most missed replies happen between 12 and 2 pm");
    expect(c.body).toBe("3 of the 4 late first replies in the last 30 days were on tickets that came in then.");
    expect(c.because).toBe("first replies past their target, by the hour the ticket came in, last 30 days.");
  });
  it("counts an unanswered ticket past its target as late, and says nothing without a pattern", () => {
    const noReply = (h: string) => late(h, { firstResponseAt: null });
    expect(one(lateRepliesCards([noReply("1T18:10:00Z"), noReply("2T18:40:00Z"), noReply("3T15:00:00Z")], NOW, TZ)).body).toMatch(/^2 of the 3/);
    expect(lateRepliesCards([late("1T14:00:00Z"), late("2T17:00:00Z"), late("3T21:00:00Z"), late("4T23:00:00Z")], NOW, TZ)).toEqual([]);
    expect(lateRepliesCards([late("1T18:00:00Z"), late("2T18:00:00Z")], NOW, TZ)).toEqual([]);
  });
});

describe("extra: logged over weekly hours (Timesheets)", () => {
  it("shows a submitted sheet over the person's weekly hours, never the approver's own", () => {
    const c = one(overHoursCards([approvalRow(), approvalRow({ userId: "u-me", mine: true }), approvalRow({ userId: "u-ok", minutes: 2_400 }), approvalRow({ userId: "u-open", status: "open" })], "2026-11-30"));
    expect(c.title).toBe("Developer 2 logged 1.5 hours over 40");
    expect(c.body).toBe("41.5 h in the week of Nov 30. Look at the week before approving it.");
    expect(c.because).toBe("their submitted timesheet against the 40 weekly hours set in Workload.");
    expect(c.actions).toEqual([{ label: "Review", go: "timesheets", id: "u-d2" }]);
    expect(`${c.title} ${c.body} ${c.because}`).not.toMatch(/payables/);
  });
  it("changes when the hours change", () => {
    expect(fp(overHoursCards([approvalRow()], "2026-11-30"))).not.toBe(fp(overHoursCards([approvalRow({ minutes: 2_500 })], "2026-11-30")));
  });
});

describe("extra: clients keep asking (Overview)", () => {
  it("names the idea waiting for a decision with the most linked tickets from two or more clients", () => {
    const c = one(clientsAskingCards([idea({ id: "i-2", title: "Statements", demand: { tickets: 4, clients: 2 } }), idea(), idea({ id: "i-1", demand: { tickets: 9, clients: 1 } })]));
    expect(c.title).toBe("Clients keep asking for “Approve bills from a phone”");
    expect(c.body).toBe("6 tickets from 3 clients are linked to it, and it waits for a decision.");
    expect(c.because).toBe("tickets the team linked to the idea, each client counted once.");
    expect(c.actions).toEqual([{ label: "Open the idea", go: "ideas", id: "i-phone" }]);
  });
  it("says nothing for decided ideas, and changes with another ticket", () => {
    expect(clientsAskingCards([idea({ status: "approved" })])).toEqual([]);
    expect(fp(clientsAskingCards([idea()]))).not.toBe(fp(clientsAskingCards([idea({ demand: { tickets: 7, clients: 3 } })])));
  });
});

// ------------------------------------------------------------------ who sees which card (B3 rule 5)

describe("who sees each card", () => {
  const roles: DeskRole[] = ["owner", "partner", "member", "viewer"];
  const sees = (kind: SuggestionKind) => roles.filter((role) => can({ kind: "staff", role, partyId: null }, CARD_NEEDS[kind]));
  it("gives each card to the roles that can act on it", () => {
    expect(sees("duplicate-bill")).toEqual(["owner", "partner", "member"]);
    expect(sees("collections-call")).toEqual(["owner", "partner", "member"]);
    expect(sees("card-receipt")).toEqual(["owner", "partner", "member"]);
    expect(sees("spending-up")).toEqual(["owner", "partner", "member", "viewer"]);
    expect(sees("deal-quiet")).toEqual(["owner", "partner", "member"]);
    expect(sees("overloaded")).toEqual(["owner", "partner", "member"]);
    expect(sees("target-missed")).toEqual(["owner", "partner", "member"]);
    expect(sees("bill-coding")).toEqual(["owner", "partner", "member"]);
    expect(sees("late-payer")).toEqual(["owner", "partner", "member"]);
    expect(sees("client-quiet")).toEqual(["owner"]);
    expect(sees("ticket-surge")).toEqual(["owner", "partner", "member"]);
    expect(sees("start-with")).toEqual(["owner", "partner", "member"]);
    expect(sees("usual-day")).toEqual(["owner", "partner", "member"]);
    expect(sees("review-slow")).toEqual(["owner", "partner", "member"]);
    expect(sees("no-slack")).toEqual(["owner", "partner", "member"]);
    expect(sees("late-replies")).toEqual(["owner", "partner", "member"]);
    expect(sees("over-hours")).toEqual(["owner", "partner"]);
    expect(sees("clients-asking")).toEqual(["owner", "partner"]);
  });
  it("puts every card on at least one screen", () => {
    const placed = new Set(Object.values(SCREEN_CARDS).flat());
    expect([...placed].sort()).toEqual(Object.keys(CARD_NEEDS).sort());
  });
});

// ------------------------------------------------------------------ per screen, with dismissals in the database

describe.skipIf(!DATABASE_URL)("suggestion cards per screen, B4 slice 2", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let cards: DeskCards;
  let owner: DeskUser, partner: DeskUser, member: DeskUser, viewer: DeskUser, jo: DeskUser;
  const people = () => ({ owner, partner, member, viewer });

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    cards = new DeskCards(db.pool, org.orgId);
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    partner = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    member = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    viewer = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    const acme = randomUUID();
    const r = await org.commands.execute({ key: "c-acme", principalId: org.ids.michael!, command: { type: "party.create", party: { id: acme, name: "Acme", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  /**
   * Each card on its screen, from stand-in services whose data a test can
   * change: `make` builds the services from the current data, `change` moves
   * the data behind the card.
   */
  interface Case { kind: SuggestionKind; screen: string; q?: Record<string, string>; make: () => Partial<SuggestionServices>; change: () => void }
  function cases(): Case[] {
    let coll = [collectionRow()];
    let bills = [billRow()];
    let exps = [expense()];
    let stmt = pl();
    let deals = [deal()];
    let load = workload(38);
    let road = [roadmapProject()];
    let details = [billDetail()];
    let invs = [...harborHistory([18, 20, 19]), invoice({ number: "INV-1006", status: "late", paidOn: null, openCents: 210_000, dueOn: "2026-11-27" })];
    let users = [user()];
    let tix = [ticket(), ticket({ createdAt: "2026-12-07T15:00:00Z" }), ticket({ createdAt: "2026-12-05T15:00:00Z" })];
    let sched = schedule();
    let weekDays = 120;
    let deliv = delivery();
    let approvals = [approvalRow()];
    let ideas = [idea()];
    const late = (h: string, i: number) => ticket({ id: `late-${i}`, createdAt: `2026-12-0${h}`, replyDueAt: "2026-12-01T00:00:00Z", firstResponseAt: "2026-12-08T00:00:00Z" });
    let lateTix = [late("1T18:10:00Z", 1), late("2T18:40:00Z", 2), late("3T18:30:00Z", 3)];
    const S = <T>(o: T) => o as never;
    return [
      { kind: "collections-call", screen: "collections", make: () => ({ collections: S({ get: async () => ({ rows: coll }) }) }), change: () => { coll = [collectionRow({ owedCents: 1 })]; } },
      { kind: "duplicate-bill", screen: "bills", make: () => ({ bills: S({ list: async () => ({ bills }), get: async () => billDetail({ lines: [] }), suppliers: async () => [] }) }), change: () => { bills = [billRow({ totalCents: 240_001 })]; } },
      { kind: "card-receipt", screen: "expenses", make: () => ({ expenses: S({ list: async () => ({ expenses: exps }) }) }), change: () => { exps = [expense(), expense({ id: "e-2" })]; } },
      { kind: "spending-up", screen: "statements", make: () => ({ statements: S({ get: async () => ({ profitAndLoss: stmt }) }) }), change: () => { stmt = pl({ expenseCents: 300_000 }); } },
      { kind: "deal-quiet", screen: "pipeline", make: () => ({ crm: S({ pipeline: async () => ({ deals }) }) }), change: () => { deals = [deal({ lastContactOn: "2026-12-01", quietDays: 8 })]; } },
      { kind: "overloaded", screen: "workload", make: () => ({ workload: S({ get: async () => load }) }), change: () => { load = workload(39); } },
      { kind: "target-missed", screen: "roadmap", make: () => ({ roadmap: S({ get: async () => ({ projects: road }) }) }), change: () => { road = [roadmapProject({ forecastOn: "2027-03-20", daysLate: 17 })]; } },
      { kind: "bill-coding", screen: "bills", make: () => ({ bills: S({ list: async () => ({ bills: [billRow({ duplicates: [] })] }), get: async () => details[0], suppliers: async () => [supplier()] }) }), change: () => { details = [billDetail({ version: 3 })]; } },
      { kind: "late-payer", screen: "invoices", make: () => ({ books: S({ listInvoices: async () => ({ invoices: invs }) }) }), change: () => { invs = [...invs, invoice({ number: "INV-905", dueOn: "2026-08-15", paidOn: "2026-09-20" })]; } },
      { kind: "client-quiet", screen: "client-access", make: () => ({ auth: S({ listUsers: async () => users }) }), change: () => { users = [user({ lastSignIn: "2026-11-05T15:00:00Z" })]; } },
      { kind: "ticket-surge", screen: "tickets", make: () => ({ tickets: S({ list: async () => tix }) }), change: () => { tix = [...tix, ticket()]; } },
      { kind: "start-with", screen: "my-tasks", make: () => ({ work: S({ list: async () => [workItem()] }), schedule: S({ get: async () => sched }) }), change: () => { sched = schedule({ releaseOn: "2027-02-09" }); } },
      { kind: "usual-day", screen: "time", make: () => ({ time: S({ week: async (_by: unknown, ws: string) => ({ days: Array(7).fill(ws === "2026-12-07" ? weekDays : 300) }) }) }), change: () => { weekDays = 0; } },
      { kind: "review-slow", screen: "reports", q: { days: "30" }, make: () => ({ reports: S({ get: async () => ({ delivery: deliv, window: { days: 30 } }) }) }), change: () => { deliv = delivery({ reviewDays: 2.6 }); } },
      { kind: "no-slack", screen: "schedule", q: { project: "p-docs" }, make: () => ({ schedule: S({ get: async () => sched }) }), change: () => { sched = schedule({ releaseOn: "2027-02-12" }); } },
      { kind: "late-replies", screen: "targets", make: () => ({ tickets: S({ list: async () => lateTix }) }), change: () => { lateTix = [...lateTix, late("4T19:10:00Z", 4)]; } },
      { kind: "over-hours", screen: "timesheets", q: { week: "2026-11-30" }, make: () => ({ time: S({ approvals: async () => ({ rows: approvals, weekStart: "2026-11-30" }) }) }), change: () => { approvals = [approvalRow({ minutes: 2_550 })]; } },
      { kind: "clients-asking", screen: "overview", make: () => ({ ideas: S({ list: async () => ideas }) }), change: () => { ideas = [idea({ demand: { tickets: 7, clients: 3 } })]; } },
    ].map((c) => c as Case);
  }
  const suggestionsFor = (c: Case, now = NOW) => new DeskSuggestions({ cards, ...c.make() }, () => now, () => TZ);

  for (const c of cases()) {
    it(`${c.kind}: shown on ${c.screen} to the roles that can act on it, hidden once dismissed, back when its data changes`, async () => {
      const kase = cases().find((x) => x.kind === c.kind)!;
      const s = () => suggestionsFor(kase);
      const mine = async (by: DeskUser) => (await s().forScreen(by, kase.screen, kase.q)).filter((x) => x.kind === kase.kind);

      // Who sees it.
      for (const [name, by] of Object.entries(people())) {
        const expected = can(by, CARD_NEEDS[kase.kind]);
        expect((await mine(by)).length > 0, `${name} ${expected ? "sees" : "doesn't see"} ${kase.kind}`).toBe(expected);
      }
      expect(await s().forScreen(jo, kase.screen, kase.q).then(() => "shown", (e: unknown) => (e instanceof DeskAuthError ? e.code : String(e)))).toBe("ROLE_NOT_ALLOWED");

      // Dismissed: gone for that person, still there for anyone else who can act.
      const who = can(member, CARD_NEEDS[kase.kind]) ? member : owner;
      const other = who === member ? partner : null;
      const [card] = await mine(who);
      await cards.dismiss(who, { key: card!.key, fingerprint: card!.fingerprint });
      expect(await mine(who)).toEqual([]);
      if (other) expect((await mine(other)).map((x) => x.key)).toContain(card!.key);
      // Asked again, unchanged data stays dismissed.
      expect(await mine(who)).toEqual([]);

      // The data behind it changes: it comes back, with a new fingerprint.
      if (kase.kind === "usual-day") {
        const tomorrow = new Date("2026-12-10T21:00:00Z");
        const back = (await suggestionsFor(kase, tomorrow).forScreen(who, kase.screen, kase.q)).filter((x) => x.kind === kase.kind);
        expect(back).toHaveLength(1);
        expect(back[0]!.title).toBe("You usually log Thursdays");
        return;
      }
      kase.change();
      const back = await mine(who);
      expect(back.length).toBeGreaterThan(0);
      expect(back.find((x) => x.key === card!.key)?.fingerprint ?? back[0]!.fingerprint).not.toBe(card!.fingerprint);
    });
  }

  it("shows at most three cards on a screen, and refuses an unknown screen", async () => {
    const S = <T>(o: T) => o as never;
    const many = Array.from({ length: 5 }, (_, i) => deal({ id: `d-${i}`, company: `Company ${i}` }));
    const s = new DeskSuggestions({ cards, crm: S({ pipeline: async () => ({ deals: many }) }) }, () => NOW, () => TZ);
    expect(await s.forScreen(partner, "pipeline")).toHaveLength(CARDS_PER_SCREEN);
    await expect(s.forScreen(partner, "nowhere")).rejects.toMatchObject({ code: "BAD_INPUT" });
  });

  it("serves a screen's cards over the API from the real bills, expenses and pipeline, to the team only", async () => {
    const clock = () => new Date("2026-12-09T15:00:00Z");
    const link = { store: org.store, commands: org.commands };
    await ensureDeskApp(link);
    await ensureBooks(link, db.pool, org.orgId, "2026-12-09");
    const bills = new DeskBills(db.pool, org.orgId, link, clock);
    const expenses = new DeskExpenses(db.pool, org.orgId, link, clock);
    const crm = new DeskCrm(db.pool, org.orgId, clock);
    const suggestions = new DeskSuggestions({ cards, bills, expenses, crm }, clock, () => TZ);
    const books = await import("../src").then((m) => new m.DeskBooks(db.pool, org.orgId, link));
    const acct = Object.fromEntries((await books.accounts(owner)).expense.map((a) => [a.name, a.id]));
    const dev = (await bills.addSupplier(owner, { id: randomUUID(), name: "Developer 2 contracting", defaultAccountId: acct["Contract developers"] })).id;
    const line = [{ accountId: acct["Contract developers"], description: "Engineering", quantity: "80", unitPrice: "30.00" }];
    const first = await bills.enter(member, { id: randomUUID(), supplierId: dev, reference: "D2-09", billDate: "2026-11-15", dueOn: "2026-11-22", lines: line });
    await bills.approve(partner, first.id, { expectedVersion: first.version });
    const second = await bills.enter(member, { id: randomUUID(), supplierId: dev, reference: "D2-14", billDate: "2026-12-01", dueOn: "2026-12-08", lines: line });
    await expenses.add(owner, { id: randomUUID(), spenderId: owner.id, paidWith: "card", date: "2026-12-04", accountId: acct["Meals"] ?? acct["Contract developers"], description: "Lunch with Acme", amountCents: 6_200 });
    await crm.create(member, { id: randomUUID(), company: "Pioneer Oilfield Services", plan: "Growth", monthlyCents: 75_000, lastContactOn: "2026-11-28" });

    const api = createApi(auth, { secureCookies: false }, { cards, suggestions });
    const session = async (email: string) => {
      const login = await api({ method: "POST", path: "/api/sign-in", body: { email, password: PW }, headers: { host: "x", "content-type": "application/json" } });
      const cookie = (login.headers["set-cookie"] ?? "").split(";")[0]!;
      return (screen: string) => api({ method: "GET", path: "/api/cards", query: { screen }, body: undefined, headers: { host: "x", cookie } });
    };
    const sam = await session("sam@taper.example");
    const b = await sam("bills");
    expect(b.status).toBe(200);
    const dup = (b.body as { cards: Suggestion[] }).cards.find((x) => x.kind === "duplicate-bill")!;
    expect(dup.body).toMatch(/^Bill D2-14 for \$2,400 from Developer 2 contracting looks like BILL-\d+, dated Nov 15, which is already approved\.$/);
    expect(dup.actions).toEqual([{ label: "Compare the two", go: "bills", id: second.id }]);
    expect(((await sam("expenses")).body as { cards: Suggestion[] }).cards.map((x) => x.title)).toEqual(["One card charge has no receipt"]);
    expect(((await sam("pipeline")).body as { cards: Suggestion[] }).cards.map((x) => x.title)).toEqual(["Pioneer Oilfield Services has gone quiet"]);

    const val = await session("val@taper.example");
    expect(((await val("bills")).body as { cards: Suggestion[] }).cards).toEqual([]);
    expect((await sam("nowhere")).status).toBe(400);
    const client = await session("jo@acme.example");
    expect((await client("bills")).status).toBe(403);
  });
});
