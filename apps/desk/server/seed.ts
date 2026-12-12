// Example data for trying Taper Desk, the same shape as the mockups: one
// organization, an owner, a few team members, 12 customer companies and 8
// client logins. Every password here is the example password below. This is
// for a development or staging database only; never run it against real data.
//
//   DATABASE_URL=<owner login> pnpm --filter @flexy/desk-app exec tsx server/seed.ts
//
// It prints the organization ID to use as DESK_ORG_ID.

import { randomUUID } from "node:crypto";
import pg from "pg";
import { CommandEngine } from "@flexy/ledger";
import { createOrganization, type SqlPool } from "@flexy/db";
import { localDay, DeskAuth, DeskBills, DeskCustomers, DeskBooks, DeskCollections, DeskExpenses, DeskSettings, ensureBooks, ensureDeskApp, DeskTickets, DeskMilestones, DeskProjects, DeskSchedule, DeskTime, DeskCrm, DeskIdeas, DeskUpdates, DeskWork, DeskWorkload, type DeskRole, type DeskUser, type Priority } from "@flexy/desk";

const EXAMPLE_PASSWORD = "example-password-123";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL.");
const pool = new pg.Pool({ connectionString: url }) as unknown as SqlPool & { end(): Promise<void> };

const COMPANIES = [
  "Acme Corp", "Globex", "Initech", "Umbrella Ltd", "Hooli", "Stark Supply",
  "Wayne Freight", "Wonka Foods", "Cyberdyne", "Soylent", "Tyrell Labs", "Oscorp",
];
const TEAM: [string, string, DeskRole][] = [
  ["mike@taper.example", "Mike Owner", "owner"],
  ["priya@taper.example", "Priya Partner", "partner"],
  ["sam@taper.example", "Sam Member", "member"],
  ["val@taper.example", "Val Viewer", "viewer"],
];
// Eight client logins across the first five companies.
const CLIENTS: [string, string, DeskRole, number][] = [
  ["jo@acme.example", "Jo Park", "client_admin", 0], ["ann@acme.example", "Ann Lee", "client_user", 0],
  ["bob@globex.example", "Bob Reyes", "client_admin", 1], ["cat@globex.example", "Cat Wu", "client_viewer", 1],
  ["dan@initech.example", "Dan Ortiz", "client_admin", 2], ["eve@umbrella.example", "Eve Stone", "client_user", 3],
  ["fay@hooli.example", "Fay Kim", "client_admin", 4], ["gus@hooli.example", "Gus Hall", "client_user", 4],
];

const created = await createOrganization(pool, { name: "Taper", reportingCurrency: "USD", owner: { name: "Setup" } });
const commands = new CommandEngine(created.store);
let n = 0;
const run = async (command: Parameters<CommandEngine["execute"]>[0]["command"]) => {
  const r = await commands.execute({ key: `seed-${n++}`, principalId: created.ownerId, command });
  if (r.status !== "done") throw new Error(`Seed command ${command.type} failed: ${JSON.stringify(r)}`);
};

const receivables = randomUUID();
await run({ type: "principal.setRoles", principalId: created.ownerId, roles: ["admin"] });
await run({ type: "account.create", account: {
  id: receivables, code: "1100", name: "Accounts receivable", type: "asset", statistical: false,
  activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "receivables",
} });

const ids: string[] = [];
for (const name of COMPANIES) {
  const id = randomUUID();
  ids.push(id);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "");
  await run({ type: "party.create", party: {
    id, name, email: `billing@${slug}.example`,
    roles: [{ role: "customer", controlAccountId: receivables, termsDays: 30 }],
    contacts: [{ id: randomUUID(), name: `${name} accounts payable`, email: `ap@${slug}.example`, phone: "+1 555 0100", roles: ["billing"] }],
    addresses: [{ id: randomUUID(), kind: "billing", lines: ["100 Example Street"], city: "Tulsa", region: "OK", postalCode: "74103", country: "US", isDefault: true }],
  } });
}

const link = { store: created.store, commands };
await ensureDeskApp(link);
await ensureBooks(link, pool, created.orgId);
const auth = new DeskAuth(pool, created.orgId);
const users: Record<string, DeskUser> = {};
for (const [email, name, role] of TEAM) users[email] = await auth.createUser({ email, name, role, password: EXAMPLE_PASSWORD }, null);
for (const [email, name, role, company] of CLIENTS) {
  users[email] = await auth.createUser({ email, name, role, partyId: ids[company]!, password: EXAMPLE_PASSWORD }, null);
}

// Example tickets with a short chat, set in the recent past so some are overdue.
let at = new Date(Date.now() - 30 * 3_600_000);
const tickets = new DeskTickets(pool, created.orgId, () => at);
const later = (minutes: number) => { at = new Date(at.getTime() + minutes * 60_000); };
const u = (email: string) => users[email]!;
const ticket = async (by: string, subject: string, priority: Priority, body: string) =>
  (await tickets.create(u(by), { id: randomUUID(), subject, priority, body })).id;
const say = (by: string, id: string, body: string, visibility: "client" | "internal" = "client") =>
  tickets.addMessage(u(by), id, { id: randomUUID(), body, visibility });

const t1 = await ticket("jo@acme.example", "Invoices PDF comes out blank", "high", "Since this morning every invoice PDF we download is a blank page. We need to send invoices today.");
later(40); await say("sam@taper.example", t1, "Thanks Jo, looking into it now. Which browser are you using?");
later(5); await say("sam@taper.example", t1, "Reproduced. The PDF renderer times out on invoices with more than 40 lines; Acme's are long.", "internal");
await tickets.update(u("sam@taper.example"), t1, { assigneeId: u("sam@taper.example").id, status: "waiting_on_client" });
later(20); await say("jo@acme.example", t1, "Chrome, latest version.");
later(60);
const t2 = await ticket("ann@acme.example", "Add a second approver for bills", "medium", "Can we require two approvals on bills over $5,000?");
later(90);
const t3 = await ticket("bob@globex.example", "Can't sign in after password change", "highest", "I changed my password and now it says it's wrong.");
later(240);
await ticket("dan@initech.example", "Question about the December statement", "low", "Our December statement shows a credit we don't recognize.");
// A third Acme ticket in a day: the Customers and Tickets "opened 3 tickets this week" card (B4 slice 2).
later(45);
await ticket("jo@acme.example", "Statement download times out", "medium", "The December statement download spins and then times out.");
later(30); await say("mike@taper.example", t3, "Bob, I've reset your password and sent it to your admin, Cat.");
await say("mike@taper.example", t3, "Bob's lockout came from three old browser tabs retrying the old password.", "internal");
await tickets.update(u("mike@taper.example"), t3, { status: "resolved", assigneeId: u("mike@taper.example").id });
await tickets.update(u("priya@taper.example"), t2, { assigneeId: u("priya@taper.example").id });

// Example work: a running sprint, a planned one and a backlog.
const work = new DeskWork(pool, created.orgId);
type DealStageName = "lead" | "demo" | "trial" | "proposal";
const sam = u("sam@taper.example"), priya = u("priya@taper.example"), mike = u("mike@taper.example");
// Days in the company's time zone: in a Tulsa evening UTC is already tomorrow, and Desk refuses time for a day that hasn't happened.
const day = (n: number) => localDay(Date.now() + n * 86_400_000);
const s1 = randomUUID(), s2 = randomUUID();
await work.createSprint(sam, { id: s1, name: "Sprint 12", goal: "Tickets and the client chat", startsOn: day(-6), endsOn: day(7) });
await work.createSprint(sam, { id: s2, name: "Sprint 13", goal: "Time tracking", startsOn: day(8), endsOn: day(21) });
await work.startSprint(sam, s1);
const item = async (title: string, extra: Record<string, unknown> = {}) => work.create(sam, { id: randomUUID(), title, ...extra });
const w1 = await item("Fix blank invoice PDFs for long invoices", { kind: "bug", priority: "high", points: 3, sprintId: s1, assigneeId: sam.id, ticketNumber: 1 });
const w2 = await item("Client chat: unread badge", { kind: "story", points: 5, sprintId: s1, assigneeId: priya.id });
const w3 = await item("Targets screen: overdue colours", { points: 2, sprintId: s1, assigneeId: mike.id });
const w4 = await item("Sign-in lockout message wording", { priority: "low", points: 1, sprintId: s1 });
await item("Timesheet entry screen", { kind: "story", points: 8, sprintId: s2 });
await item("Time report by customer", { points: 5, sprintId: s2 });
await item("Email a copy of each ticket reply", { kind: "story", priority: "high", points: 8 });
await item("Business-hours response targets", { points: 5 });
await item("Export tickets to CSV", { priority: "low" });
await work.update(sam, w1.id, { status: "in_progress" });
await work.update(priya, w2.id, { status: "review" });
await work.update(mike, w3.id, { status: "done" });
void w4;

// Example projects: one running, one planned, one finished.
const projects = new DeskProjects(pool, created.orgId);
const pDocs = randomUUID(), pBank = randomUUID();
await projects.create(priya, { id: pDocs, name: "Documents and payments", code: "M2", ownerId: sam.id, status: "active", startsOn: day(-60), targetOn: day(55), budgetHours: 200 });
await projects.create(priya, { id: pBank, name: "Banking", code: "M4", ownerId: priya.id, status: "planned", startsOn: day(20), targetOn: day(100), budgetHours: 120 });
await projects.create(priya, { id: randomUUID(), name: "Partner pilot setup", code: "Pilot", ownerId: mike.id, partyId: ids[0], status: "done", startsOn: day(-90), targetOn: day(-30), budgetHours: 30 });
for (const w of [w1, w2, w3, w4]) await projects.addItem(priya, pDocs, w.id);
const schedule = new DeskSchedule(pool, created.orgId);
for (const [w, h] of [[w1, 24], [w2, 40], [w3, 16], [w4, 8]] as const) await schedule.setEstimate(priya, w.id, h);
await schedule.addLink(priya, w2.id, w1.id);
await schedule.addLink(priya, w4.id, w2.id);
// Example milestones: one reached by hand, one with work, one with nothing yet.
const milestones = new DeskMilestones(pool, created.orgId);
const kickoff = await milestones.create(priya, pDocs, { id: randomUUID(), name: "Kickoff with Acme", dueOn: day(-55) });
await milestones.update(priya, kickoff.id, { reached: true });
await milestones.create(priya, pDocs, { id: randomUUID(), name: "Invoices beta", dueOn: day(7), itemIds: [w1.id, w2.id, w3.id] });
await milestones.create(priya, pDocs, { id: randomUUID(), name: "Wave 1 complete", dueOn: day(50), itemIds: [w4.id] });
await milestones.create(priya, pBank, { id: randomUUID(), name: "Bank feeds live", dueOn: day(60) });

// Example client rates (B1): three customers have their own, the rest use the $120 default.
const customerRates = new DeskCustomers(pool, created.orgId, link);
for (const [n, cents] of [[0, 14000], [1, 12500], [2, 13000]] as const) await customerRates.setRate(mike, ids[n]!, { cents, requestId: randomUUID() });
// Plans (decision 41, B4 slice 4): what each customer pays a month.
for (const [n, name, monthlyCents] of [[0, "Growth", 75000], [1, "Growth", 75000], [2, "Starter", 30000], [3, "Starter", 30000], [4, "Growth", 75000], [5, "Starter", 30000]] as const) {
  await customerRates.setPlan(mike, ids[n]!, { name, monthlyCents, requestId: randomUUID() });
}

// Example time: last week is submitted and approved, this week is still open.
const time = new DeskTime(pool, created.orgId);
const lastMonday = day(-(((new Date(`${day(0)}T12:00:00Z`).getUTCDay() + 6) % 7) + 7));
const lm = (n: number) => new Date(new Date(`${lastMonday}T12:00:00Z`).getTime() + n * 86_400_000).toISOString().slice(0, 10);
const logTime = (by: DeskUser, workDate: string, minutes: number, extra: Record<string, unknown> = {}) => time.addEntry(by, { id: randomUUID(), workDate, minutes, ...extra });
await logTime(sam, lm(0), 240, { partyId: ids[0], workItemId: w1.id, description: "Reproduce the blank PDFs" });
await logTime(sam, lm(1), 300, { partyId: ids[0], workItemId: w1.id, description: "Fix and test" });
await logTime(sam, lm(2), 120, { partyId: ids[1], description: "Support call" });
await logTime(sam, lm(3), 180, { partyId: ids[2], description: "Bank rules review" });
await logTime(sam, lm(3), 60, { partyId: ids[3], description: "Statement question" });
await logTime(sam, lm(4), 120, { partyId: ids[4], description: "Onboarding call" });
await logTime(priya, lm(1), 360, { workItemId: w2.id, description: "Unread badge" });
await time.submitWeek(sam, lm(0));
await time.submitWeek(priya, lm(0));
await time.decide(priya, sam.id, lm(0), "approve");
await logTime(sam, day(0), 90, { partyId: ids[0], workItemId: w1.id, description: "Follow up with Jo" });

// Example workload: Sam works 32 hours a week and has a day off next week.
const workload = new DeskWorkload(pool, created.orgId);
await workload.setWeeklyHours(priya, sam.id, 32);
await workload.addTimeOff(sam, { id: randomUUID(), startsOn: day(7), endsOn: day(7), note: "Day off" });
// Skills (decision 41, B4 slice 12): shown under each name; Ways to fix prefers a match.
await workload.setSkills(priya, mike.id, ["Tickets", "billing"]);
await workload.setSkills(priya, priya.id, ["Billing", "ledger"]);
await workload.setSkills(priya, sam.id, ["Banking", "ledger"]);
// One more piece of project work for Sam, running beside the PDF fix, puts Sam over capacity for a week.
const w5 = await item("Ledger posting for batch payments", { kind: "story", priority: "medium", assigneeId: sam.id });
await projects.addItem(priya, pDocs, w5.id);
await schedule.setEstimate(priya, w5.id, 40);

// Example update: last week's, published.
const updates = new DeskUpdates(pool, created.orgId);
const lastWeek = new Date(Date.now() - 7 * 86_400_000), dow = (lastWeek.getUTCDay() + 6) % 7;
const lastMon = new Date(lastWeek.getTime() - dow * 86_400_000).toISOString().slice(0, 10);
const u1 = randomUUID();
await updates.save(sam, { id: u1, weekStart: lastMon, health: "on_track", summary: "All active projects are on track. Support load was normal.", done: ["Bills can be captured from email", "Roles table migrated"], next: ["Start paying bills in a batch"], risks: [], decisions: ["Approve bills from a phone: 6 tickets from 3 clients."] });
await updates.publish(priya, u1);

// Example ideas: two waiting for a decision (backed by tickets), one parked.
const ideas = new DeskIdeas(pool, created.orgId);
await ideas.create(sam, { id: randomUUID(), title: "Approve bills from a phone", problem: "Owners are in the field, so bills wait until they are back at a desk and suppliers get paid late.", build: "See the bill image, approve or reject it with a reason, and have the decision show in the history.", doneWhen: "An owner can clear a day of bills from a phone without opening a laptop.", reach: 5, impact: 4, sure: 4, weeks: 2, ticketNumbers: [1, 2, 3] });
await ideas.create(sam, { id: randomUUID(), title: "Automatic customer statements", problem: "Clients ask for a statement every month and we make them by hand.", reach: 4, impact: 4, sure: 4, weeks: 2, ticketNumbers: [3] });
const parked = await ideas.create(sam, { id: randomUUID(), title: "Multi-currency bills", problem: "A client pays one supplier in euros.", reach: 3, impact: 4, sure: 3, weeks: 2 });
await ideas.decide(priya, parked.id, { decision: "park", note: "After banking." });

// Example pipeline: six open deals across the stages.
const crm = new DeskCrm(pool, created.orgId);
const ago = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const deals: [string, string, string, string, string, number, string, number, number, string, number, DealStageName][] = [
  ["Prairie Bakery", "Dana Whitt", "Web form", "Bakery", "Starter", 3, "", 30000, 72, "Asked about invoices and payroll together", 1, "lead"],
  ["Cimarron Plumbing", "Joe Ramos", "Referral", "Plumbing", "Growth", 6, "", 75000, 68, "Referred by Acme Supply", 1, "lead"],
  ["Tulsa Tile", "Mei Park", "Referral", "Tile and stone", "Starter", 2, "", 30000, 55, "Used the demo twice", 5, "demo"],
  ["Redline Auto Wraps", "Cody Hale", "Website demo", "Vehicle wraps", "Growth", 3, "", 75000, 84, "Tried the vehicle wrap demo for 22 minutes", 2, "demo"],
  ["Cedar Law", "Ana Cedar", "Referral", "Legal", "Starter", 5, "", 30000, 50, "Referred by a client", 4, "trial"],
  ["Pioneer Oilfield Services", "Ray Pioneer", "Friend referral", "Oil and gas services", "Growth", 4, "", 75000, 60, "Waiting on the proposal", 11, "proposal"],
];
for (const [company, contactName, source, industry, plan, users, , monthly, score, scoreNote, quiet, stage] of deals) {
  const d = await crm.create(sam, { id: randomUUID(), company, contactName, source, industry, plan, users, monthlyCents: monthly, score, scoreNote, lastContactOn: ago(quiet) });
  if (stage !== "lead") await crm.move(sam, d.id, { stage });
}

// Example books: invoices in each state, from the Taper chart's revenue accounts.
const books = new DeskBooks(pool, created.orgId, link);
const revenue = Object.fromEntries((await books.accounts(mike)).revenue.map((a) => [a.name, a.id]));
const yearStart = `${day(0).slice(0, 4)}-01-01`;
const on = (n: number) => (day(n) < yearStart ? yearStart : day(n));
const invoice = async (company: number, issued: number, lines: [string, string, string, string][], dueIn = 14) => {
  const d = await books.createDraft(sam, { id: randomUUID(), customerId: ids[company], issuedOn: on(issued), dueOn: on(issued + dueIn),
    lines: lines.map(([account, description, quantity, unitPrice]) => ({ accountId: revenue[account], description, quantity, unitPrice })) });
  return d;
};
const paidInv = await invoice(0, -40, [["Subscriptions", "Monthly subscription, October", "1", "750.00"], ["Setup fees", "Milestone: bank feed connection", "1", "1500.00"]]);
await books.create(priya, paidInv.id, { expectedVersion: 1 });
await books.receivePayment(priya, paidInv.id, { id: randomUUID(), date: on(-20), amountCents: 225000 });
const lateInv = await invoice(4, -27, [["Support hours", "Support, 14 hours at $150", "14", "150.00"]], 12);
await books.create(priya, lateInv.id, { expectedVersion: 1 });
const partInv = await invoice(1, -10, [["Subscriptions", "Monthly subscription, December", "1", "750.00"], ["Support hours", "Support, 3.5 hours at $150", "3.5", "150.00"]]);
await books.create(priya, partInv.id, { expectedVersion: 1 });
await books.receivePayment(priya, partInv.id, { id: randomUUID(), date: on(-2), amountCents: 50000 });
const owedInv = await invoice(2, -3, [["Setup fees", "Setup: data import", "1", "4200.00"]]);
await books.create(mike, owedInv.id, { expectedVersion: 1 });
await invoice(0, 0, [["Subscriptions", "Monthly subscription, December", "1", "750.00"], ["Support hours", "Support: HELP-2 fix, 3.5 hours at $150", "3.5", "150.00"]]);

// Example bills: suppliers on accounts payable, two bills waiting for approval
// (one a likely duplicate of a bill paid last month), two approved, one paid.
const billsDesk = new DeskBills(pool, created.orgId, link);
const exp = Object.fromEntries((await books.accounts(mike)).expense.map((a) => [a.name, a.id]));
const supplier = async (name: string, termsDays: number, account: string, type: string) => (await billsDesk.addSupplier(priya, { id: randomUUID(), name, termsDays, defaultAccountId: exp[account], type })).id;
const dev2 = await supplier("Developer 2 contracting", 7, "Contract developers", "Contractor");
const dev3 = await supplier("Developer 3 contracting", 7, "Contract developers", "Contractor");
const softSup = await supplier("Software subscriptions", 15, "Software and other", "Software");
const aiSup = await supplier("AI provider", 15, "AI usage", "Software");
const enterBill = (supplierId: string, ref: string, billed: number, due: number, account: string, description: string, quantity: string, unitPrice: string) =>
  billsDesk.enter(sam, { id: randomUUID(), supplierId, reference: ref, billDate: on(billed), dueOn: on(due), lines: [{ accountId: exp[account], description, quantity, unitPrice }] });
const oldBill = await enterBill(dev2, "D2-1116", -24, -17, "Contract developers", "Engineering, Nov 16 to Nov 30", "80", "30.00");
await billsDesk.approve(priya, oldBill.id, { expectedVersion: oldBill.version });
await billsDesk.pay(priya, { id: randomUUID(), date: on(-9), billIds: [oldBill.id] });
const soft = await enterBill(softSup, "SUB-2291", -8, 6, "Software and other", "Software subscriptions, December", "1", "350.00");
await billsDesk.approve(priya, soft.id, { expectedVersion: soft.version });
const ai = await enterBill(aiSup, "AI-NOV", -6, 11, "AI usage", "AI usage, November", "1", "200.00");
await billsDesk.approve(mike, ai.id, { expectedVersion: ai.version });
await enterBill(dev2, "D2-1201", -4, 13, "Contract developers", "Engineering, Dec 1 to Dec 15", "80", "30.00");
await enterBill(dev3, "D3-1201", -4, 13, "Contract developers", "Engineering, Dec 1 to Dec 15", "40", "30.00");

// Example expenses, as in the mockup: card charges (one with no receipt) and own money to pay back.
const expensesDesk = new DeskExpenses(pool, created.orgId, link);
const spend = (by: typeof mike, spender: typeof mike, paidWith: "card" | "own", ago: number, account: string, description: string, cents: number, receipt?: string) =>
  expensesDesk.add(by, { id: randomUUID(), spenderId: spender.id, paidWith, date: on(-ago), accountId: exp[account], description, amountCents: cents, ...(receipt ? { receipt } : {}) });
const hotel = await spend(mike, mike, "card", 6, "Travel and meals", "Hotel, Acme site visit", 41200, "hotel-acme.pdf");
await expensesDesk.approve(priya, hotel.id, { expectedVersion: hotel.version });
await spend(mike, mike, "card", 5, "Travel and meals", "Lunch with Acme", 6200);
const license = await spend(sam, sam, "own", 4, "Software and other", "Software license, one year", 8900, "license.pdf");
await expensesDesk.approve(priya, license.id, { expectedVersion: license.version });
// A mileage rate for the year, then a trip priced by the ledger at it: 64 miles at $0.70 is $44.80.
await new DeskSettings(pool, created.orgId, undefined, link).addMileageRate(mike, { id: randomUUID(), perMile: "0.70", from: `${on(0).slice(0, 4)}-01-01` });
// Company holidays (decision 29, B4 slice 13): Thanksgiving and the day after, Christmas Day, New Year's Day.
{
  const settings = new DeskSettings(pool, created.orgId, undefined, link);
  const year = Number(on(0).slice(0, 4));
  const nov1 = new Date(Date.UTC(year, 10, 1)).getUTCDay();
  const thanksgiving = 1 + ((4 - nov1 + 7) % 7) + 21; // the fourth Thursday of November
  const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  for (const [d, name] of [[iso(year, 11, thanksgiving), "Thanksgiving"], [iso(year, 11, thanksgiving + 1), "Day after Thanksgiving"], [iso(year, 12, 25), "Christmas Day"], [iso(year + 1, 1, 1), "New Year's Day"]] as const) {
    await settings.addHoliday(mike, { day: d, name });
  }
}
await expensesDesk.add(priya, { id: randomUUID(), spenderId: sam.id, paidWith: "own", date: on(-3), description: "Initech site visit, 64 miles there and back", miles: "64", receipt: "trip-log.txt" });
const domain = await spend(mike, mike, "card", 2, "Software and other", "Domain renewal", 3800, "domain.pdf");
await expensesDesk.approve(priya, domain.id, { expectedVersion: domain.version });

// Example collections: the late Hooli invoice got its first reminder, and an older Acme
// invoice is on hold while Acme's blank-PDF ticket is open.
const coll = new DeskCollections(pool, created.orgId, link);
await coll.logStep(sam, lateInv.id, { id: randomUUID(), step: "day_1", note: "Emailed their accounts payable" });
const heldInv = await invoice(0, -45, [["Setup fees", "Milestone: client chat", "1", "2775.00"]], 12);
await books.create(priya, heldInv.id, { expectedVersion: 1 });
await coll.hold(priya, heldInv.id, { id: randomUUID(), reason: "Acme asked us to wait until the blank PDF fix ships", ticketNumber: 1 });
// Initech's setup invoice is 35 days late with no hold: its next step is the 30-day call (B3 card 1).
const callInv = await invoice(2, -45, [["Setup fees", "Setup: second location", "1", "1800.00"]], 10);
await books.create(priya, callInv.id, { expectedVersion: 1 });
// Globex paid its last three invoices about 19 days late: "will likely pay late" on Books, Invoices and Overview (B4 slice 2).
for (const [issued, lateBy] of [[-160, 18], [-130, 20], [-100, 19]] as const) {
  const old = await invoice(1, issued, [["Subscriptions", "Monthly subscription", "1", "750.00"]]);
  await books.create(priya, old.id, { expectedVersion: 1 });
  await books.receivePayment(priya, old.id, { id: randomUUID(), date: on(issued + 14 + lateBy), amountCents: 75000 });
}

console.log(`Seeded ${COMPANIES.length} companies, ${TEAM.length} team logins, ${CLIENTS.length} client logins, 5 tickets, 9 work items, 3 projects, two weeks of time, ten invoices, five bills and five expenses.`);
console.log(`DESK_ORG_ID=${created.orgId}`);
await pool.end();
