// The menu's own facts (B4 slice 0): the workspace line under "Taper Desk"
// ("Internal · 5 people") and the small counts beside some menu items, as the
// mock draws them.
//
//   Leads     prospects added in the last 7 days (the Leads screen's "New")
//   Tickets   open tickets (the Tickets screen's "Open")
//   Ideas     ideas that need a decision
//   Bills     bills waiting for approval
//   Expenses  expenses waiting for approval
//
// Each count comes from the same service the screen uses, so the badge and
// the screen never disagree, and each is shown only to a login whose role may
// see that screen. A screen that isn't set up yet (the books, before
// create-owner links them) gives no count rather than an error.

import { appTransaction, type SqlPool } from "@flexy/db";
import { DeskAuthError, type DeskUser } from "./auth";
import type { DeskBills } from "./bills";
import type { DeskCrm } from "./crm";
import type { DeskExpenses } from "./expenses";
import type { DeskIdeas } from "./ideas";
import { can } from "./permissions";
import type { DeskTickets } from "./tickets";

const DAY = 86_400_000;

export interface MenuCounts {
  leads?: number;
  tickets?: number;
  ideas?: number;
  bills?: number;
  expenses?: number;
}
export interface MenuFacts {
  /** Active team logins; null for a client, who sees their own company instead. */
  people: number | null;
  counts: MenuCounts;
}

export interface MenuServices {
  tickets?: DeskTickets; crm?: DeskCrm; ideas?: DeskIdeas; bills?: DeskBills; expenses?: DeskExpenses;
}

/** A count, or nothing when the screen refuses (not set up yet, or not allowed). Other failures are real errors. */
async function countOf(work: () => Promise<number>): Promise<number | undefined> {
  try { return await work(); } catch (e) { if (e instanceof DeskAuthError) return undefined; throw e; }
}

export class DeskMenu {
  constructor(private readonly pool: SqlPool, private readonly orgId: string, private readonly services: MenuServices) {}

  async facts(by: DeskUser): Promise<MenuFacts> {
    if (by.kind !== "staff") return { people: null, counts: {} };
    const { tickets, crm, ideas, bills, expenses } = this.services;
    const people = await appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      const r = await c.query("select count(*)::int as n from desk_user where org_id = $1 and kind = 'staff' and status = 'active'", [this.orgId]);
      return r.rows[0]!.n as number;
    }, { readOnly: true });
    const [leads, open, decide, approve, waiting] = await Promise.all([
      crm && can(by, "plan:view") ? countOf(async () => {
        const p = await crm.pipeline(by);
        const weekAgo = new Date(Date.parse(p.today) - 7 * DAY).toISOString();
        return p.deals.filter((d) => d.stage !== "won" && d.stage !== "lost" && d.createdAt >= weekAgo).length;
      }) : undefined,
      tickets && can(by, "tickets:view_all") ? countOf(async () => (await tickets.list(by, { view: "open" })).length) : undefined,
      ideas && can(by, "plan:view") ? countOf(async () => (await ideas.list(by, { status: "needs_decision" })).length) : undefined,
      bills && can(by, "books:view") ? countOf(async () => (await bills.list(by)).needsApprovalCount) : undefined,
      expenses && can(by, "books:view") ? countOf(async () => (await expenses.list(by)).waitingCount) : undefined,
    ]);
    const counts: MenuCounts = {};
    if (leads !== undefined) counts.leads = leads;
    if (open !== undefined) counts.tickets = open;
    if (decide !== undefined) counts.ideas = decide;
    if (approve !== undefined) counts.bills = approve;
    if (waiting !== undefined) counts.expenses = waiting;
    return { people, counts };
  }
}
