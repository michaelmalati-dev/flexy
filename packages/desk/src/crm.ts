// Taper's own sales pipeline. Team only. Members and above (`plan:edit`) add,
// edit and move deals and log contact; viewers read. A deal moves lead, demo,
// trial, proposal, then won or lost (a loss needs a reason). Won and lost are
// final. Leads and Pipeline are two views of the same deals.
//
// The forecast is worked out on read. The odds are fixed per stage and are
// estimates, not promises. Win rate and time to close use deals closed in the
// last 90 days. A deal is quiet when nobody has been in touch for a week.

import { createHash } from "node:crypto";
import { oneLine } from "./one-line";
import { deskTimeZone, localDay, realDay } from "./clock";
import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";
import { DeskAuthError, type DeskUser } from "./auth";
import { can } from "./permissions";
import type { DeskCustomers } from "./customers";

export const DEAL_STAGES = ["lead", "demo", "trial", "proposal", "won", "lost"] as const;
export type DealStage = (typeof DEAL_STAGES)[number];
export const OPEN_STAGES: readonly DealStage[] = ["lead", "demo", "trial", "proposal"];
/** Chance an open deal in each stage is won, in whole percent. Estimates. */
export const STAGE_ODDS: Record<"lead" | "demo" | "trial" | "proposal", number> = { lead: 20, demo: 40, trial: 50, proposal: 70 };
export const QUIET_AFTER_DAYS = 7;

export interface DealInput {
  company: string; contactName?: string | null; contactEmail?: string | null; source?: string | null; industry?: string | null;
  users?: number | null; plan?: string | null; monthlyCents?: number; score?: number | null; scoreNote?: string | null; ownerId?: string | null;
}
export interface Deal {
  id: string; company: string; contactName: string | null; contactEmail: string | null; source: string | null; industry: string | null;
  users: number | null; plan: string | null; monthlyCents: number; currency: string; stage: DealStage; odds: number | null;
  score: number | null; scoreNote: string | null; ownerId: string | null; ownerName: string | null;
  lastContactOn: string | null; quietDays: number | null; lostReason: string | null; createdAt: string; closedAt: string | null; version: number;
  /** The customer a won deal became, if one was linked or added. */
  customerId: string | null; customerName: string | null;
}
export interface DealEvent { kind: "created" | "stage" | "contact"; fromStage: DealStage | null; toStage: DealStage | null; note: string | null; actorName: string; createdAt: string }
export interface PipelineForecast {
  openDeals: number; monthlyCents: number; weightedCents: number;
  winRatePct: number | null; closedLast90: number; avgDaysToClose: number | null;
  /** The same average for the 90 days before those (B4 slice 9, "Down 3 days"); null when either period has no won deal. */
  avgDaysToClosePrev: number | null;
  /** The last eight weeks, oldest first, for the two sparklines: open deals and their weighted monthly value at the end of each week. */
  history: { openDeals: number[]; weightedCents: number[] };
}

/** A deal's stage changes, oldest first, for rebuilding what the pipeline looked like on an earlier day. */
export interface StageStep { at: string; stage: DealStage }
export interface HistoryDeal { createdAt: string; closedAt: string | null; monthlyCents: number; steps: StageStep[] }

/**
 * Open deals and weighted monthly value at the end of each of the last `weeks`
 * weeks (the last point is today). A deal counts from the moment it was added
 * until it was won or lost, at the odds of the stage it was in then. The monthly
 * price is today's, since prices keep no history.
 */
export function pipelineHistory(deals: readonly HistoryDeal[], today: string, weeks = 8): { openDeals: number[]; weightedCents: number[] } {
  const openDeals: number[] = [], weightedCents: number[] = [];
  const endOf = (day: string) => new Date(`${day}T23:59:59.999Z`).getTime();
  for (let w = weeks - 1; w >= 0; w--) {
    const day = new Date(Date.parse(`${today}T00:00:00Z`) - w * 7 * 86_400_000).toISOString().slice(0, 10);
    const t = endOf(day);
    let n = 0, weighted = 0;
    for (const d of deals) {
      if (Date.parse(d.createdAt) > t || (d.closedAt !== null && Date.parse(d.closedAt) <= t)) continue;
      const seen = d.steps.filter((x) => Date.parse(x.at) <= t).at(-1);
      const stage = seen?.stage ?? "lead";
      if (!(stage in STAGE_ODDS)) continue;
      n++; weighted += (d.monthlyCents * STAGE_ODDS[stage as keyof typeof STAGE_ODDS]) / 100;
    }
    openDeals.push(n); weightedCents.push(Math.round(weighted));
  }
  return { openDeals, weightedCents };
}
export interface Pipeline { today: string; deals: Deal[]; forecast: PipelineForecast; team: { id: string; name: string }[] }

type Row = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => { throw new DeskAuthError(code, message); };
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : new Date(v as string).toISOString());
const dateOut = (v: unknown): string | null => (v == null ? null : typeof v === "string" ? v.slice(0, 10) : (v as Date).toISOString().slice(0, 10));
const id = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !UUID.test(v)) fail("BAD_INPUT", `That ${what} id isn't valid.`);
  return v as string;
};
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

function text(v: unknown, what: string, max: number, required = false): string | null {
  if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) { if (required) fail("BAD_INPUT", `Enter the ${what}.`); return null; }
  if (typeof v !== "string") return fail("BAD_INPUT", `The ${what} must be text.`);
  const t = v.trim();
  if (t.length > max) fail("BAD_INPUT", `The ${what} can be at most ${max} characters.`);
  return t;
}
function wholeNumber(v: unknown, what: string, min: number, max: number): number | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) fail("BAD_INPUT", `The ${what} must be a whole number from ${min} to ${max}.`);
  return v as number;
}
function parse(i: Partial<Record<keyof DealInput, unknown>>) {
  const email = text(i.contactEmail, "email", 320);
  if (email !== null && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail("BAD_INPUT", "That email address doesn't look right.");
  return {
    company: oneLine(text(i.company, "company name", 200, true)!, "company name"), contactName: text(i.contactName, "contact name", 200), contactEmail: email,
    source: text(i.source, "source", 100), industry: text(i.industry, "industry", 100), users: wholeNumber(i.users, "number of users", 1, 100000),
    plan: text(i.plan, "plan", 60), monthlyCents: wholeNumber(i.monthlyCents, "monthly price", 0, 100_000_000) ?? 0,
    score: wholeNumber(i.score, "score", 0, 100), scoreNote: text(i.scoreNote, "score note", 300),
    ownerId: i.ownerId == null || i.ownerId === "" ? null : id(i.ownerId, "owner"),
  };
}

const SQL = `select d.*, o.name as owner_name, c.name as customer_name from desk_deal d
  left join desk_user o on o.id = d.owner_id and o.org_id = d.org_id
  left join party c on c.id = d.party_id and c.org_id = d.org_id`;

export class DeskCrm {
  constructor(private readonly pool: SqlPool, private readonly orgId: string, private readonly now: () => Date = () => new Date(),
    private readonly customers?: DeskCustomers) {}

  private tx<T>(work: (c: SqlClient) => Promise<T>, readOnly = false): Promise<T> {
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("select set_config('TimeZone', $1, true)", [deskTimeZone()]);
      return work(c);
    }, { readOnly });
  }
  private view(by: DeskUser): void { if (by.kind !== "staff" || !can(by, "plan:view")) fail("ROLE_NOT_ALLOWED", "You can't see the pipeline."); }
  private edit(by: DeskUser): void { if (by.kind !== "staff" || !can(by, "plan:edit")) fail("ROLE_NOT_ALLOWED", "You can't change the pipeline."); }
  private today(): string { return localDay(this.now()); }
  private deal(r: Row, today: string): Deal {
    const stage = r.stage as DealStage, last = dateOut(r.last_contact_on);
    const open = OPEN_STAGES.includes(stage);
    const quiet = open && last ? daysBetween(last, today) : null;
    return {
      id: r.id as string, company: r.company as string, contactName: (r.contact_name as string | null) ?? null, contactEmail: (r.contact_email as string | null) ?? null,
      source: (r.source as string | null) ?? null, industry: (r.industry as string | null) ?? null, users: (r.users as number | null) ?? null, plan: (r.plan as string | null) ?? null,
      monthlyCents: Number(r.monthly_cents), currency: r.currency as string, stage, odds: open ? STAGE_ODDS[stage as keyof typeof STAGE_ODDS] : null,
      score: (r.score as number | null) ?? null, scoreNote: (r.score_note as string | null) ?? null, ownerId: (r.owner_id as string | null) ?? null, ownerName: (r.owner_name as string | null) ?? null,
      lastContactOn: last, quietDays: quiet !== null && quiet >= QUIET_AFTER_DAYS ? quiet : null, lostReason: (r.lost_reason as string | null) ?? null,
      createdAt: iso(r.created_at), closedAt: r.closed_at ? iso(r.closed_at) : null, version: r.version as number,
      customerId: (r.party_id as string | null) ?? null, customerName: (r.customer_name as string | null) ?? null,
    };
  }

  /** All deals (newest first) with the forecast. */
  async pipeline(by: DeskUser): Promise<Pipeline> {
    this.view(by);
    const today = this.today();
    return this.tx(async (c) => {
      const deals = (await c.query(`${SQL} order by d.created_at desc, d.company`)).rows.map((r) => this.deal(r, today));
      const open = deals.filter((d) => d.odds !== null);
      const cutoff = new Date(this.now().getTime() - 90 * 86_400_000).toISOString();
      const closed = deals.filter((d) => d.closedAt && d.closedAt >= cutoff);
      const won = closed.filter((d) => d.stage === "won");
      const prevCutoff = new Date(this.now().getTime() - 180 * 86_400_000).toISOString();
      const prevWon = deals.filter((d) => d.stage === "won" && d.closedAt && d.closedAt >= prevCutoff && d.closedAt < cutoff);
      const avg = (xs: Deal[]) => Math.round(xs.reduce((s, d) => s + daysBetween(d.createdAt.slice(0, 10), d.closedAt!.slice(0, 10)), 0) / xs.length);
      const steps = new Map<string, StageStep[]>();
      for (const e of (await c.query("select deal_id, to_stage, created_at from desk_deal_event where kind in ('created', 'stage') and to_stage is not null order by seq")).rows) {
        const list = steps.get(e.deal_id as string) ?? [];
        list.push({ at: iso(e.created_at), stage: e.to_stage as DealStage });
        steps.set(e.deal_id as string, list);
      }
      const history = pipelineHistory(deals.map((d) => ({ createdAt: d.createdAt, closedAt: d.closedAt, monthlyCents: d.monthlyCents, steps: steps.get(d.id) ?? [] })), today);
      const team = (await c.query("select id, name from desk_user where kind = 'staff' and status = 'active' order by name")).rows.map((r) => ({ id: String(r.id), name: String(r.name) }));
      return {
        today, deals, team,
        forecast: {
          openDeals: open.length,
          monthlyCents: open.reduce((s, d) => s + d.monthlyCents, 0),
          weightedCents: Math.round(open.reduce((s, d) => s + (d.monthlyCents * d.odds!) / 100, 0)),
          winRatePct: closed.length ? Math.round((won.length / closed.length) * 100) : null,
          closedLast90: closed.length,
          avgDaysToClose: won.length ? avg(won) : null,
          avgDaysToClosePrev: won.length && prevWon.length ? avg(prevWon) : null,
          history,
        },
      };
    }, true);
  }

  async get(by: DeskUser, dealId: string): Promise<{ deal: Deal; events: DealEvent[] }> {
    this.view(by);
    const did = id(dealId, "deal");
    return this.tx(async (c) => this.load(c, did), true);
  }

  private async load(c: SqlClient, did: string): Promise<{ deal: Deal; events: DealEvent[] }> {
    const r = (await c.query(`${SQL} where d.id = $1`, [did])).rows[0];
    if (!r) fail("NOT_FOUND", "No such deal.");
    const ev = await c.query(
      `select e.*, a.name as actor_name from desk_deal_event e join desk_user a on a.id = e.actor_id and a.org_id = e.org_id where e.deal_id = $1 order by e.seq`, [did]);
    return {
      deal: this.deal(r!, this.today()),
      events: ev.rows.map((e) => ({ kind: e.kind as DealEvent["kind"], fromStage: (e.from_stage as DealStage | null) ?? null, toStage: (e.to_stage as DealStage | null) ?? null, note: (e.note as string | null) ?? null, actorName: e.actor_name as string, createdAt: iso(e.created_at) })),
    };
  }
  private async log(c: SqlClient, did: string, by: DeskUser, kind: DealEvent["kind"], from: string | null, to: string | null, note: string | null, at: Date): Promise<void> {
    await c.query(
      "insert into desk_deal_event (org_id, deal_id, kind, from_stage, to_stage, note, actor_id, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)",
      [this.orgId, did, kind, from, to, note, by.id, at]);
  }

  /** Add a deal as a lead. A retry with the same id returns the same deal. */
  async create(by: DeskUser, input: Partial<Record<keyof DealInput, unknown>> & { id: unknown; lastContactOn?: unknown }): Promise<Deal> {
    this.edit(by);
    const did = id(input.id, "deal");
    const v = parse(input);
    const last = input.lastContactOn == null || input.lastContactOn === "" ? null : input.lastContactOn;
    if (last !== null && (typeof last !== "string" || !DAY.test(last) || !realDay(last))) fail("BAD_INPUT", "The last contact must be a date.");
    return this.tx(async (c) => {
      const again = (await c.query("select created_by from desk_deal where id = $1", [did])).rows[0];
      if (again) {
        if (again.created_by !== by.id) fail("ID_TAKEN", "That deal id is already used.");
        return (await this.load(c, did)).deal;
      }
      await this.checkOwner(c, v.ownerId);
      const now = this.now();
      await c.query(
        `insert into desk_deal (id, org_id, company, contact_name, contact_email, source, industry, users, plan, monthly_cents, score, score_note, owner_id, last_contact_on, created_by, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $16)`,
        [did, this.orgId, v.company, v.contactName, v.contactEmail, v.source, v.industry, v.users, v.plan, v.monthlyCents, v.score, v.scoreNote, v.ownerId, last, by.id, now]);
      await this.log(c, did, by, "created", null, "lead", null, now);
      return (await this.load(c, did)).deal;
    });
  }

  private async checkOwner(c: SqlClient, owner: string | null): Promise<void> {
    if (owner === null) return;
    const u = (await c.query("select 1 from desk_user where id = $1 and kind = 'staff' and status = 'active'", [owner])).rows[0];
    if (!u) fail("BAD_INPUT", "The owner must be an active team login.");
  }

  /** Change the details of an open deal. */
  async update(by: DeskUser, dealId: string, input: Partial<Record<keyof DealInput, unknown>> & { expectedVersion?: unknown }): Promise<Deal> {
    this.edit(by);
    const did = id(dealId, "deal");
    const v = parse(input);
    if (input.expectedVersion !== undefined && (typeof input.expectedVersion !== "number" || !Number.isInteger(input.expectedVersion))) fail("BAD_INPUT", "The version must be a whole number.");
    return this.tx(async (c) => {
      const cur = (await c.query("select stage, version from desk_deal where id = $1 for update", [did])).rows[0];
      if (!cur) fail("NOT_FOUND", "No such deal.");
      if (cur!.stage === "won" || cur!.stage === "lost") fail("DEAL_CLOSED", "That deal is closed and can't change.");
      if (input.expectedVersion !== undefined && input.expectedVersion !== cur!.version) fail("VERSION_STALE", "Someone else changed this deal. Reload and try again.");
      await this.checkOwner(c, v.ownerId);
      await c.query(
        `update desk_deal set company = $2, contact_name = $3, contact_email = $4, source = $5, industry = $6, users = $7, plan = $8, monthly_cents = $9,
                score = $10, score_note = $11, owner_id = $12, updated_at = $13, version = version + 1 where id = $1`,
        [did, v.company, v.contactName, v.contactEmail, v.source, v.industry, v.users, v.plan, v.monthlyCents, v.score, v.scoreNote, v.ownerId, this.now()]);
      return (await this.load(c, did)).deal;
    });
  }

  /**
   * Move a deal to another stage. Losing needs a reason. Moving to the stage it
   * is already in changes nothing. Winning may link the customer it became: an
   * existing customer (`customerId`), or a new one made from the deal
   * (`newCustomer: true`, partners and owners only, since only they add
   * customers). The new customer's id is the deal's, so a retry adds no second
   * customer, and it is added in the ledger before the deal is marked won.
   */
  async move(by: DeskUser, dealId: string, input: { stage: unknown; note?: unknown; customerId?: unknown; newCustomer?: unknown }): Promise<Deal> {
    this.edit(by);
    const did = id(dealId, "deal");
    if (!DEAL_STAGES.includes(input.stage as DealStage)) fail("BAD_INPUT", "Pick lead, demo, trial, proposal, won or lost.");
    const to = input.stage as DealStage;
    const note = text(input.note, "note", 2000, to === "lost");
    const existing = input.customerId == null || input.customerId === "" ? null : id(input.customerId, "customer");
    const makeNew = input.newCustomer === true;
    if ((existing || makeNew) && to !== "won") fail("BAD_INPUT", "Only a won deal becomes a customer.");
    if (existing && makeNew) fail("BAD_INPUT", "Pick an existing customer or add a new one, not both.");
    if (makeNew) {
      if (!can(by, "customers:edit")) fail("ROLE_NOT_ALLOWED", "Only partners and owners add customers. Pick an existing customer, or ask one of them.");
      if (!this.customers) fail("NOT_CONFIGURED", "Desk isn't linked to the ledger, so it can't add customers.");
      const cur = (await this.tx(async (c) => (await c.query("select stage, company, contact_name, contact_email from desk_deal where id = $1", [did])).rows[0], true));
      if (!cur) fail("NOT_FOUND", "No such deal.");
      if (cur!.stage === "lost") fail("DEAL_CLOSED", "That deal is closed and can't change.");
      if (cur!.stage !== "won") {
        await this.customers!.create(by, {
          id: did, name: cur!.company, email: cur!.contact_email ?? undefined,
          contacts: cur!.contact_name ? [{ name: cur!.contact_name, email: cur!.contact_email ?? undefined, roles: [] }] : [],
        });
      }
    }
    return this.tx(async (c) => {
      const cur = (await c.query("select stage from desk_deal where id = $1 for update", [did])).rows[0];
      if (!cur) fail("NOT_FOUND", "No such deal.");
      const from = cur!.stage as DealStage;
      if (from === to) return (await this.load(c, did)).deal;
      if (from === "won" || from === "lost") fail("DEAL_CLOSED", "That deal is closed and can't change.");
      let partyId: string | null = makeNew ? did : null;
      if (existing) {
        const p = (await c.query(
          `select 1 from party p join party_role r on r.party_id = p.id and r.org_id = p.org_id and r.role = 'customer' where p.id = $1 and not p.archived`, [existing])).rows[0];
        if (!p) fail("BAD_INPUT", "That isn't an active customer.");
        partyId = existing;
      }
      const now = this.now(), closing = to === "won" || to === "lost";
      await c.query(
        `update desk_deal set stage = $2, closed_at = $3, lost_reason = $4, party_id = $5, updated_at = $6, version = version + 1 where id = $1`,
        [did, to, closing ? now : null, to === "lost" ? note : null, partyId, now]);
      await this.log(c, did, by, "stage", from, to, note, now);
      return (await this.load(c, did)).deal;
    });
  }

  /** Record that someone was in touch. Sets the last contact date (today unless given) and keeps a note. */
  async contact(by: DeskUser, dealId: string, input: { on?: unknown; note?: unknown } = {}): Promise<Deal> {
    this.edit(by);
    const did = id(dealId, "deal");
    const on = input.on == null || input.on === "" ? this.today() : input.on;
    if (typeof on !== "string" || !DAY.test(on) || !realDay(on)) fail("BAD_INPUT", "The date must look like 2026-12-09.");
    if ((on as string) > this.today()) fail("BAD_INPUT", "Contact can't be in the future.");
    const note = text(input.note, "note", 2000);
    return this.tx(async (c) => {
      const cur = (await c.query("select stage, last_contact_on from desk_deal where id = $1 for update", [did])).rows[0];
      if (!cur) fail("NOT_FOUND", "No such deal.");
      if (cur!.stage === "won" || cur!.stage === "lost") fail("DEAL_CLOSED", "That deal is closed and can't change.");
      const now = this.now(), prev = dateOut(cur!.last_contact_on);
      await c.query("update desk_deal set last_contact_on = $2, updated_at = $3, version = version + 1 where id = $1", [did, prev && prev > (on as string) ? prev : on, now]);
      await this.log(c, did, by, "contact", null, null, note, now);
      return (await this.load(c, did)).deal;
    });
  }

  /**
   * Adds many leads at once, from a spreadsheet the screen has read (decision
   * 31 in the status doc). Every row is checked first; if any row is wrong,
   * nothing is added and each problem is named by row. A row for a company that
   * already has an open deal is skipped and reported, not added twice. Each
   * row's deal id comes from the import's id and the row, so a retried import
   * adds nothing more. At most 500 rows.
   */
  async importLeads(by: DeskUser, input: { id?: unknown; rows?: unknown }): Promise<{ added: number; skipped: { row: number; company: string; reason: string }[] }> {
    this.edit(by);
    const batch = id(input.id, "import");
    if (!Array.isArray(input.rows) || input.rows.length === 0) fail("BAD_INPUT", "There are no rows to import.");
    const raw = input.rows as unknown[];
    if (raw.length > 500) fail("BAD_INPUT", "Import at most 500 leads at once.");
    const problems: string[] = [];
    const parsed = raw.map((r, i) => {
      try {
        if (!r || typeof r !== "object" || Array.isArray(r)) fail("BAD_INPUT", "The row isn't a lead.");
        const row = r as Record<string, unknown>;
        const v = parse({ ...row, ownerId: undefined });
        const last = row.lastContactOn == null || row.lastContactOn === "" ? null : row.lastContactOn;
        if (last !== null && (typeof last !== "string" || !DAY.test(last) || !realDay(last) || last > this.today())) fail("BAD_INPUT", "The last contact must be a date, not in the future.");
        return { v, last: last as string | null };
      } catch (e) {
        problems.push(`Row ${i + 1}: ${e instanceof DeskAuthError ? e.message : "isn't valid."}`);
        return null;
      }
    });
    if (problems.length) fail("BAD_INPUT", problems.slice(0, 10).join(" ") + (problems.length > 10 ? ` And ${problems.length - 10} more.` : ""));
    // A stable id per row: the import's id and the row number, hashed into a uuid.
    const rowId = (i: number) => {
      const h = createHash("sha256").update(`${batch}:${i}`).digest("hex");
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
    };
    return this.tx(async (c) => {
      // One import at a time (QA round 6, R6-11): a retry racing the first try waits for it, then
      // finds every row it added. The duplicate-company check below sees other imports' rows too.
      await c.query("select pg_advisory_xact_lock(hashtext('desk_deal_import:' || $1::text))", [this.orgId]);
      const open = new Map((await c.query("select id, lower(company) as company from desk_deal where stage not in ('won', 'lost')")).rows.map((r) => [String(r.company), String(r.id)]));
      // Rows this import already added on an earlier try, whatever stage they have reached since (won and lost included).
      const done = new Set((await c.query("select id from desk_deal where id = any($1::uuid[])", [parsed.map((_, i) => rowId(i))])).rows.map((r) => String(r.id)));
      const skipped: { row: number; company: string; reason: string }[] = [];
      let added = 0;
      const now = this.now();
      for (const [i, p] of parsed.entries()) {
        const did = rowId(i);
        if (done.has(did)) continue; // this import added it on an earlier try
        const key = p!.v.company.toLowerCase();
        const have = open.get(key);
        if (have) { skipped.push({ row: i + 1, company: p!.v.company, reason: "already in the pipeline" }); continue; }
        const v = p!.v;
        await c.query(
          `insert into desk_deal (id, org_id, company, contact_name, contact_email, source, industry, users, plan, monthly_cents, score, score_note, owner_id, last_contact_on, created_by, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, null, $13, $14, $15, $15)`,
          [did, this.orgId, v.company, v.contactName, v.contactEmail, v.source ?? "Import", v.industry, v.users, v.plan, v.monthlyCents, v.score, v.scoreNote, p!.last, by.id, now]);
        await this.log(c, did, by, "created", null, "lead", "Imported", now);
        open.set(key, did);
        added++;
      }
      return { added, skipped };
    });
  }
}
