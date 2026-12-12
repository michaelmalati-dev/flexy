// Settings: what the company sets once for everyone (decision 29 in the status
// doc). Partners and owners change them; the whole team reads them.
//
//   Cost rate   the loaded cost of an hour of time, in cents. It is captured on
//               each time entry when logged, so a change applies to time logged
//               from then on and never rewrites earlier entries.
//   Holidays    days nobody works. Schedule skips them like a weekend and
//               Workload takes them out of everyone's hours.
//   Mileage     the rate a mile driven is paid back at, from a date. Kept in the
//               ledger, which never changes a rate in force: a new rate starts
//               on a later date (DOC-15). Mileage expenses are priced at the
//               rate in force on the trip date.
//   Time zone   shown only: it is the site's DESK_TIME_ZONE setting.
//   Closed      the books are closed through a month's end (decision 38). Desk
//               closes each of those months in the ledger itself (the ledger's
//               period close, with the person as lock holder), so nothing dated
//               in them posts: no new invoice, bill or payment, and no void or
//               undo, which reverse on the original date. Months close in order;
//               reopening goes back from the latest, by whoever closed it.

import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";
import { standingMileageRates } from "@flexy/ledger";
import type { DeskUser } from "./auth";
import { DeskAuthError } from "./auth";
import { deskTimeZone, localDay, realDay } from "./clock";
import { can } from "./permissions";
import { readSettings } from "./books";
import { ensurePerson, type LedgerLink } from "./ledger-link";
import { clientRates, type RateInForce } from "./rates";

const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => { throw new DeskAuthError(code, message); };
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** $1,000 an hour: far above any loaded cost, and a guard against typing cents as dollars. */
export const MAX_RATE_CENTS = 100_000;
export const DEFAULT_RATE_CENTS = 9000;

export interface Holiday { day: string; name: string; byName: string | null }
export interface MileageRateRow { from: string; perMile: string; inForce: boolean }
export interface Settings {
  timeZone: string; today: string; costRateCents: number; currency: string; holidays: Holiday[]; canChange: boolean;
  /** The hourly rate for customers without their own (B1): $120 until someone sets another. */
  defaultClientRate: RateInForce;
  /** Mileage rates per mile in US dollars, oldest first; null when Desk isn't linked to the books. */
  mileageRates: MileageRateRow[] | null;
  /** The books are closed through this day (a month's end); null when no month is closed or Desk isn't linked. */
  closedThrough: string | null;
  /** Month ends that can be chosen as the close date: past months, oldest first. */
  monthEnds: string[];
}

interface PeriodRow { id: string; kind: string; start: string; end: string; status: string; holder: string | null }

function dayIn(v: unknown): string {
  if (typeof v !== "string" || !DAY.test(v) || !realDay(v)) fail("BAD_INPUT", "The day must be a date like 2026-12-25.");
  return v as string;
}

export class DeskSettings {
  constructor(private readonly pool: SqlPool, private readonly orgId: string, private readonly now: () => Date = () => new Date(), private readonly link?: LedgerLink) {}

  private tx<T>(work: (c: SqlClient) => Promise<T>, readOnly = false): Promise<T> {
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("select set_config('TimeZone', $1, true)", [deskTimeZone()]);
      return work(c);
    }, { readOnly });
  }
  private view(by: DeskUser): void { if (by.kind !== "staff" || !can(by, "plan:view")) fail("ROLE_NOT_ALLOWED", "You can't see the settings."); }
  private change(by: DeskUser): void { if (by.kind !== "staff" || !can(by, "time:approve")) fail("ROLE_NOT_ALLOWED", "Only partners and owners change the settings."); }

  /**
   * Reads the settings in a transaction of their own. The ledger's setup is
   * fetched first, outside it: it takes its own connection, and a transaction
   * waiting on a second connection while holding locks could hang every
   * connection in the pool (QA round 4, M-3).
   */
  private async fresh(by: DeskUser): Promise<Settings> {
    const setup = this.link ? await this.link.store.setup() : null;
    return this.tx((c) => this.read(c, by, setup), true);
  }

  private async read(c: SqlClient, by: DeskUser, setup: Awaited<ReturnType<LedgerLink["store"]["setup"]>> | null): Promise<Settings> {
    const rate = (await c.query("select loaded_cost_minor_per_hour, currency from desk_time_setting")).rows[0];
    const holidays = (await c.query(
      `select h.day::text as day, h.name, u.name as by_name from desk_holiday h
         left join desk_user u on u.id = h.created_by and u.org_id = h.org_id order by h.day`)).rows;
    const books = this.link ? await readSettings(c) : null;
    let mileageRates: MileageRateRow[] | null = null;
    if (setup && books) {
      const today = localDay(this.now());
      const rows = standingMileageRates(setup.mileageRates(books.entityId)).filter((r) => r.unit === "mi" && r.currency === "USD");
      const current = rows.filter((r) => r.from <= today).at(-1);
      mileageRates = rows.map((r) => ({ from: r.from, perMile: r.rate!, inForce: r === current }));
    }
    let closedThrough: string | null = null;
    let monthEnds: string[] = [];
    if (this.link && books) {
      const periods = await this.periods(c, books.entityId);
      closedThrough = closedThroughOf(periods);
      const today = localDay(this.now());
      monthEnds = periods.filter((x) => x.kind === "normal" && x.end < today).map((x) => x.end);
    }
    return {
      mileageRates, closedThrough, monthEnds,
      defaultClientRate: await clientRates.inForce(c, null, this.now()),
      timeZone: deskTimeZone(), today: localDay(this.now()),
      costRateCents: rate ? Number(rate.loaded_cost_minor_per_hour) : DEFAULT_RATE_CENTS, currency: rate ? String(rate.currency).trim() : "USD",
      holidays: holidays.map((h) => ({ day: String(h.day), name: String(h.name), byName: (h.by_name as string | null) ?? null })),
      canChange: by.kind === "staff" && can(by, "time:approve"),
    };
  }

  async get(by: DeskUser): Promise<Settings> {
    this.view(by);
    return this.fresh(by);
  }

  /** Sets the loaded cost of an hour, in cents. Time already logged keeps the cost it was logged at. */
  async setCostRate(by: DeskUser, cents: unknown): Promise<Settings> {
    this.change(by);
    // Above zero (QA round 2): a $0 hour would cost all time logged from then on at nothing.
    if (typeof cents !== "number" || !Number.isInteger(cents) || cents < 1 || cents > MAX_RATE_CENTS) fail("BAD_INPUT", "The rate must be whole cents above $0 and at most $1,000 an hour.");
    await this.tx(async (c) => {
      await c.query(
        `insert into desk_time_setting (org_id, loaded_cost_minor_per_hour, currency, updated_at) values ($1, $2, 'USD', $3)
         on conflict (org_id) do update set loaded_cost_minor_per_hour = excluded.loaded_cost_minor_per_hour, updated_at = excluded.updated_at`,
        [this.orgId, cents, this.now()]);
    });
    return this.fresh(by);
  }

  /**
   * Sets the default hourly rate for customers without their own, from today
   * (B1). Time already logged keeps the rate it had. The request id makes a
   * retry a no-op.
   */
  async setDefaultClientRate(by: DeskUser, input: { cents?: unknown; requestId?: unknown }): Promise<Settings> {
    this.change(by);
    await this.tx(async (c) => {
      const cur = (await c.query("select currency from desk_time_setting")).rows[0];
      await clientRates.set(c, this.orgId, by, { partyId: null, cents: input.cents, requestId: input.requestId, currency: cur ? String(cur.currency).trim() : "USD", now: this.now() });
    });
    return this.fresh(by);
  }

  /** Adds a holiday. Adding the same day again with the same name changes nothing; another name is refused. */
  async addHoliday(by: DeskUser, input: { day?: unknown; name?: unknown }): Promise<Settings> {
    this.change(by);
    const day = dayIn(input.day);
    if (typeof input.name !== "string" || !input.name.trim()) fail("BAD_INPUT", "Name the holiday.");
    const name = (input.name as string).trim();
    if (name.length > 100) fail("BAD_INPUT", "A holiday's name can be at most 100 characters.");
    await this.tx(async (c) => {
      const r = await c.query("insert into desk_holiday (org_id, day, name, created_by, created_at) values ($1, $2, $3, $4, $5) on conflict do nothing returning day",
        [this.orgId, day, name, by.id, this.now()]);
      if (!r.rows.length) {
        const have = (await c.query("select name from desk_holiday where day = $1", [day])).rows[0];
        if (have && String(have.name) !== name) fail("BAD_INPUT", `${day} is already a holiday (${String(have.name)}).`);
      }
    });
    return this.fresh(by);
  }

  /** Removes a holiday. Removing one that isn't there changes nothing. */
  async removeHoliday(by: DeskUser, day: unknown): Promise<Settings> {
    this.change(by);
    const d = dayIn(day);
    await this.tx(async (c) => {
      await c.query("delete from desk_holiday where day = $1", [d]);
    });
    return this.fresh(by);
  }

  /**
   * Adds a mileage rate per mile from a date, in the ledger, as the person. A
   * rate in force never changes: the new one must start after it (the ledger
   * says so if not). The request id makes a retry a no-op.
   */
  async addMileageRate(by: DeskUser, input: { id?: unknown; perMile?: unknown; from?: unknown }): Promise<Settings> {
    this.change(by);
    if (!this.link) fail("NOT_CONFIGURED", "Desk isn't linked to the books yet.");
    if (typeof input.id !== "string" || !/^[0-9a-f-]{36}$/.test(input.id)) fail("BAD_INPUT", "That request id isn't valid.");
    const perMile = typeof input.perMile === "number" ? String(input.perMile) : typeof input.perMile === "string" ? input.perMile.trim() : "";
    if (!/^\d{1,3}(\.\d{1,4})?$/.test(perMile) || Number(perMile) <= 0 || Number(perMile) > 10) fail("BAD_INPUT", "The rate is dollars a mile, above zero and at most $10, such as 0.70.");
    const from = dayIn(input.from);
    const books = await this.tx((c) => readSettings(c), true) ?? fail("NOT_CONFIGURED", "The books aren't set up yet.");
    // Nothing dated in a closed month can be added (decision 38; QA round 6, R6-03): a rate starting
    // there would reprice that month's mileage.
    const periods = await this.tx((c) => this.periods(c, books!.entityId), true);
    if (periods.some((p) => p.status === "closed" && p.start <= from && from <= p.end)) {
      fail("DOCUMENT_STATE", "That date falls in a month whose books are closed. Start the rate after the closed months, or reopen the month first.");
    }
    await ensurePerson(this.link!, by);
    const r = await this.link!.commands.execute({
      key: `desk-mileage-rate-${input.id as string}`, principalId: by.id,
      command: { type: "mileageRate.add", rate: { entityId: books!.entityId, unit: "mi", currency: "USD", rate: perMile, from } },
    });
    if (r.status !== "done") fail("BAD_INPUT", r.status === "refused" ? r.errors.map((e) => e.message).join(" ") : "The ledger refused this rate.");
    return this.get(by);
  }

  /** Every period of the entity's calendar with its general-ledger status, in date order. */
  private async periods(c: SqlClient, entityId: string): Promise<PeriodRow[]> {
    const { rows } = await c.query(
      `select p.id, p.kind, p.start_date::text as start, p.end_date::text as "end", coalesce(s.status, 'open') as status, s.lock_holder::text as holder
         from fiscal_period p join entity e on e.fiscal_calendar_id = p.calendar_id and e.org_id = p.org_id
         left join period_status s on s.org_id = p.org_id and s.entity_id = e.id and s.period_id = p.id and s.module = 'gl'
        where e.id = $1 order by p.start_date, p.end_date, p.period_number`, [entityId]);
    return rows.map((r) => ({ id: String(r.id), kind: String(r.kind), start: String(r.start), end: String(r.end), status: String(r.status), holder: (r.holder as string | null) ?? null }));
  }

  /**
   * Closes the books through a month's end: every period ending on or before
   * it is closed in the ledger, oldest first, with this person as the lock
   * holder. Partners and owners only. Closing again through the same day
   * changes nothing.
   */
  async closeBooks(by: DeskUser, input: { through?: unknown }): Promise<Settings> {
    this.change(by);
    if (!this.link) fail("NOT_CONFIGURED", "Desk isn't linked to the books yet.");
    const through = dayIn(input.through);
    const books = await this.tx((c) => readSettings(c), true) ?? fail("NOT_CONFIGURED", "The books aren't set up yet.");
    const periods = await this.tx((c) => this.periods(c, books!.entityId), true);
    const month = periods.find((x) => x.kind === "normal" && x.end === through);
    if (!month) fail("BAD_INPUT", "Pick the last day of a month in the books' calendar.");
    if (through >= localDay(this.now())) fail("BAD_INPUT", "A month can be closed only once it has ended.");
    await ensurePerson(this.link!, by);
    for (const x of periods.filter((p) => p.end <= through && p.status !== "closed")) {
      await this.setStatus(by, books!.entityId, x, "closed");
    }
    return this.get(by);
  }

  /**
   * Reopens the books after a month's end (or all of them, with null): the
   * closed periods after it are reopened, latest first. Only the person who
   * closed a month reopens it (the ledger's lock holder).
   */
  async reopenBooks(by: DeskUser, input: { through?: unknown }): Promise<Settings> {
    this.change(by);
    if (!this.link) fail("NOT_CONFIGURED", "Desk isn't linked to the books yet.");
    const through = input.through === null ? null : dayIn(input.through);
    const books = await this.tx((c) => readSettings(c), true) ?? fail("NOT_CONFIGURED", "The books aren't set up yet.");
    const periods = await this.tx((c) => this.periods(c, books!.entityId), true);
    if (through !== null && !periods.some((x) => x.kind === "normal" && x.end === through)) fail("BAD_INPUT", "Pick the last day of a month in the books' calendar.");
    const reopen = periods.filter((p) => p.status === "closed" && (through === null || p.end > through)).reverse();
    const others = reopen.filter((p) => p.holder && p.holder !== by.id);
    if (others.length) {
      const names = await this.tx(async (c) => (await c.query("select name from desk_user where id = any($1::uuid[])", [[...new Set(others.map((p) => p.holder))]])).rows.map((r) => String(r.name)), true);
      fail("ROLE_NOT_ALLOWED", `Only ${names.join(" or ") || "the person who closed them"} can reopen those months.`);
    }
    await ensurePerson(this.link!, by);
    for (const x of reopen) await this.setStatus(by, books!.entityId, x, "open");
    return this.get(by);
  }

  private async setStatus(by: DeskUser, entityId: string, p: PeriodRow, status: "open" | "closed"): Promise<void> {
    const epoch = await this.tx(async (c) => Number((await c.query(
      "select coalesce(max(lock_epoch), 0) as e from period_status where entity_id = $1 and period_id = $2 and module = 'gl'", [entityId, p.id])).rows[0]!.e), true);
    const r = await this.link!.commands.execute({
      // The lock epoch changes with every close and reopen, so each one is its own request.
      key: `desk-period-${status}-${p.id}-${epoch}`, principalId: by.id,
      command: { type: "period.setStatus", entityId, periodId: p.id, module: "gl", status },
    });
    if (r.status !== "done") fail("BAD_INPUT", r.status === "refused" ? r.errors.map((e) => e.message).join(" ") : "The ledger refused this.");
  }
}

/** The last month end through which every period is closed, or null. */
export function closedThroughOf(periods: readonly { kind: string; end: string; status: string }[]): string | null {
  let through: string | null = null;
  for (const p of periods) {
    if (p.status !== "closed") break;
    if (p.kind === "normal") through = p.end;
  }
  return through;
}
